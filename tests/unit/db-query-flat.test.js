"use strict";

// _DB.db_query on a named table makes the MySQL driver nest keys ("log_audit.id", ".n" for COUNT(*) AS n).
// The query engine depends on that, so it stays the default; { flat: true } asks for plain column names.

global._ = global._ || require("lodash");
global.CONFIG = global.CONFIG || {};
global.DATAMODELS = { processQuery: async (table, sql) => sql };

const mockCalls = [];
jest.mock("../../api/helpers/db/DBManager", () => ({
	getDriver: () => ({
		rawQuery: async (sql, params, table) => {
			mockCalls.push({ sql, table });
			return { rows: [{ n: 3 }] };
		}
	})
}));

const DB = require("../../api/helpers/_db");

describe("_DB.db_query nesting", () => {
	beforeEach(() => { mockCalls.length = 0; });

	test("by default the table name reaches the driver (nested keys, as the query engine expects)", async () => {
		await DB.db_query("logdb", "SELECT COUNT(*) AS n FROM log_audit", []);
		expect(mockCalls[0].table).toBe("log_audit");
	});

	test("{ flat: true } tells the driver not to nest, so a COUNT is read as n", async () => {
		const res = await DB.db_query("logdb", "SELECT COUNT(*) AS n FROM log_audit", [], { flat: true });
		expect(mockCalls[0].table).toBe(false);
		expect(res.results[0].n).toBe(3);
	});
});
