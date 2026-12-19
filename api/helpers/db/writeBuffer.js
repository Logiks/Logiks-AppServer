//Deferred database writes behind _DB.db_insertQueue / _DB.db_updateQueue.
//
//Writes wait in one Redis list per dbkey and table, shared by all nodes. A list is flushed when it reaches
//the threshold, and by a timer so that a smaller remainder does not wait for ever. Only the holder of the
//list's lock flushes it, so writes to a table are applied one statement at a time, in the order they arrived.
//Consecutive inserts go as one batch.
//
//A node that dies between a statement and removing it from the list leaves it there, and the next flush takes
//it again. On MySQL and PostgreSQL the id of each write is stored in lgks_write_ledger in the same transaction
//as the write, so the second run is skipped. Other databases, or "exactly_once": false, apply at least once.
//
//config: "db_buffer": { "threshold": 100, "flush_ms": 5000, "exactly_once": true }

const crypto = require("crypto");

const PREFIX = "lgksdbbuf";
const INDEX_KEY = `${PREFIX}:index`;
const LOCK_MS = 30000;

//Errors that say nothing about the row itself: keep it and try again on a later flush.
//Drivers differ in what they put in the code, so both the code and the message are checked.
const TRANSIENT_CODE = /ECONN|ETIMEDOUT|ETIMEOUT|EPIPE|ENOTFOUND|EAI_AGAIN|ENOTOPEN|ELOGIN|PROTOCOL_|POOL_|CON_COUNT|SERVER_SHUTDOWN|LOCK_WAIT|DEADLOCK|OPTION_PREVENTS|READ_ONLY|ACCESS_DENIED|AUTH|^28|^42501$|^25006$|^40001$|^40P01$|^08|^53|^57P/i;
const TRANSIENT_MESSAGE = /connection (terminated|lost|closed|refused|reset|timed? ?out)|ECONNREFUSED|server has gone away|deadlock|lock wait timeout|too many connections|shutting down|closed state|read[- ]only/i;

const RELEASE = `if redis.call("get", KEYS[1]) == ARGV[1] then return redis.call("del", KEYS[1]) end return 0`;
const RENEW = `if redis.call("get", KEYS[1]) == ARGV[1] then return redis.call("pexpire", KEYS[1], ARGV[2]) end return 0`;
//Only the lock holder may trim, so a node that lost the lock cannot drop writes another one is working on
const TRIM = `if redis.call("get", KEYS[1]) == ARGV[1] then redis.call("ltrim", KEYS[2], 0, ARGV[2]) return 1 end return 0`;

const LEDGER = "lgks_write_ledger";
const LEDGER_KEEP_DAYS = 7;
const LEDGER_DDL = {
    MYSQL: `CREATE TABLE IF NOT EXISTS ${LEDGER} (id BIGINT AUTO_INCREMENT PRIMARY KEY, entry_id VARCHAR(40) NOT NULL UNIQUE, applied_on TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP, KEY (applied_on))`,
    PGSQL: `CREATE TABLE IF NOT EXISTS ${LEDGER} (id BIGSERIAL PRIMARY KEY, entry_id VARCHAR(40) NOT NULL UNIQUE, applied_on TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP)`
};
const DUPLICATE = /^ER_DUP_ENTRY$|^23505$/;
const ALREADY = { status: "already" };

//dbkey -> whether its ledger table can be used
const ledgers = new Map();
let cleanedAt = 0;

let timer = null;
let stopping = false;
const running = new Set();

const redis = () => _CACHE.getRedisInstance();
const threshold = () => Number(CONFIG.db_buffer?.threshold) > 0 ? Number(CONFIG.db_buffer.threshold) : 100;
const listKey = (dbkey, table) => `${PREFIX}:${dbkey}:${table}`;

//JSON would change two things on the way through Redis. Dates would become ISO strings, which MySQL refuses.
//Keys holding undefined would disappear, and a where of {id, guid: undefined} would then update every tenant's
//row: they are stored as null, which is what a direct db_updateQ sends.
function serialize(entry) {
    return JSON.stringify(entry, function(key, value) {
        if(value === undefined) return null;
        return this[key] instanceof Date ? moment(this[key]).format("YYYY-MM-DD HH:mm:ss") : value;
    });
}

async function add(dbkey, table, entries) {
    const key = listKey(dbkey, table);
    let pending;

    try {
        await redis().sadd(INDEX_KEY, `${dbkey}|${table}`);
        //In chunks: too many arguments in one call overflows the stack
        for(let i = 0; i < entries.length; i += 1000) {
            pending = await redis().lpush(key, ...entries.slice(i, i + 1000).map(e => serialize({ id: crypto.randomUUID(), ...e })));
        }
    } catch(e) {
        return { "status": "error", "err_code": "BUFFER_UNAVAILABLE", "err_message": e.message };
    }

    if(pending >= threshold()) {
        //Not awaited: the caller does not wait for the database
        flush(dbkey, table).catch(e => log_throttled(`dbbuffer:${dbkey}|${table}`, `DB buffer flush failed (${dbkey}.${table}):`, e.message));
    }

    return { "status": "queued", "queued": entries.length, "pending": pending };
}

//Returns how many writes left the buffer
function flush(dbkey, table) {
    if(stopping) return Promise.resolve(0);

    const work = drain(dbkey, table);
    running.add(work);
    return work.finally(() => running.delete(work));
}

async function drain(dbkey, table) {
    const key = listKey(dbkey, table);
    const processing = `${key}:processing`;
    const lock = `${key}:lock`;
    const token = crypto.randomUUID();

    if(await redis().set(lock, token, "PX", LOCK_MS, "NX") !== "OK") return 0;

    //Called before every statement; false means the lock expired and another node may be flushing
    //It is also false once the server is shutting down, so that no new statement starts
    const renew = async () => !stopping && (await redis().eval(RENEW, 1, lock, token, LOCK_MS)) === 1;

    let done = 0;
    //A single slow statement can outlast the lock, so it is also renewed while one is running
    const heartbeat = setInterval(() => redis().eval(RENEW, 1, lock, token, LOCK_MS).catch(() => {}), LOCK_MS / 3);
    try {
        while(await renew()) {
            //What an earlier flush did not finish comes first
            let items = await redis().lrange(processing, 0, -1);
            if(items.length === 0) {
                for(let i = 0; i < threshold(); i++) {
                    if(await redis().rpoplpush(key, processing) === null) break;
                }
                items = await redis().lrange(processing, 0, -1);
            }
            if(items.length === 0) break;

            //The oldest entry is at the tail, so what has been applied is trimmed off the tail
            const applied = async (count) => {
                if(await redis().eval(TRIM, 2, lock, processing, token, -(count + 1)) === 1) done += count;
            };

            if(!await apply(dbkey, table, items.reverse().map(s => JSON.parse(s)), applied, renew)) break;
        }
    } finally {
        clearInterval(heartbeat);
        await redis().eval(RELEASE, 1, lock, token);
    }

    return done;
}

//Whether writes to this dbkey can be recorded in a ledger. Creates the table on first use.
async function hasLedger(dbkey) {
    if(CONFIG.db_buffer?.exactly_once === false) return false;
    if(ledgers.has(dbkey)) return ledgers.get(dbkey);

    const ddl = LEDGER_DDL[_DB.db_dialect(dbkey)];
    if(!ddl) return false;

    //Throws when the database is unreachable, so that is not remembered
    const result = await attempt(() => _DB.db_query(dbkey, ddl, []));
    const usable = result.status !== "error";
    if(!usable) console.warn(`DB buffer: cannot create ${LEDGER} in ${dbkey}, so a write can run twice after a crash:`, result.err_message);

    ledgers.set(dbkey, usable);
    return usable;
}

//Runs write(trx) and records the ids in one transaction. ALREADY when one of them was applied before.
async function once(dbkey, ids, write) {
    let seen = false;
    try {
        return await _DB.db_transaction(dbkey, async (trx) => {
            try {
                await trx.db_insert_batchQ(LEDGER, ids.map(entry_id => ({ entry_id })));
            } catch(e) {
                seen = DUPLICATE.test(String(e.code));
                throw e;
            }
            return await write(trx);
        });
    } catch(e) {
        if(seen) return ALREADY;
        throw e;
    }
}

//Applies entries in order. Returns false if the lock was lost; throws when the database is unreachable.
async function apply(dbkey, table, entries, applied, renew) {
    const ledger = await hasLedger(dbkey);

    let i = 0;
    while(i < entries.length) {
        if(!await renew()) return false;

        //A batch is one INSERT, so its rows must have the same columns
        const columns = (e) => Object.keys(e.data).sort().join(",");
        let j = i + 1;
        if(entries[i].op === "insert") {
            while(j < entries.length && entries[j].op === "insert" && columns(entries[j]) === columns(entries[i])) j++;
        }

        if(j - i > 1) {
            const batch = entries.slice(i, j);
            //A copy, because the insert helpers encrypt fields in place
            const rows = () => batch.map(e => ({ ...e.data }));
            const result = await attempt(() => ledger && batch.every(e => e.id) ?
                once(dbkey, batch.map(e => e.id), trx => trx.db_insert_batchQ(table, rows())) :
                _DB.db_insert_batchQ(dbkey, table, rows()));
            if(result.status === "success") {
                await applied(j - i);
                i = j;
                continue;
            }
        }

        //Single writes, which is also how the bad row of a refused batch is found
        for(; i < j; i++) {
            if(!await renew()) return false;

            const { id, op, data, where } = entries[i];
            const result = await attempt(() => {
                if(ledger && id) return once(dbkey, [id], trx => op === "insert" ?
                    trx.db_insertQ1(table, { ...data }) :
                    trx.db_updateQ(table, { ...data }, where));
                return op === "insert" ?
                    _DB.db_insertQ1(dbkey, table, { ...data }) :
                    _DB.db_updateQ(dbkey, table, { ...data }, where);
            });

            if(result.status === "error") {
                console.error(`DB buffer ${op} refused (${dbkey}.${table}), moved to the failed list:`, result.err_message);
                await redis().lpush(`${listKey(dbkey, table)}:failed`, serialize({ ...entries[i], error: result.err_message }));
            }
            await applied(1);
        }
    }
    return true;
}

//Runs one write. Throws when it should be tried again later; a write that can never work comes back as an
//error result, even if it threw, so that it cannot block the writes behind it.
async function attempt(write) {
    let result;
    try {
        result = await write();
    } catch(e) {
        result = { status: "error", err_code: e.code, err_message: e.message };
    }

    if(!result) throw new Error("Database not connected");
    //Messages quote the offending values, which must not decide anything: a row holding the text "deadlock" would
    //otherwise be retried for ever and block its table
    const message = String(result.err_message).replace(/'[^']*'|"[^"]*"|\([^)]*\)/g, "");

    if(result.status === "error" && (TRANSIENT_CODE.test(String(result.err_code)) || TRANSIENT_MESSAGE.test(message))) {
        throw new Error(result.err_message || result.err_code);
    }
    return result;
}

async function flushAll() {
    for(const member of await redis().smembers(INDEX_KEY)) {
        const [dbkey, table] = member.split("|");
        try {
            await flush(dbkey, table);
        } catch(e) {
            log_throttled(`dbbuffer:${member}`, `DB buffer flush failed (${dbkey}.${table}):`, e.message);
        }
    }

    await cleanLedgers();
}

//A replay comes within minutes of a crash, so old ids are not needed
async function cleanLedgers() {
    if(Date.now() - cleanedAt < 3600000) return;
    cleanedAt = Date.now();

    const before = moment().subtract(LEDGER_KEEP_DAYS, "days").format("YYYY-MM-DD HH:mm:ss");
    for(const [dbkey, usable] of ledgers) {
        if(usable) await _DB.db_deleteQ(dbkey, LEDGER, { applied_on: [before, "<"] });
    }
}

//Writes the database refused, waiting for somebody to look at them. null when Redis cannot say.
async function failedCount() {
    try {
        let total = 0;
        for(const member of await redis().smembers(INDEX_KEY)) {
            const [dbkey, table] = member.split("|");
            total += await redis().llen(`${listKey(dbkey, table)}:failed`);
        }
        return total;
    } catch(e) {
        return null;
    }
}

//Waiting writes live only in Redis. Managed servers often refuse CONFIG GET, and then nothing can be said.
async function checkRedis() {
    const read = async (name) => (await redis().config("GET", name))?.[1];
    try {
        if(await read("appendonly") === "no") console.warn("DB buffer: Redis has appendonly off, so writes waiting in db_insertQueue/db_updateQueue are lost if it restarts");
        const policy = await read("maxmemory-policy");
        if(policy && policy !== "noeviction") console.warn(`DB buffer: Redis maxmemory-policy is ${policy}, so waiting writes can be evicted. Use noeviction`);
    } catch(e) {
        //CONFIG is not available
    }
}

//Every node runs the timer; the per-list lock keeps them from doing the same work
function start() {
    if(timer) return;

    const interval = Number(CONFIG.db_buffer?.flush_ms) > 0 ? Number(CONFIG.db_buffer.flush_ms) : 5000;
    timer = setInterval(() => flushAll().catch(e => log_throttled("dbbuffer", "DB buffer flush failed:", e.message)), interval);
    timer.unref?.();
    checkRedis();
}

//For shutdown: lets the statement in progress finish and be removed from its list, so that a restart does not
//run it a second time. What is still waiting stays in Redis for the next node.
async function stop() {
    stopping = true;
    clearInterval(timer);
    timer = null;
    await Promise.allSettled([...running]);
}

module.exports = { add, flush, flushAll, start, stop, failedCount };
