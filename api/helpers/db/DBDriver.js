//Abstract base for all DB engine drivers.
//Every method returns raw, undecrypted rows/counts - _db.js layers
//encryption, hooks and the {status,...} envelope on top so that behaviour
//stays identical across engines.

class DBDriver {

    constructor(dbKey, dbProps) {
        this.DBKEY = dbKey;
        this.DBPROPS = dbProps;
    }

    //Synchronous by contract: creates the pool/client and returns immediately
    //(mirrors the pre-refactor _db.js, whose non-async initialize() is invoked
    //without await by api/baseapp.js). Any real connectivity check should run
    //in the background and only log - it must not block registration, since
    //db_query()/db_connection() need the driver usable the instant connect()
    //returns.
    connect() {
        throw new Error("connect() not implemented");
    }

    async disconnect() {
        throw new Error("disconnect() not implemented");
    }

    //Native pool/client, exposed for backward-compat callers (eg. dbMigrator)
    getRawConnection() {
        throw new Error("getRawConnection() not implemented");
    }

    //Raw SQL passthrough - used by db_query. Not every engine supports SQL text.
    async rawQuery(sql, params, table) {
        throw new Error("rawQuery() not implemented");
    }

    async findOne(table, columns, where, orderBy) {
        throw new Error("findOne() not implemented");
    }

    //joins: optional array of { query, table, condition, as, type } used by
    //the SQL-family drivers (see buildJoinClause below) - engines with no
    //JOIN concept (Mongo, DynamoDB) should reject a non-empty array instead
    //of silently ignoring it.
    async select(table, columns, where, whereParams, additionalQueryParams, joins) {
        throw new Error("select() not implemented");
    }

    //Builds "{TYPE} JOIN (subquery) alias ON condition" clauses shared by
    //every SQL-family driver (MySQL/PgSQL/MSSQL/DuckDB) - the syntax is
    //identical ANSI SQL across all of them. Each join entry:
    //  - query: a subquery SQL string, wrapped in parens - OR -
    //    table: a plain table name, used as-is (no parens)
    //  - condition: raw ON-clause text (required)
    //  - as: alias text spliced in verbatim after the join target (eg.
    //    "as ydt", or just "ydt" - whatever the caller supplies is used
    //    exactly as given, no "AS" keyword is assumed or added)
    //  - type: join type, defaults to "INNER"
    //`query`/`condition`/`as` are raw trusted SQL text (like the existing
    //"RAW" where-clause passthrough) - not parameterized, no escaping.
    buildJoinClause(joins) {
        if (!Array.isArray(joins) || joins.length <= 0) return "";

        return joins.map((j) => {
            if (!j || !j.condition || (!j.query && !j.table)) {
                throw new Error(`invalid join entry ${JSON.stringify(j)} - a join needs "condition" and either "query" or "table"`);
            }

            const type = (j.type || "INNER").toUpperCase();
            const target = j.query ? `(${j.query})` : j.table;
            const alias = j.as || "";

            return ` ${type} JOIN ${target} ${alias} ON ${j.condition} `;
        }).join(" ");
    }

    async insertOne(table, data) {
        throw new Error("insertOne() not implemented");
    }

    async insertBatch(table, dataArr) {
        throw new Error("insertBatch() not implemented");
    }

    async update(table, data, where) {
        throw new Error("update() not implemented");
    }

    async delete(table, where) {
        throw new Error("delete() not implemented");
    }

    //Dialect literal-escaping, used by db_clean/db_clean_key style helpers
    escape(value) {
        throw new Error("escape() not implemented");
    }

    //-> { driver, commit(), rollback(), abort() }, where driver is this driver bound to one connection
    async beginTransaction() {
        throw new Error(`Transactions are not supported by ${this.constructor.name} (dbkey "${this.DBKEY}")`);
    }

    //---- Document contract (used by api/helpers/_docdb.js, the document side of the drivers) ----
    //A document-capable driver (any NoSQL engine) returns true from supportsDocuments() and
    //implements the doc*() methods below. _docdb has already validated and normalised the input
    //(see api/helpers/db/DocQuery.js for the canonical filter / update / sort / columns forms), so
    //a driver only translates those into its engine's native calls. Like the SQL methods above,
    //each returns its result, or { error: { code, sqlMessage } } - it must not throw.
    //Engines without a feature (eg. aggregation) return { error: { code: "UNSUPPORTED", ... } }.
    supportsDocuments() {
        return false;
    }

    //docs: array of cleaned documents. -> { ids: [String] }
    async docInsert(collection, docs) {
        throw new Error("docInsert() not implemented");
    }

    //opts: { many: bool, upsert: bool }. -> { matched, modified, upsertedId|null }
    async docUpdate(collection, filter, update, opts) {
        throw new Error("docUpdate() not implemented");
    }

    //opts: { columns: [paths]|null, sort: {f:1|-1}|null, skip, limit }. -> { rows }
    async docFind(collection, filter, opts) {
        throw new Error("docFind() not implemented");
    }

    //-> { count }
    async docCount(collection, filter) {
        throw new Error("docCount() not implemented");
    }

    //-> { values }
    async docDistinct(collection, field, filter) {
        throw new Error("docDistinct() not implemented");
    }

    //Engine-native pipeline (array of stages) - only for engines that have one. opts: { allowDiskUse, dateFields }. -> { rows }
    async docAggregate(collection, pipeline, opts) {
        throw new Error("docAggregate() not implemented");
    }

    //Engine-neutral group-by from DocQuery.buildGroupSpec. -> { rows } of flat objects
    async docGroup(collection, spec) {
        throw new Error("docGroup() not implemented");
    }

    //opts: { many: bool }. -> { deleted }
    async docDelete(collection, filter, opts) {
        throw new Error("docDelete() not implemented");
    }

    //keys: {field: 1|-1}. opts: { unique, name, expireAfterSeconds }. -> { name }
    async docIndex(collection, keys, opts) {
        throw new Error("docIndex() not implemented");
    }
}

// Column names and operators go into SQL text (values are escaped or bound separately), and the keys of a where
// object can come from request data, so they are validated rather than interpolated as-is.
const COLUMN_RE = /^`?[A-Za-z_][A-Za-z0-9_]*`?(\.`?[A-Za-z_][A-Za-z0-9_]*`?)?$/;
const OPERATORS = ["=", "!=", "<>", "<", ">", "<=", ">=", "<=>", "LIKE", "NOT LIKE", "IN", "NOT IN", "IS", "IS NOT", "REGEXP", "NOT REGEXP"];

DBDriver.assertSafeColumn = function (name) {
    if (typeof name !== "string" || !COLUMN_RE.test(name)) {
        throw new Error(`unsafe column name in where clause: ${JSON.stringify(name)} (use a plain column name, or a "RAW" clause for expressions)`);
    }
    return name;
};

DBDriver.assertSafeOperator = function (op) {
    const normalized = String(op).trim().replace(/\s+/g, " ").toUpperCase();
    if (!OPERATORS.includes(normalized)) {
        throw new Error(`unsupported where operator: ${JSON.stringify(op)}`);
    }
    return normalized;
};

module.exports = DBDriver;
