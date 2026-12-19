"use strict";

// db/writeBuffer: batching, ordering, refused rows and an unreachable database.

global._ = require("lodash");
global.moment = require("moment");
global.log_throttled = () => {};

const lists = new Map(), keys = new Map(), sets = new Set();
const list = (k) => lists.get(k) || [];
const fakeRedis = {
	sadd: async (k, v) => { sets.add(v); },
	smembers: async () => [...sets],
	lpush: async (k, ...v) => { lists.set(k, [...v.reverse(), ...list(k)]); return list(k).length; },
	lrange: async (k) => [...list(k)],
	rpoplpush: async (from, to) => {
		const src = list(from);
		if (!src.length) return null;
		const v = src.pop();
		lists.set(to, [v, ...list(to)]);
		return v;
	},
	set: async (k, v) => { if (keys.has(k)) return null; keys.set(k, v); return "OK"; },
	eval: async (script, n, ...args) => {
		const k = args[0], token = args[n];
		if (keys.get(k) !== token) return 0;
		if (script.includes('"del"')) keys.delete(k);
		if (script.includes('"ltrim"')) lists.set(args[1], list(args[1]).slice(0, list(args[1]).length + args[n + 1] + 1));
		return 1;
	}
};

const calls = [];
const ok = { status: "success" };
global.CONFIG = { db_buffer: { threshold: 3 } };
global._CACHE = { getRedisInstance: () => fakeRedis };
global._DB = {
	db_dialect: () => null,
	db_insert_batchQ: jest.fn(),
	db_insertQ1: jest.fn(),
	db_updateQ: jest.fn()
};

const BUFFER = require("../../api/helpers/db/writeBuffer");

const insert = (n, extra = {}) => ({ op: "insert", data: { n, ...extra } });
const queue = (...entries) => fakeRedis.lpush("lgksdbbuf:appdb:t", ...entries.map(e => JSON.stringify(e)));
const waiting = () => list("lgksdbbuf:appdb:t").length + list("lgksdbbuf:appdb:t:processing").length;

beforeEach(() => {
	lists.clear(); keys.clear(); sets.clear(); calls.length = 0;
	_DB.db_insert_batchQ.mockReset().mockImplementation(async (db, t, rows) => { calls.push(["batch", rows.map(r => r.n)]); return ok; });
	_DB.db_insertQ1.mockReset().mockImplementation(async (db, t, row) => { calls.push(["insert", row.n]); return ok; });
	_DB.db_updateQ.mockReset().mockImplementation(async (db, t, data) => { calls.push(["update", data.n]); return ok; });
	jest.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => jest.restoreAllMocks());

test("writes are applied in order, consecutive inserts as batches of up to the threshold", async () => {
	await queue(insert(1), insert(2), insert(3), insert(4), { op: "update", data: { n: 5 }, where: { id: 1 } }, insert(6));

	expect(await BUFFER.flush("appdb", "t")).toBe(6);
	expect(calls).toEqual([["batch", [1, 2, 3]], ["insert", 4], ["update", 5], ["insert", 6]]);
	expect(waiting()).toBe(0);
	expect(keys.size).toBe(0);
});

test("rows with different columns are not put in one batch", async () => {
	await queue(insert(1), insert(2, { other: "x" }));
	await BUFFER.flush("appdb", "t");
	expect(calls).toEqual([["insert", 1], ["insert", 2]]);
});

test("a refused batch is retried row by row and only the bad row is set aside", async () => {
	_DB.db_insert_batchQ.mockResolvedValue({ status: "error", err_code: "ER_DUP_ENTRY", err_message: "dup" });
	_DB.db_insertQ1.mockImplementation(async (db, t, row) => row.n === 2 ? { status: "error", err_code: "ER_DUP_ENTRY", err_message: "dup" } : ok);
	await queue(insert(1), insert(2), insert(3));

	await BUFFER.flush("appdb", "t");
	expect(_DB.db_insertQ1).toHaveBeenCalledTimes(3);
	expect(list("lgksdbbuf:appdb:t:failed")).toHaveLength(1);
	expect(waiting()).toBe(0);
});

test("an unreachable database keeps the writes for the next flush", async () => {
	_DB.db_insert_batchQ.mockResolvedValueOnce({ status: "error", err_code: "ECONNREFUSED" });
	await queue(insert(1), insert(2));

	await expect(BUFFER.flush("appdb", "t")).rejects.toThrow("ECONNREFUSED");
	expect(waiting()).toBe(2);
	expect(keys.size).toBe(0);

	await BUFFER.flush("appdb", "t");
	expect(calls).toEqual([["batch", [1, 2]]]);
	expect(waiting()).toBe(0);
});

test("add flushes on reaching the threshold, and the timer pass flushes a remainder", async () => {
	await BUFFER.add("appdb", "t", [insert(1)]);
	expect(calls).toEqual([]);
	await BUFFER.flushAll();
	expect(calls).toEqual([["insert", 1]]);
});

test("a list locked by another node is left alone", async () => {
	keys.set("lgksdbbuf:appdb:t:lock", "other");
	await queue(insert(1));
	expect(await BUFFER.flush("appdb", "t")).toBe(0);
	expect(waiting()).toBe(1);
});

test("a node that lost the lock does not remove writes", async () => {
	_DB.db_insertQ1.mockImplementation(async () => { keys.set("lgksdbbuf:appdb:t:lock", "other"); return ok; });
	await queue(insert(1));
	expect(await BUFFER.flush("appdb", "t")).toBe(0);
	expect(waiting()).toBe(1);
});

test("a write that throws is set aside, but a lost connection is retried", async () => {
	_DB.db_insertQ1.mockRejectedValueOnce(new Error("bad value"));
	await queue(insert(1));
	await BUFFER.flush("appdb", "t");
	expect(list("lgksdbbuf:appdb:t:failed")).toHaveLength(1);
	expect(waiting()).toBe(0);

	_DB.db_insertQ1.mockResolvedValueOnce({ status: "error", err_message: "Connection terminated unexpectedly" });
	await queue(insert(2));
	await expect(BUFFER.flush("appdb", "t")).rejects.toThrow("Connection terminated");
	expect(waiting()).toBe(1);
});

test("data quoted in an error message does not make a bad row look like an outage", async () => {
	for (const error of [
		{ err_code: "ER_DUP_ENTRY", err_message: "Duplicate entry 'read-only' for key 't.name'" },
		{ err_code: "22P02", err_message: "invalid input syntax for type integer: \"deadlock\"" },
		{ err_code: "EREQUEST", err_message: "Violation of UNIQUE KEY constraint. The duplicate key value is (shutting down)." }
	]) {
		lists.clear();
		_DB.db_insertQ1.mockResolvedValueOnce({ status: "error", ...error });
		await queue(insert(1));
		await BUFFER.flush("appdb", "t");
		expect(list("lgksdbbuf:appdb:t:failed")).toHaveLength(1);
		expect(waiting()).toBe(0);
	}
});

test("an undefined value keeps its place, so a where condition is never dropped", async () => {
	await BUFFER.add("appdb", "t", [{ op: "update", data: { n: 1, note: undefined }, where: { id: 5, guid: undefined } }]);
	const stored = JSON.parse(list("lgksdbbuf:appdb:t")[0]);
	expect(stored.where).toEqual({ id: 5, guid: null });
	expect(stored.data).toEqual({ n: 1, note: null });
});

test("a rejected login keeps the writes", async () => {
	_DB.db_insertQ1.mockResolvedValueOnce({ status: "error", err_code: "ER_ACCESS_DENIED_ERROR", err_message: "Access denied" });
	await queue(insert(1));
	await expect(BUFFER.flush("appdb", "t")).rejects.toThrow("Access denied");
	expect(waiting()).toBe(1);
});

//Last, because a stopped buffer stays stopped
test("stop waits for the statement in progress, removes it, and starts no other", async () => {
	let finish;
	_DB.db_updateQ.mockImplementation(() => new Promise(resolve => { finish = () => resolve(ok); }));
	await queue({ op: "update", data: { n: 1 }, where: { id: 1 } }, { op: "update", data: { n: 2 }, where: { id: 2 } });

	const flushing = BUFFER.flush("appdb", "t");
	while (!finish) await new Promise(r => setImmediate(r));
	const stopped = BUFFER.stop();
	finish();
	await stopped;
	await flushing;

	expect(_DB.db_updateQ).toHaveBeenCalledTimes(1);
	expect(waiting()).toBe(1);
	expect(await BUFFER.flush("appdb", "t")).toBe(0);
});
