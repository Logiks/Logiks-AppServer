//Knowledge source "sql": search over a table in one of the platform's own databases (MySQL full-text, or LIKE
//matching on other engines). Read-only: the rows are the documents, so there is nothing to ingest, and the table
//is maintained by whoever owns it.
//
//A base is a row of sys_ai_knowledge like any other, with params.source = "sql":
//  db_id      the dbkey to search (appdb, ...)
//  namespace  the table
//  params     { source: "sql", columns: [text columns searched and returned], idColumn: "id",
//               titleColumn?: "title", mode?: "fulltext" | "like" }
//
//Which tables may be searched at all is a platform setting, not something a tenant admin chooses:
//  CONFIG.aicore.knowledge.sql = { "<dbkey>": { "<table>": { "tenantColumn": "guid" } | { "shared": true } } }
//A table that is not listed is refused. A listed table is limited to the caller's tenant through its tenantColumn,
//unless it is marked shared (reference data every tenant may read).

const IDENT = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
const MAX_TERMS = 8;
const MAX_TEXT = 2000;

function allowedTable(row) {
    const rule = CONFIG.aicore?.knowledge?.sql?.[row.db_id]?.[row.namespace];
    if (!rule) throw new Error(`KNOWLEDGE: table '${row.namespace}' of '${row.db_id}' is not allowed for SQL knowledge (CONFIG.aicore.knowledge.sql)`);
    if (!rule.shared && !IDENT.test(rule.tenantColumn || "")) throw new Error(`KNOWLEDGE: table '${row.namespace}' needs a tenantColumn, or shared: true, in CONFIG.aicore.knowledge.sql`);
    return rule;
}

function plan(row) {
    if (!IDENT.test(row.db_id) || !IDENT.test(row.namespace)) throw new Error("KNOWLEDGE: db_id and namespace must be plain names for a SQL base");
    const rule = allowedTable(row);

    const columns = row.params.columns;
    if (!Array.isArray(columns) || !columns.length || !columns.every(c => IDENT.test(c))) throw new Error("KNOWLEDGE: params.columns must list the text columns of the table");
    const idColumn = row.params.idColumn || "id";
    const titleColumn = row.params.titleColumn || null;
    for (const c of [idColumn, titleColumn].filter(Boolean)) if (!IDENT.test(c)) throw new Error(`KNOWLEDGE: '${c}' is not a column name`);

    return { rule, columns, idColumn, titleColumn, table: row.namespace, dbkey: row.db_id };
}

//Checks a base before it is saved
function validate(record) {
    plan(_.extend({}, record, { params: typeof record.params === "string" ? JSON.parse(record.params || "{}") : record.params }));
}

function terms(query) {
    return _.uniq(String(query).toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(t => t.length >= 3)).slice(0, MAX_TERMS);
}

const escapeLike = (t) => t.replace(/[\\%_]/g, m => "\\" + m);

function useFulltext(row, p) {
    if (row.params.mode === "like") return false;
    return /mysql|maria/i.test(String(_DB.db_dialect(p.dbkey) || ""));
}

async function search(row, query, topN) {
    const p = plan(row);
    const words = terms(query);
    if (!words.length) return [];

    const fulltext = useFulltext(row, p);
    const select = [p.idColumn, ...(p.titleColumn ? [p.titleColumn] : []), ...p.columns].map(c => `\`${c}\``);
    const params = [];
    let sql, scoreOf;

    if (fulltext) {
        const against = `MATCH(${p.columns.map(c => `\`${c}\``).join(",")}) AGAINST(? IN NATURAL LANGUAGE MODE)`;
        sql = `SELECT ${select.join(",")}, ${against} AS _score FROM \`${p.table}\` WHERE ${against}`;
        params.push(words.join(" "), words.join(" "));
        scoreOf = (r) => Number(r._score) || 0;
    } else {
        const clause = words.map(() => "(" + p.columns.map(c => `\`${c}\` LIKE ? ESCAPE '\\\\'`).join(" OR ") + ")").join(" OR ");
        sql = `SELECT ${select.join(",")} FROM \`${p.table}\` WHERE (${clause})`;
        for (const w of words) for (let i = 0; i < p.columns.length; i++) params.push(`%${escapeLike(w)}%`);
        //share of the query words that appear anywhere in the row
        scoreOf = (r) => {
            const hay = p.columns.map(c => String(r[c] ?? "").toLowerCase()).join(" ");
            return words.filter(w => hay.includes(w)).length / words.length;
        };
    }

    if (!p.rule.shared) {
        sql += ` AND \`${p.rule.tenantColumn}\` = ?`;
        params.push(row.guid);
    }
    if (fulltext) sql += " ORDER BY _score DESC";
    //like mode ranks in code, so take a wider slice before cutting
    sql += ` LIMIT ${fulltext ? Math.max(1, Math.min(50, topN)) : Math.max(topN * 4, 20)}`;

    const result = await _DB.db_query(p.dbkey, sql, params, { flat: true });
    if (!result || result.status === "error") throw new Error(`KNOWLEDGE: SQL search failed - ${result?.err_message || "database not connected"}`);

    return (result.results || [])
        .map(r => ({
            text: truncate((p.titleColumn && r[p.titleColumn] ? r[p.titleColumn] + "\n" : "") + p.columns.map(c => r[c]).filter(v => v != null && v !== "").join("\n")),
            score: scoreOf(r),
            docId: r[p.idColumn] != null ? String(r[p.idColumn]) : null,
            chunkIndex: null,
            knowledge: row.knowledge_code,
            payload: { source: "sql", table: p.table }
        }))
        .sort((a, b) => b.score - a.score)
        .slice(0, topN);
}

function truncate(text) {
    return text.length > MAX_TEXT ? text.slice(0, MAX_TEXT) + "..." : text;
}

//Rows matching the tenant, for sync()
async function count(row) {
    const p = plan(row);
    const where = p.rule.shared ? "" : ` WHERE \`${p.rule.tenantColumn}\` = ?`;
    const result = await _DB.db_query(p.dbkey, `SELECT COUNT(*) AS n FROM \`${p.table}\`${where}`, p.rule.shared ? [] : [row.guid], { flat: true });
    if (!result || result.status === "error") throw new Error(`KNOWLEDGE: SQL count failed - ${result?.err_message || "database not connected"}`);
    return Number(result.results?.[0]?.n) || 0;
}

module.exports = {
    kind: "sql",
    validate,
    search,
    count,
    readOnly: true
};
