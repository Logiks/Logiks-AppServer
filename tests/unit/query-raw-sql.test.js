"use strict";

// QUERY.parseSQLQuery (raw SQL), the raw-SQL fallback of QUERY.parseQuery, and _replaceForQuery.

require("../../api/helpers/misc"); // defines the globals _replace / _replaceForQuery
global.ENV = { fetchEnvInfo: async (meta) => meta };
const QUERY = require("../../api/helpers/query");
global.QUERY = QUERY;

const norm = (s) => String(s).replace(/\s+/g, " ").trim();

describe("_replaceForQuery", () => {
	test("replaces ${key}, {{key}} and #key# in one pass", () => {
		expect(_replaceForQuery("a=${x} b={{y}} c=#z#", { x: 1, y: "two", z: "3" })).toBe("a=1 b=two c=3");
	});

	test("0 and false are values, not blanks", () => {
		expect(_replaceForQuery("n=${n} f=${f}", { n: 0, f: false })).toBe("n=0 f=false");
	});

	test("unknown key: blank when strict, left as written when not strict", () => {
		expect(_replaceForQuery("a=${nope}", {})).toBe("a=");
		expect(_replaceForQuery("a=${nope}", {}, false)).toBe("a=${nope}");
	});

	test("%key% is never replaced (LIKE wildcard)", () => {
		expect(_replaceForQuery("name LIKE '%${q}%'", { q: "ab", ab: "X" })).toBe("name LIKE '%ab%'");
	});

	test("a substituted value is not scanned again for placeholders", () => {
		expect(_replaceForQuery("${a}", { a: "${b}", b: "secret" })).toBe("${b}");
	});

	test("falls back to data.data and supports JSON paths", () => {
		expect(_replaceForQuery("${k}", { data: { k: "v" } })).toBe("v");
		expect(_replaceForQuery("${$.a.b}", { a: { b: 7 } })).toBe("7");
		expect(_replaceForQuery("${$.a.ids}", { a: { ids: [1, 2] } })).toBe("1,2");
	});

	test("non-strings and null pass through", () => {
		expect(_replaceForQuery(null, {})).toBeNull();
		expect(_replaceForQuery(5, {})).toBe(5);
	});
});

describe("QUERY.parseSQLQuery", () => {
	const parse = (sql, filter = {}, meta = {}) => QUERY.parseSQLQuery(sql, filter, meta);

	test("empty or non-string SQL returns false", async () => {
		expect(await parse("")).toBe(false);
		expect(await parse("   ")).toBe(false);
		expect(await parse(null)).toBe(false);
	});

	test("without a filter the SQL is only substituted", async () => {
		expect(await parse("SELECT * FROM t WHERE id=${id}", {}, { id: 5 })).toBe("SELECT * FROM t WHERE id=5");
	});

	test("substituted strings are escaped, also through a JSON path", async () => {
		const meta = { q: "x' OR '1'='1", o: { name: "a'b" } };
		expect(await parse("SELECT * FROM t WHERE a='${q}'", {}, meta)).toBe("SELECT * FROM t WHERE a='x'' OR ''1''=''1'");
		expect(await parse("SELECT * FROM t WHERE a='${$.o.name}'", {}, meta)).toBe("SELECT * FROM t WHERE a='a''b'");
	});

	test("a trailing ; is dropped, a second statement is refused", async () => {
		expect(await parse("SELECT 1;")).toBe("SELECT 1");
		expect(await parse("SELECT 1; DROP TABLE t")).toBe(false);
		expect(await parse("SELECT 1;;")).toBe(false);
	});

	test("a ; inside a quote or comment is not a statement end", async () => {
		expect(await parse("SELECT ';' AS a")).toBe("SELECT ';' AS a");
		expect(await parse("SELECT 1 /* ; */")).toBe("SELECT 1 /* ; */");
	});

	test("unterminated quote, comment or bracket returns false", async () => {
		expect(await parse("SELECT 'abc")).toBe(false);
		expect(await parse("SELECT 1 /* open")).toBe(false);
		expect(await parse("SELECT (1")).toBe(false);
	});

	describe("filter", () => {
		test("no WHERE: a WHERE is added", async () => {
			expect(norm(await parse("SELECT * FROM t", { status: "open" }))).toBe("SELECT * FROM t WHERE (`status`='open')");
		});

		test("existing WHERE: kept in brackets and AND-ed, so an OR cannot widen it", async () => {
			const sql = norm(await parse("SELECT * FROM t WHERE a=1 OR b=2", { status: "open" }));
			expect(sql).toBe("SELECT * FROM t WHERE (a=1 OR b=2 ) AND (`status`='open')");
		});

		test("the filter goes before ORDER BY, GROUP BY, HAVING, LIMIT and FOR UPDATE", async () => {
			expect(norm(await parse("SELECT * FROM t ORDER BY id LIMIT 5", { a: 1 }))).toBe("SELECT * FROM t WHERE (`a`='1') ORDER BY id LIMIT 5");
			expect(norm(await parse("SELECT a, COUNT(*) FROM t GROUP BY a HAVING COUNT(*)>1", { a: 1 }))).toBe("SELECT a, COUNT(*) FROM t WHERE (`a`='1') GROUP BY a HAVING COUNT(*)>1");
			expect(norm(await parse("SELECT * FROM t WHERE b=2 ORDER BY id", { a: 1 }))).toBe("SELECT * FROM t WHERE (b=2 ) AND (`a`='1') ORDER BY id");
			expect(norm(await parse("SELECT * FROM t FOR UPDATE", { a: 1 }))).toBe("SELECT * FROM t WHERE (`a`='1') FOR UPDATE");
		});

		test("a WHERE or ORDER BY inside a subquery or string is not the statement's own", async () => {
			const sql = norm(await parse("SELECT * FROM (SELECT * FROM x WHERE z=1 ORDER BY z) s WHERE s.a='where order'", { a: 1 }));
			expect(sql).toBe("SELECT * FROM (SELECT * FROM x WHERE z=1 ORDER BY z) s WHERE (s.a='where order' ) AND (`a`='1')");
			const sql2 = norm(await parse("SELECT * FROM (SELECT * FROM x WHERE z=1) s", { a: 1 }));
			expect(sql2).toBe("SELECT * FROM (SELECT * FROM x WHERE z=1) s WHERE (`a`='1')");
		});

		test("a trailing -- comment cannot swallow the filter", async () => {
			const sql = await parse("SELECT * FROM t -- note", { a: 1 });
			expect(sql).toMatch(/-- note\nWHERE \(`a`='1'\)/);
			const sql2 = await parse("SELECT * FROM t WHERE b=2 -- note", { a: 1 });
			expect(sql2).toMatch(/-- note\n\) AND \(`a`='1'\)/);
		});

		test("filter values are escaped", async () => {
			expect(norm(await parse("SELECT * FROM t", { a: "x' OR '1'='1" }))).toContain("`a`='x'' OR ''1''=''1'");
		});

		test("UPDATE and DELETE and WITH accept a filter", async () => {
			expect(norm(await parse("UPDATE t SET a=1", { id: 3 }))).toBe("UPDATE t SET a=1 WHERE (`id`='3')");
			expect(norm(await parse("DELETE FROM t", { id: 3 }))).toBe("DELETE FROM t WHERE (`id`='3')");
			expect(norm(await parse("WITH c AS (SELECT 1 AS id) SELECT * FROM c", { id: 1 }))).toBe("WITH c AS (SELECT 1 AS id) SELECT * FROM c WHERE (`id`='1')");
		});

		test("UNION and other statement types are refused when a filter is given, not without one", async () => {
			expect(await parse("SELECT 1 UNION SELECT 2", { a: 1 })).toBe(false);
			expect(await parse("SHOW TABLES", { a: 1 })).toBe(false);
			expect(await parse("SELECT 1 UNION SELECT 2")).toBe("SELECT 1 UNION SELECT 2");
		});

		test("an empty filter changes nothing; the caller's filter is not modified", async () => {
			expect(await parse("SELECT * FROM t", {})).toBe("SELECT * FROM t");
			const f = { a: "${v}" };
			await parse("SELECT * FROM t", f, { v: 1 });
			expect(f).toEqual({ a: "${v}" });
		});
	});
});

describe("QUERY.parseQuery string handling", () => {
	let errSpy;
	beforeEach(() => { errSpy = jest.spyOn(console, "error").mockImplementation(() => {}); });
	afterEach(() => errSpy.mockRestore());

	test("a JSON string is still the JSON DSL", async () => {
		const sql = await QUERY.parseQuery(JSON.stringify({ table: "t", column: "*", where: { a: 1 } }), {}, {});
		expect(sql).toContain("FROM t");
		expect(sql).toContain("a ='1'");
	});

	test("a string which is not JSON but starts like SQL runs as raw SQL", async () => {
		expect(await QUERY.parseQuery("SELECT * FROM t WHERE a=${a}", {}, { a: 1 })).toBe("SELECT * FROM t WHERE a=1");
		expect(norm(await QUERY.parseQuery("  select * from t", { a: 1 }, {}))).toBe("select * from t WHERE (`a`='1')");
		expect(await QUERY.parseQuery("WITH c AS (SELECT 1) SELECT * FROM c", {}, {})).toBe("WITH c AS (SELECT 1) SELECT * FROM c");
	});

	test("broken JSON is an error, not SQL", async () => {
		expect(await QUERY.parseQuery('{"table": "t", "column": ', {}, {})).toBe(false);
		expect(await QUERY.parseQuery("[1, 2", {}, {})).toBe(false);
		expect(errSpy).toHaveBeenCalledWith("Invalid JSON Query String", expect.anything());
	});

	test("other text and DDL are refused", async () => {
		expect(await QUERY.parseQuery("hello world", {}, {})).toBe(false);
		expect(await QUERY.parseQuery("DROP TABLE t", {}, {})).toBe(false);
	});

	test("null returns false", async () => {
		expect(await QUERY.parseQuery(null, {}, {})).toBe(false);
	});
});
