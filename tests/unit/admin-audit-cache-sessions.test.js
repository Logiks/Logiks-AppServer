"use strict";

// admin.audit (who changed what), admin.cache (Redis status and flush) and admin.sessions (who is logged in).

const { startCluster, as, errorOf } = require("./helpers/adminCluster");
const { install } = require("./helpers/adminRedis");

describe("admin.audit, admin.cache and admin.sessions", () => {
	let cluster, redis, queries, auditRows, audits;

	beforeAll(async () => {
		cluster = await startCluster({ services: ["audit", "cache", "sessions"] });
		redis = install("ready");
		audits = [];
		cluster.gateway.createService({ name: "audit-tap", events: { "logs.audit": ctx => { audits.push(ctx.params); } } });
		await cluster.gateway.waitForServices(["audit-tap"]);
	});
	afterAll(async () => cluster.stop());
	beforeEach(() => { audits.length = 0; install("ready"); redis = _CACHE.getRedisInstance(); });

	const call = (action, params, who = "platform", extra) => cluster.gateway.call(action, params, as(who, extra));
	const settle = () => new Promise(resolve => setTimeout(resolve, 50));

	describe("admin.audit", () => {
		beforeEach(() => {
			queries = [];
			auditRows = [{ id: 2 }, { id: 1 }];
			global._DB = { db_query: async (db, sql, values) => { queries.push({ db, sql, values }); return { status: "success", results: /COUNT/.test(sql) ? [{ n: 7 }] : auditRows }; } };
		});

		test("a platform admin reads the audit log, newest first, limited to 500", async () => {
			const res = await call("admin.audit.list", { limit: 9999 });
			expect(res).toEqual({ type: "audit", rows: auditRows });
			expect(queries[0].db).toBe("logdb");
			expect(queries[0].sql).toMatch(/FROM log_audit ORDER BY id DESC LIMIT 500 OFFSET 0/);
		});

		test("a tenant admin only sees their own app, whatever they ask for", async () => {
			await call("admin.audit.list", { appid: "other" }, "tenant");
			expect(queries[0].sql).toMatch(/WHERE appid = \?/);
			expect(queries[0].values).toEqual(["demo"]);
		});

		test("filters go in as values, never into the SQL text", async () => {
			await call("admin.audit.list", { type: "activity", nature: "x'; DROP TABLE log_audit;--", user: "bob", appid: "demo" });
			const { sql, values } = queries[0];
			expect(sql).toMatch(/FROM log_activities WHERE appid = \? AND category = \? AND created_by = \?/);
			expect(sql).not.toMatch(/DROP/);
			expect(values).toEqual(["demo", "x'; DROP TABLE log_audit;--", "bob"]);
		});

		test("a database error is not shown as an empty log", async () => {
			global._DB.db_query = async () => ({ status: "error" });
			expect(await errorOf(call("admin.audit.list", {}))).toBe("AUDIT_NOT_READ");
		});

		test("verify counts the rows whose hash no longer matches", async () => {
			auditRows = [{ id: 5, appid: "demo" }];
			const res = await call("admin.audit.verify", {});
			expect(res).toMatchObject({ type: "audit", checked: 7, changed: 1, intact: false, rows: auditRows });
			expect(queries[1].sql).toMatch(/WHERE \(before_hash <> sha1\(before_state\)/);
		});

		test("verify says intact when nothing changed, and keeps a tenant to their app", async () => {
			auditRows = [];
			const res = await call("admin.audit.verify", { type: "activity" }, "tenant");
			expect(res).toMatchObject({ checked: 7, changed: 0, intact: true });
			expect(queries[1].sql).toMatch(/WHERE appid = \? AND \(pre_hash/);
		});

		test("someone who is not an admin gets nothing", async () => {
			expect(await errorOf(call("admin.audit.list", {}, "plain"))).toBe("FORBIDDEN_ADMIN_ONLY");
			expect(queries).toHaveLength(0);
		});
	});

	describe("admin.cache", () => {
		test("status reports Redis in numbers, and counts keys by prefix", async () => {
			["page:a", "page:b", "user:1", "plain"].forEach(k => redis.data.set(k, "1"));
			const res = await call("admin.cache.status", {});

			expect(res).toMatchObject({ ready: true, version: "7.0.0", keys: 4, connectedClients: 2, hitRate: 75, hits: 75, misses: 25, prefixesComplete: true });
			expect(res.memory).toMatchObject({ used: 1000, peak: 2000, evictionPolicy: "noeviction" });
			expect(res.prefixes).toEqual({ "page:": 2, "user:": 1, "(none)": 1 });
		});

		test("status says so when Redis is down, instead of failing", async () => {
			install("down");
			expect(await call("admin.cache.status", {})).toEqual({ status: "down", ready: false });
		});

		test("flush deletes the keys of a prefix, and audits it", async () => {
			["page:a", "page:b", "pagelike", "other:x"].forEach(k => redis.data.set(k, "1"));
			const res = await call("admin.cache.flush", { prefix: "page:" });
			await settle();

			expect(res).toEqual({ status: "success", prefix: "page:", deleted: 2 });
			expect([...redis.data.keys()].sort()).toEqual(["other:x", "pagelike"]);
			expect(audits).toEqual([expect.objectContaining({ nature: "ADMIN_CACHE_FLUSHED", ref_id: "page:" })]);
		});

		test("flush will not touch sessions or cluster data without force", async () => {
			redis.data.set("user:abc", "1");
			redis.data.set("cluster:workers", "1");

			expect(await errorOf(call("admin.cache.flush", { prefix: "user:" }))).toBe("PROTECTED_PREFIX");
			expect(await errorOf(call("admin.cache.flush", { prefix: "us" }))).toBe("PROTECTED_PREFIX");            // a shorter prefix reaches them too
			expect(await errorOf(call("admin.cache.flush", { prefix: "cluster:workers" }))).toBe("PROTECTED_PREFIX");
			expect(redis.data.size).toBe(2);

			const forced = await call("admin.cache.flush", { prefix: "user:", force: true });
			expect(forced.deleted).toBe(1);
			expect(redis.data.has("user:abc")).toBe(false);
		});

		test("flush takes text, not a pattern, and a prefix of at least two characters", async () => {
			redis.data.set("page:a", "1");
			expect(await errorOf(call("admin.cache.flush", { prefix: "*" }))).toBe("VALIDATION_ERROR");
			expect(await errorOf(call("admin.cache.flush", { prefix: "pa*" }))).toBe("INVALID_PREFIX");
			expect(await errorOf(call("admin.cache.flush", { prefix: "p[a]" }))).toBe("INVALID_PREFIX");
			expect(redis.data.size).toBe(1);
		});

		test("flush refuses when Redis is down, and for tenant admins", async () => {
			expect(await errorOf(call("admin.cache.flush", { prefix: "page:" }, "tenant"))).toBe("FORBIDDEN_PLATFORM_ADMIN_ONLY");
			expect(await errorOf(call("admin.cache.status", {}, "tenant"))).toBe("FORBIDDEN_PLATFORM_ADMIN_ONLY");
			install("down");
			expect(await errorOf(call("admin.cache.flush", { prefix: "page:" }))).toBe("CACHE_DOWN");
		});
	});

	describe("admin.sessions", () => {
		const session = (id, tenantId, userId, startedAt) => {
			const sessionId = `${id}:${startedAt}`;
			redis.data.set(`refresh:ref:${sessionId}`, JSON.stringify({ sessionId, tenantId, userId, deviceType: "web", ip: "1.2.3.4" }));
			redis.ttls.set(`refresh:ref:${sessionId}`, 3600);
			return sessionId;
		};

		test("a platform admin sees all sessions, newest first, and can filter", async () => {
			session("a", "t1", "u1", 1000); session("b", "t2", "u2", 3000); session("c", "t1", "u3", 2000);

			const all = await call("admin.sessions.list", {});
			expect(all.total).toBe(3);
			expect(all.sessions.map(s => s.userId)).toEqual(["u2", "u3", "u1"]);
			expect(all.sessions[0]).toMatchObject({ tenantId: "t2", deviceType: "web", ip: "1.2.3.4", expiresInSeconds: 3600, startedAt: new Date(3000).toISOString() });

			expect((await call("admin.sessions.list", { tenantId: "t1" })).total).toBe(2);
			expect((await call("admin.sessions.list", { userId: "u3" })).sessions).toHaveLength(1);
			expect((await call("admin.sessions.list", { limit: 1 })).sessions).toHaveLength(1);
		});

		test("a tenant admin sees their own tenant only, even if they ask for another", async () => {
			session("a", "t1", "u1", 1000); session("b", "t2", "u2", 3000);
			const res = await call("admin.sessions.list", { tenantId: "t2" }, "tenant", { user: { username: "ta", privilege: "user", roles: ["admin"], tenantId: "t1" } });
			expect(res.sessions.map(s => s.userId)).toEqual(["u1"]);
		});

		test("a record which is not JSON is skipped, not fatal", async () => {
			session("a", "t1", "u1", 1000);
			redis.data.set("refresh:ref:broken:1", "{not json");
			expect((await call("admin.sessions.list", {})).total).toBe(1);
		});

		test("revoke removes the session, its access record and its place in the user's set", async () => {
			const id = session("a", "t1", "u1", 1000);
			redis.data.set(`user:${id}`, "{}");
			await redis.sadd("user_sessions:t1:u1", `ref:${id}`);

			expect(await call("admin.sessions.revoke", { sessionId: id })).toEqual({ status: "success", sessionId: id });
			await settle();

			expect(redis.data.has(`refresh:ref:${id}`)).toBe(false);
			expect(redis.data.has(`user:${id}`)).toBe(false);
			expect(await redis.smembers("user_sessions:t1:u1")).toEqual([]);
			expect(audits).toEqual([expect.objectContaining({ nature: "ADMIN_SESSION_REVOKED", ref_id: id })]);
			expect(await errorOf(call("admin.sessions.revoke", { sessionId: id }))).toBe("SESSION_NOT_FOUND");
		});

		test("a tenant admin cannot end a session of another tenant, and cannot tell it exists", async () => {
			const id = session("b", "t2", "u2", 3000);
			const tenant = { user: { username: "ta", privilege: "user", roles: ["admin"], tenantId: "t1" } };

			expect(await errorOf(call("admin.sessions.revoke", { sessionId: id }, "tenant", tenant))).toBe("SESSION_NOT_FOUND");
			expect(redis.data.has(`refresh:ref:${id}`)).toBe(true);
			expect(audits).toHaveLength(0);

			const own = session("a", "t1", "u1", 1000);
			expect(await call("admin.sessions.revoke", { sessionId: own }, "tenant", tenant)).toMatchObject({ status: "success" });
		});

		test("without Redis there are no sessions to read, and nobody who is not an admin may ask", async () => {
			expect(await errorOf(call("admin.sessions.list", {}, "plain"))).toBe("FORBIDDEN_ADMIN_ONLY");
			install("down");
			expect(await errorOf(call("admin.sessions.list", {}))).toBe("CACHE_DOWN");
			expect(await errorOf(call("admin.sessions.revoke", { sessionId: "x" }))).toBe("CACHE_DOWN");
		});
	});
});
