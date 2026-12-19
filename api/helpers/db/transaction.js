//Database transactions behind _DB.db_transaction().
//
//A transaction is a copy of the dbkey's driver bound to one pooled connection, so the normal _DB helpers run
//inside it unchanged. MySQL/MariaDB, PostgreSQL/CockroachDB and MSSQL support it.

//Deadlocks and serialization failures: the database undid the work and running the block again can succeed
const RETRYABLE = /LOCK_DEADLOCK|LOCK_WAIT_TIMEOUT|^40001$|^40P01$|^1205$|deadlock/i;

const DRIVER_CALLS = ["rawQuery", "findOne", "select", "insertOne", "insertBatch", "update", "delete"];

//Remembers any failed statement. A caller may ignore an error result, and PostgreSQL turns the COMMIT of a
//failed transaction into a silent ROLLBACK, so the commit is decided here and not by the caller.
function watch(handle, bound) {
    for(const name of DRIVER_CALLS) {
        const call = bound[name];
        bound[name] = async function(...args) {
            if(handle.closed) throw new Error("This transaction has already ended. Await every trx call inside the block.");
            try {
                const result = await call.apply(bound, args);
                if(result?.error) handle.failed = handle.failed || result.error;
                return result;
            } catch(e) {
                handle.failed = handle.failed || e;
                throw e;
            }
        };
    }
}

function failure(err) {
    const e = new Error(err.sqlMessage || err.err_message || err.message || "Transaction failed");
    e.code = err.code || err.err_code;
    return e;
}

//The trx object given to the block: the _DB helpers without the dbkey argument, throwing instead of
//returning an error
function scope(db, handle) {
    const execute = async (name, args, notFoundOk) => {
        if(handle.closed) throw new Error("This transaction has already ended. Await every trx call inside the block.");
        if(handle.failed) throw failure(handle.failed);

        const result = await db[name](handle, ...args);

        if(handle.failed) throw failure(handle.failed);
        if(notFoundOk && (result === false || result?.err_code === "NOT_FOUND")) return result;
        if(!result || result.status === "error") throw failure(result || { err_message: `${name} did not run` });
        return result;
    };

    //One at a time, even under Promise.all: a transaction is a single connection
    const run = (name, args, notFoundOk = false) => {
        handle.pending++;
        const call = handle.queue.then(() => execute(name, args, notFoundOk)).finally(() => handle.pending--);
        //Also marks the rejection as handled, so a call nobody awaited cannot take the server down
        handle.queue = call.catch(() => {});
        return call;
    };

    return {
        db_query: (sql, params, options) => run("db_query", [sql, params, options]),
        db_findOne: (...args) => run("db_findOne", args, true),
        db_selectQ: (...args) => run("db_selectQ", args),
        db_selectObj: (jsonObj) => run("db_selectObj", [jsonObj]),
        db_insertQ1: (table, data) => run("db_insertQ1", [table, data]),
        //A copy, because the batch helper encrypts in place and a retried block may pass the same rows again
        db_insert_batchQ: (table, rows) => run("db_insert_batchQ", [table, rows.map(r => ({ ...r }))]),
        db_updateQ: (table, data, where) => run("db_updateQ", [table, data, where]),
        db_increamentQ: (...args) => run("db_increamentQ", args),
        db_decreamentQ: (...args) => run("db_decreamentQ", args),
        db_deleteQ: (table, where) => run("db_deleteQ", [table, where])
    };
}

async function once(db, driver, dbkey, work) {
    const connection = await driver.beginTransaction();
    const handle = { isTransaction: true, dbkey, driver: connection.driver, hooks: [], failed: null, closed: false, pending: 0, queue: Promise.resolve(), toString: () => dbkey };
    watch(handle, connection.driver);

    let result;
    try {
        result = await work(scope(db, handle));
        if(handle.pending > 0) throw new Error("A trx call was not awaited inside the transaction block, so it was rolled back");
        if(handle.failed) throw failure(handle.failed);
        handle.closed = true;
        await connection.commit();
    } catch(e) {
        //Let calls which are still queued finish (or refuse to run) before the rollback
        await handle.queue;
        handle.closed = true;
        try {
            await connection.rollback();
        } catch(rollbackError) {
            console.error(`DB rollback failed (${dbkey}):`, rollbackError.message);
        }
        throw e;
    }

    //Data model hooks only for writes which were committed
    handle.hooks.forEach(hook => hook());

    return result;
}

async function run(db, driver, dbkey, work, options = {}) {
    const retries = options.retries ?? 2;

    for(let attempt = 0; ; attempt++) {
        try {
            return await once(db, driver, dbkey, work);
        } catch(e) {
            //Only MSSQL needs the message (its code is just EREQUEST). Other messages quote data.
            const deadlock = RETRYABLE.test(String(e.code)) || (e.code === "EREQUEST" && /was deadlocked on/i.test(e.message));
            if(attempt >= retries || !deadlock) throw e;
            await new Promise(resolve => setTimeout(resolve, 50 * (attempt + 1)));
        }
    }
}

module.exports = { run };
