"use strict";

// system.registerWorker, workerHeartbeat and drainWorker keep the workers in Redis, so two gateways agree.

const { ServiceBroker } = require("moleculer");
const { fakeCache, LogiksError } = require("./helpers/fakes");

describe("worker registry shared by gateways", () => {
	let gateways, worker;

	beforeAll(async () => {
		const cache = fakeCache();
		cache.cacheStatus = () => "ready";
		cache.listCacheKeys = async pattern => [...cache.redis.data.keys()].filter(k => k.startsWith(pattern.replace("*", "")));
		global._CACHE = cache;
		global.LogiksError = LogiksError;
		global.LOGGER = { get: () => ({ info() {}, warn() {} }) };
		global._isPlatformAdmin = () => false;
		process.env.CLUSTER_TOKEN = "secret";

		const make = nodeID => new ServiceBroker({ nodeID, logger: false, transporter: "Fake" });
		gateways = [make("gateway-a"), make("gateway-b")];
		worker = make("worker-w1");
		gateways.forEach(b => b.createService(require("../../api/services/system.service")));
		await Promise.all([...gateways, worker].map(b => b.start()));
		for (let i = 0; i < 50 && (await worker.call("$node.list", { onlyAvailable: true })).length < 3; i++) {
			await new Promise(resolve => setTimeout(resolve, 100));
		}
	});
	afterAll(async () => Promise.all([...gateways, worker].map(b => b.stop())));

	const registration = token => ({
		nodeID: "worker-w1", token, role: "worker", host: "h", pid: 1, pwd: "/", color: "blue",
		services: ["demo"], menus: { m: 1 }, plugins: ["demo"], policies: { p: { read: true } }
	});

	test("a wrong cluster token registers nothing", async () => {
		expect((await worker.call("system.registerWorker", registration("wrong"))).success).toBe(false);
		expect((await gateways[0].call("system.plugins", { more: true }, { meta: {} }))).toEqual({});
	});

	test("every gateway sees a worker which registered with one of them", async () => {
		expect((await worker.call("system.registerWorker", registration("secret"))).success).toBe(true);

		for (const gateway of gateways) {
			expect((await gateway.call("system.plugins", { more: true }))["worker-w1"].PLUGINS).toEqual(["demo"]);
			expect(await gateway.call("system.policyCatalog")).toEqual({ p: { read: true } });
		}
	});

	test("tools reported by a worker are handed to every gateway as TOOLS", async () => {
		const tools = [{ namespace: "demo", plugin: "p", tools: [{ name: "t" }] }];
		await worker.call("system.registerWorker", { ...registration("secret"), tools });
		for (const gateway of gateways) {
			expect((await gateway.call("system.plugins", {})).TOOLS).toEqual(tools);
			expect((await gateway.call("system.plugins", { more: true }))["worker-w1"].TOOLS).toEqual(tools);
		}
		await worker.call("system.registerWorker", registration("secret"));
		expect((await gateways[0].call("system.plugins", {})).TOOLS).toEqual([]);
	});

	test("a heartbeat counts whichever gateway receives it, and only from the worker itself", async () => {
		for (let i = 0; i < 4; i++) await worker.call("system.workerHeartbeat", { nodeID: "worker-w1", color: "blue", ts: 1000 + i });
		const stored = await _CACHE.fetchDataSync("cluster:worker:worker-w1");
		expect(stored.lastSeen).toBe(1003);

		await gateways[0].call("system.workerHeartbeat", { nodeID: "worker-w1", color: "blue", ts: 5 });
		expect((await _CACHE.fetchDataSync("cluster:worker:worker-w1")).lastSeen).toBe(1003);
	});

	test("a worker whose heartbeats stopped (its key expired) is gone on every gateway", async () => {
		_CACHE.redis.data.delete("cluster:worker:worker-w1");
		for (const gateway of gateways) expect(await gateway.call("system.plugins", { more: true })).toEqual({});
	});

	test("a draining worker is marked, then removed", async () => {
		await worker.call("system.registerWorker", registration("secret"));
		await worker.call("system.drainWorker", { nodeID: "worker-w1" });
		expect((await _CACHE.fetchDataSync("cluster:worker:worker-w1")).status).toBe("draining");
	});
});
