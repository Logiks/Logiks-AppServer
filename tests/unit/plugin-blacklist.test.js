"use strict";

// The plugin blacklist: the admin service that edits it, and the gateway middleware that enforces it.

const { ServiceBroker } = require("moleculer");
const { startCluster, as, errorOf } = require("./helpers/adminCluster");
const { install } = require("./helpers/adminRedis");

describe("plugin blacklist", () => {
	let cluster, BLACKLIST, audits;

	beforeAll(async () => {
		cluster = await startCluster({ services: ["pluginblacklist"] });
		install("ready");
		global.LogiksError = global.LogiksError || require("./helpers/fakes").LogiksError;
		BLACKLIST = require("../../api/lib/pluginblacklist");
		audits = [];
		cluster.gateway.createService({ name: "audit-tap", events: { "logs.audit": ctx => { audits.push(ctx.params); } } });
		await cluster.gateway.waitForServices(["audit-tap"]);
	});
	afterAll(async () => cluster.stop());
	beforeEach(() => { audits.length = 0; install("ready"); BLACKLIST.invalidate(); });

	const call = (action, params, who = "platform") => cluster.gateway.call(action, params, as(who));

	test("only a platform admin may change or read the list", async () => {
		expect(await errorOf(call("admin.plugins.blacklist.add", { plugin: "billing" }, "tenant"))).toBe("FORBIDDEN_PLATFORM_ADMIN_ONLY");
		expect(await errorOf(call("admin.plugins.blacklist.list", {}, "plain"))).toBeTruthy();
	});

	test("add, check, list and remove, with an audit row for each change", async () => {
		const added = await call("admin.plugins.blacklist.add", { plugin: "billing", reason: "incident 42" });
		expect(added.entry).toMatchObject({ reason: "incident 42", by: "root", expires_at: null });

		expect((await call("admin.plugins.blacklist.check", { plugin: "billing" })).blocked).toBe(true);
		expect((await call("admin.plugins.blacklist.list", {})).plugins.map(p => p.plugin)).toEqual(["billing"]);

		await call("admin.plugins.blacklist.remove", { plugin: "billing" });
		expect((await call("admin.plugins.blacklist.check", { plugin: "billing" })).blocked).toBe(false);
		expect(await errorOf(call("admin.plugins.blacklist.remove", { plugin: "billing" }))).toBe("PLUGIN_NOT_BLACKLISTED");

		await new Promise(r => setTimeout(r, 50));
		expect(audits.map(a => a.nature)).toEqual(["admin.plugins.blacklist.add", "admin.plugins.blacklist.remove"]);
	});

	test("platform services and bad ids cannot be listed", async () => {
		expect(await errorOf(call("admin.plugins.blacklist.add", { plugin: "admin" }))).toBe("PLUGIN_RESERVED");
		expect(await errorOf(call("admin.plugins.blacklist.add", { plugin: "../x" }))).toBe("INVALID_PLUGIN");
	});

	test("an entry with a ttl stops counting when it ends", async () => {
		await call("admin.plugins.blacklist.add", { plugin: "reports", ttlSec: 60 });
		expect(await BLACKLIST.isBlocked("reports")).toBeTruthy();

		const hash = _CACHE.getRedisInstance().hashes.get(BLACKLIST.KEY);
		hash.set("reports", JSON.stringify({ ...JSON.parse(hash.get("reports")), expires_at: new Date(Date.now() - 1000).toISOString() }));
		BLACKLIST.invalidate();
		expect(await BLACKLIST.isBlocked("reports")).toBeNull();
	});

	describe("the gateway middleware", () => {
		let broker;
		beforeAll(async () => {
			broker = new ServiceBroker({ nodeID: "mw-gateway", logger: false, middlewares: [BLACKLIST.middleware] });
			broker.createService({ name: "billing", actions: { ping: () => "pong" } });
			broker.createService({ name: "admin.thing", actions: { ping: () => "admin-pong" } });
			await broker.start();
		});
		afterAll(async () => broker.stop());

		test("calls pass until the plugin is listed, then fail with 503 PLUGIN_BLOCKED", async () => {
			expect(await broker.call("billing.ping")).toBe("pong");

			await BLACKLIST.add("billing", { reason: "maintenance" });
			const err = await broker.call("billing.ping").catch(e => e);
			expect(err).toMatchObject({ type: "PLUGIN_BLOCKED", code: 503 });

			await BLACKLIST.remove("billing");
			expect(await broker.call("billing.ping")).toBe("pong");
		});

		test("platform services are never stopped", async () => {
			expect(await broker.call("admin.thing.ping")).toBe("admin-pong");
		});

		test("when Redis cannot be read the last copy is used, and with none, calls pass", async () => {
			await BLACKLIST.add("billing", {});
			await BLACKLIST.list();                                   // copy taken
			_CACHE.getRedisInstance().hgetall = async () => { throw new Error("down"); };
			expect((await broker.call("billing.ping").catch(e => e)).type).toBe("PLUGIN_BLOCKED");

			BLACKLIST.invalidate();
			expect(await broker.call("billing.ping")).toBe("pong");   // nothing known, so allowed
		});
	});
});
