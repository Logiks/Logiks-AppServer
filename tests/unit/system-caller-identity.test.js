"use strict";

// system.helpers / system.controllers: callWithCtx places ctx at the declared slot, and resolveCallerIdentity
// decides which user a helper call runs as (only a verified access token can give one).

const path = require("path");
const { ServiceBroker } = require("moleculer");

const SYSTEM = path.resolve(__dirname, "../../api/services/system.service.js");

const VALID = { id: "u1", userId: "u1", sessionId: "s1", username: "bob", privilege: 1, tenantId: "t1", roles: ["r"], scopes: ["s"], appId: "app1" };

let broker, verifyCalls;

beforeAll(async () => {
	global._ENV = global._ENV || {};
	global._ENV.HELPERS = ["TESTH"];
	global.CONFIG = { ...global.CONFIG, request_whitelist: { helpers: ["TESTH.*"], controllers: ["TESTH.*"] } };
	global._matchWhitelist = (list, name) => Array.isArray(list) && list.some(e => e === "*" || e === name || (e.endsWith(".*") && name.startsWith(e.slice(0, -1))));
	global.ENCRYPTER = { generateHash: async (t) => "hash:" + t };
	global.TENANT = { getTenantInfo: async (id) => ({ id }) };
	global.BASEAPP = { getAppInfo: async (id) => (id === "app1" ? { appid: "app1" } : null) };
	global.TESTH = {
		withCtx(a, ctx) { return { a, meta: ctx.meta, hasCall: typeof ctx.call === "function" }; },
		withDefaults(a, b = "dflt", ctx) { return { a, b, hasCtx: !!ctx }; },
		noCtx(a) { return { a, args: arguments.length }; },
		initialize() {}
	};

	broker = new ServiceBroker({ nodeID: "gw1", logger: false, transporter: null });
	verifyCalls = [];
	broker.createService({
		name: "auth",
		actions: {
			verifyAccessToken(ctx) {
				verifyCalls.push(ctx.params);
				if (ctx.params.token === "good") return { ...VALID };
				if (ctx.params.token === "noapp") return { ...VALID, appId: undefined };
				if (ctx.params.token === "badapp") return { ...VALID, appId: "missing" };
				throw new Error("bad token");
			}
		}
	});
	broker.loadService(SYSTEM);
	await broker.start();
});
afterAll(() => broker.stop());
beforeEach(() => { verifyCalls.length = 0; });

const helper = (cmd, params, meta = {}) => broker.call("system.helpers", { cmd, params }, { meta });
const tokenArg = (token) => ({ meta: { accessTokenRaw: token } });

describe("callWithCtx (through system.helpers)", () => {
	test("ctx goes to the declared slot, never the caller's data", async () => {
		const r = await helper("TESTH.withCtx", ["x", { meta: { user: { id: "evil" } } }]);
		expect(r.data.a).toBe("x");
		expect(r.data.hasCall).toBe(true);
		expect(r.data.meta.user).toBeUndefined();
	});

	test("missing arguments before ctx are padded so defaults apply", async () => {
		const r = await helper("TESTH.withDefaults", ["x"]);
		expect(r.data).toEqual({ a: "x", b: "dflt", hasCtx: true });
	});

	test("a method without ctx gets only the caller's arguments", async () => {
		const r = await helper("TESTH.noCtx", ["x"]);
		expect(r.data).toEqual({ a: "x", args: 1 });
	});
});

describe("resolveCallerIdentity (through system.helpers)", () => {
	test("a verified token gives the helper a user, session, tenant and app", async () => {
		const r = await helper("TESTH.withCtx", ["x", tokenArg("good")]);
		expect(r.data.meta.user).toMatchObject({ id: "u1", userId: "u1", username: "bob", tenantId: "t1", guid: "t1", sessionId: "s1", secure_hash: "hash:good", deviceId: "-", deviceType: "web" });
		expect(r.data.meta.sessionId).toBe("s1");
		expect(r.data.meta.tenantInfo).toEqual({ id: "t1" });
		expect(r.data.meta.appInfo).toEqual({ appid: "app1" });
		expect(r.data.meta.accessTokenRaw).toBe("good");
		expect(verifyCalls).toEqual([{ token: "good", returnAppId: true }]);
	});

	test("an invalid token is refused with 401", async () => {
		await expect(helper("TESTH.withCtx", ["x", tokenArg("bad")])).rejects.toMatchObject({ code: 401, type: "INVALID_TOKEN" });
	});

	test("a token that is not a string, or is empty, is ignored", async () => {
		for (const t of [123, "", null, {}]) {
			const r = await helper("TESTH.withCtx", ["x", tokenArg(t)]);
			expect(r.data.meta.user).toBeUndefined();
		}
		expect(verifyCalls).toHaveLength(0);
	});

	test("a token in some other argument slot is ignored", async () => {
		const r = await helper("TESTH.withCtx", [tokenArg("good")]);
		expect(r.data.meta.user).toBeUndefined();
		expect(verifyCalls).toHaveLength(0);
	});

	test("a method that does not declare ctx never verifies a token", async () => {
		await helper("TESTH.noCtx", [tokenArg("good")]);
		expect(verifyCalls).toHaveLength(0);
	});

	test("without app in the token, or when the app is unknown, the call continues with no appInfo", async () => {
		for (const t of ["noapp", "badapp"]) {
			const r = await helper("TESTH.withCtx", ["x", tokenArg(t)]);
			expect(r.data.meta.user.id).toBe("u1");
			expect(r.data.meta.appInfo).toBeUndefined();
		}
	});

	test("a gateway user request keeps the gateway's identity; the token argument is not used", async () => {
		const gwUser = { id: "gw", userId: "gw", guid: "tg" };
		const r = await helper("TESTH.withCtx", ["x", tokenArg("good")], { user: gwUser });
		expect(r.data.meta.user).toEqual(gwUser);
		expect(verifyCalls).toHaveLength(0);
	});

	test("the shared RPC ctx and its meta are not modified", async () => {
		const meta = { keep: 1 };
		await helper("TESTH.withCtx", ["x", tokenArg("good")], meta);
		expect(meta).toEqual({ keep: 1 });
	});
});

describe("resolveCallerIdentity: callers from another node", () => {
	// A remote node's request reaches the action with ctx.nodeID = the sender. The function is private, so it is
	// read from the loaded service file with a fake context.
	let resolve;
	beforeAll(() => {
		const src = require("fs").readFileSync(SYSTEM, "utf8");
		const pick = (name) => src.match(new RegExp(`(?:async )?function ${name}\\b[\\s\\S]*?\\n}\\n`))[0];
		resolve = new Function("LogiksError", "ENCRYPTER", "TENANT", "BASEAPP",
			[pick("buildUserFromVerifiedToken"), pick("getCtxIndex"), pick("resolveCallerIdentity"), "return resolveCallerIdentity;"].join("\n")
		)(global.LogiksError, global.ENCRYPTER, global.TENANT, global.BASEAPP);
	});

	const target = { m(a, ctx) {}, n(a) {} };
	const mkCtx = (nodeID, meta) => ({ nodeID, broker: { nodeID: "gw1" }, meta, call: async () => ({ ...VALID }) });

	test("meta.user, sessionId and tenantInfo sent by another node are removed", async () => {
		const ctx = mkCtx("worker9", { user: { id: "evil" }, sessionId: "x", tenantInfo: {}, other: 1 });
		const out = await resolve(ctx, target, "m", ["a"]);
		expect(out.meta).toEqual({ other: 1 });
		expect(ctx.meta.user).toEqual({ id: "evil" });     // the shared ctx is left alone
	});

	test("another node can still use a verified token", async () => {
		const out = await resolve(mkCtx("worker9", { user: { id: "evil" } }), target, "m", ["a", tokenArg("x")]);
		expect(out.meta.user.id).toBe("u1");
	});

	test("a local call (ctx.nodeID is the broker's own id, or not set yet) keeps meta.user", async () => {
		for (const id of ["gw1", null, undefined]) {
			const ctx = mkCtx(id, { user: { id: "gw" } });
			expect(await resolve(ctx, target, "m", ["a"])).toBe(ctx);
		}
	});
});
