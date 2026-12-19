"use strict";

// db/transaction: commit, rollback, ignored errors, hooks and deadlock retry.

const TRANSACTION = require("../../api/helpers/db/transaction");

let log, failNext;
const driver = {
	beginTransaction: async () => ({
		driver: {
			update: async () => { const error = failNext.shift(); if (error) return { error }; log.push("update"); return { raw: {} }; },
			rawQuery: async () => ({}), findOne: async () => ({}), select: async () => ({}),
			insertOne: async () => ({}), insertBatch: async () => ({}), delete: async () => ({})
		},
		commit: async () => log.push("commit"),
		rollback: async () => log.push("rollback")
	})
};

//Stands in for _db.js: an error envelope instead of a throw, and a hook queued on the handle
const db = {
	db_updateQ: async (handle) => {
		const { error } = await handle.driver.update();
		if (error) return { status: "error", err_code: error.code, err_message: error.sqlMessage };
		handle.hooks.push(() => log.push("hook"));
		return { status: "success" };
	}
};

const run = (work, options) => TRANSACTION.run(db, driver, "appdb", work, options);

beforeEach(() => { log = []; failNext = []; });

test("commits, returns the block's value and runs hooks after the commit", async () => {
	await expect(run(async (trx) => { await trx.db_updateQ("t"); return 7; })).resolves.toBe(7);
	expect(log).toEqual(["update", "commit", "hook"]);
});

test("a failed statement rolls back, and no hook runs", async () => {
	failNext = [null, { code: "ER_DUP_ENTRY", sqlMessage: "dup" }];
	await expect(run(async (trx) => { await trx.db_updateQ("t"); await trx.db_updateQ("t"); })).rejects.toThrow("dup");
	expect(log).toEqual(["update", "rollback"]);
});

test("an error the block swallows still prevents the commit", async () => {
	failNext = [{ code: "ER_DUP_ENTRY", sqlMessage: "dup" }];
	await expect(run(async (trx) => { await trx.db_updateQ("t").catch(() => {}); })).rejects.toThrow("dup");
	expect(log).toEqual(["rollback"]);
});

test("a deadlock runs the whole block again", async () => {
	failNext = [null, { code: "ER_LOCK_DEADLOCK", sqlMessage: "Deadlock found" }];
	await run(async (trx) => { await trx.db_updateQ("t"); await trx.db_updateQ("t"); });
	expect(log).toEqual(["update", "rollback", "update", "update", "commit", "hook", "hook"]);
});

test("trx cannot be used after the block has ended", async () => {
	let kept;
	await run(async (trx) => { kept = trx; });
	await expect(kept.db_updateQ("t")).rejects.toThrow("already ended");
});

test("a call that is not awaited rolls the transaction back", async () => {
	await expect(run(async (trx) => { trx.db_updateQ("t"); })).rejects.toThrow("not awaited");
	expect(log).toEqual(["update", "rollback"]);
});

test("parallel calls run one at a time, and none runs after a failure", async () => {
	failNext = [null, { code: "ER_DUP_ENTRY", sqlMessage: "dup" }];
	await expect(run((trx) => Promise.all([trx.db_updateQ("t"), trx.db_updateQ("t"), trx.db_updateQ("t")]))).rejects.toThrow("dup");
	expect(log).toEqual(["update", "rollback"]);
});

test("a block past its time limit is abandoned and its connection dropped", async () => {
	const slow = { beginTransaction: async () => ({ ...(await driver.beginTransaction()), abort: async () => log.push("abort") }) };
	await expect(TRANSACTION.run(db, slow, "appdb", () => new Promise(() => {}), { timeout: 20 })).rejects.toMatchObject({ code: "TRANSACTION_TIMEOUT" });
	expect(log).toEqual(["abort"]);
});

test("a nested transaction joins the outer one, and its failure fails both", async () => {
	await run(async () => { await run(async (trx) => { await trx.db_updateQ("t"); }); });
	expect(log).toEqual(["update", "commit", "hook"]);

	log = [];
	await expect(run(async () => { await run(async () => { throw new Error("inner"); }).catch(() => {}); })).rejects.toThrow("inner");
	expect(log).toEqual(["rollback"]);
});
