"use strict";

// admin.loginLocks and admin.unlockLogin (admin.service.js): which accounts the failed-login counter has locked, and unlocking one.

const { startCluster, as, errorOf } = require("./helpers/adminCluster");
const { install } = require("./helpers/adminRedis");

describe("admin.loginLocks and admin.unlockLogin", () => {
	let cluster, redis;

	beforeAll(async () => { cluster = await startCluster({ services: [] }); });
	afterAll(async () => cluster.stop());
	beforeEach(() => {
		global.CONFIG = { ...(global.CONFIG || {}), security: { login_max_attempts: 5 } };
		redis = install("ready");
		redis.data.set("loginfail:demo:alice", "5");
		redis.data.set("loginfail:demo:bob", "2");
		redis.data.set("loginfail:other:alice", "7");
	});

	const call = (action, params, who = "platform") => cluster.gateway.call(action, params, as(who));

	test("a platform admin sees the locked accounts of every app, not the ones under the limit", async () => {
		const res = await call("admin.loginLocks", {});
		expect(res.maxAttempts).toBe(5);
		expect(res.accounts.map(a => `${a.appid}:${a.username}`)).toEqual(["other:alice", "demo:alice"]);
		expect(res.accounts.every(a => a.locked)).toBe(true);
	});

	test("onlyLocked: false also lists accounts with some failures", async () => {
		const res = await call("admin.loginLocks", { onlyLocked: false, appid: "demo" });
		expect(res.accounts.map(a => a.username).sort()).toEqual(["alice", "bob"]);
		expect(res.accounts.find(a => a.username === "bob").locked).toBe(false);
	});

	test("a tenant admin sees and unlocks their own app only", async () => {
		expect((await call("admin.loginLocks", { appid: "other" }, "tenant")).accounts.map(a => a.appid)).toEqual(["demo"]);

		const res = await call("admin.unlockLogin", { username: "Alice", appid: "other" }, "tenant");
		expect(res.cleared).toEqual([{ appid: "demo", attempts: 5 }]);
		expect(redis.data.has("loginfail:demo:alice")).toBe(false);
		expect(redis.data.has("loginfail:other:alice")).toBe(true);
	});

	test("a platform admin unlocks one app, or every app when none is named", async () => {
		await call("admin.unlockLogin", { username: "alice", appid: "other" });
		expect([...redis.data.keys()].sort()).toEqual(["loginfail:demo:alice", "loginfail:demo:bob"]);

		redis.data.set("loginfail:other:alice", "9");
		const res = await call("admin.unlockLogin", { username: "alice" });
		expect(res.cleared.map(c => c.appid).sort()).toEqual(["demo", "other"]);
	});

	test("a username is never a pattern: wildcards match nothing", async () => {
		expect(await errorOf(call("admin.unlockLogin", { username: "*" }))).toBe("NOT_LOCKED");
		expect(redis.data.size).toBe(3);
	});

	test("an unknown account is 404, a plain user is refused, Redis down is CACHE_DOWN", async () => {
		expect(await errorOf(call("admin.unlockLogin", { username: "nobody" }))).toBe("NOT_LOCKED");
		expect(await errorOf(call("admin.unlockLogin", { username: "alice" }, "plain"))).toBe("FORBIDDEN_ADMIN_ONLY");
		install("down");
		expect(await errorOf(call("admin.loginLocks", {}))).toBe("CACHE_DOWN");
	});
});
