"use strict";

// admin.dashboard (everything in one call, a failing part does not fail the page) and
// admin.plugins.updates (git updates of plugins, forwarded to the workers).

const { startCluster, as, errorOf } = require("./helpers/adminCluster");
const { install } = require("./helpers/adminRedis");

describe("admin.dashboard and admin.plugins.updates", () => {
	let cluster, history, failing;
	const WORKER = "worker-test-1";

	const node = (cpu, ram) => ({ cpu: { utilization: cpu }, ram: { usedPercent: ram } });
	const sample = (cpu, unreachable = 0) => ({ unreachable, nodes: [{ cpu, ram: 50 }] });

	beforeAll(async () => {
		cluster = await startCluster({ services: ["dashboard", "pluginupdates"], workers: [WORKER] });
		install("ready");
		global._DB = { db_query: async () => ({ status: "success", results: [{ up: 1 }] }) };

		// What the dashboard reads. The services behind them have their own tests.
		const part = (name, answer) => () => { if (failing === name) throw new Error(`${name} is down`); return answer(); };
		cluster.gateway.createService({ name: "admin.monitor", actions: {
			collect: part("stats", () => ({ nodes: [node(40, 60), node(60, 80), { error: "no answer" }], cluster: { nodes: 3 } })),
			history: part("history", () => ({ samples: history }))
		} });
		cluster.gateway.createService({ name: "admin.system", actions: {
			info: part("system", () => ({ disk: { usedPercent: 33, total: 100, used: 33 }, runtime: { uptime: 500 }, build: { version: "9.9", commit: "abc" } })),
			database: part("database", () => ({ databases: { appdb: { ok: true, sizeBytes: 10 }, logdb: { ok: true, sizeBytes: 5 } } }))
		} });
		cluster.gateway.createService({ name: "admin.logs", actions: { errors: part("errors", () => ({ errors: [{ message: "boom" }] })) } });
		cluster.gateway.createService({ name: "admin.pm2", actions: { list: part("pm2", () => ({ totals: { processes: 4 } })) } });
		cluster.gateway.createService({ name: "admin.plugins", actions: { list: part("plugins", () => ({ plugins: [{}, {}] })) } });

		cluster.workers[0].createService({ name: "worker.install", actions: {
			gitCheck: ctx => { cluster.calls.push({ action: "worker.install.gitCheck", params: ctx.params }); return { plugins: [{ plugin: "a", behind: 2 }, { plugin: "b", behind: 0 }] }; },
			gitUpdate: ctx => { cluster.calls.push({ action: "worker.install.gitUpdate", params: ctx.params }); return { status: "success", plugin: ctx.params.plugin }; },
			gitRollback: ctx => { cluster.calls.push({ action: "worker.install.gitRollback", params: ctx.params }); return { status: "success" }; }
		} });
		await cluster.gateway.waitForServices(["admin.monitor", "admin.logs", "worker.install"], 10000);
	});
	afterAll(async () => cluster.stop());
	beforeEach(() => { cluster.calls.length = 0; failing = null; history = []; });

	const call = (action, params, who = "platform") => cluster.gateway.call(action, params, as(who));

	describe("admin.dashboard", () => {
		test("puts the parts together and averages only the nodes which answered", async () => {
			history = [sample(30), sample(40), sample(50)];
			const d = await call("admin.dashboard.get", {});

			expect(d).toMatchObject({
				cpu: { percent: 50 },
				ram: { percent: 70 },
				disk: { percent: 33, total: 100, used: 33 },
				processes: 4,
				modules: 2,
				failedJobs: 0,
				recentErrors: [{ message: "boom" }],
				deployment: { version: "test", commit: "abc" },
				uptime: { seconds: 500, sinceSamples: 3 },
				problems: []
			});
			expect(d.database).toMatchObject({ ok: true, sizeBytes: 15 });
		});

		test("says how much CPU changed since the oldest sample of the hour", async () => {
			history = [sample(30), sample(40)];
			expect((await call("admin.dashboard.get", {})).cpu).toEqual({ percent: 50, change: 20 });

			history = [sample(30)];                                        // one sample is nothing to compare with
			expect((await call("admin.dashboard.get", {})).cpu.change).toBeNull();
		});

		test("healthy percent is the share of samples in which every node answered", async () => {
			history = [sample(10, 0), sample(10, 1), sample(10, 0), sample(10, 0)];
			expect((await call("admin.dashboard.get", {})).uptime.healthyPercent).toBe(75);

			history = [];
			expect((await call("admin.dashboard.get", {})).uptime.healthyPercent).toBeNull();
		});

		test("a part which fails is left null and named under problems, the rest still comes", async () => {
			failing = "system";
			const d = await call("admin.dashboard.get", {});

			expect(d.problems).toEqual([{ part: "system", message: "system is down" }]);
			expect(d.disk).toBeNull();
			expect(d.uptime.seconds).toBeNull();
			expect(d.cpu.percent).toBe(50);
		});

		test("with no stats at all, nothing is invented", async () => {
			failing = "stats";
			const d = await call("admin.dashboard.get", {});
			expect(d.problems.map(p => p.part)).toContain("stats");
			expect(d.cpu).toEqual({ percent: null, change: null });
			expect(d.cluster).toBeNull();
		});

		test("platform admins only", async () => {
			expect(await errorOf(call("admin.dashboard.get", {}, "tenant"))).toBe("FORBIDDEN_PLATFORM_ADMIN_ONLY");
			expect(await errorOf(call("admin.dashboard.get", {}, "plain"))).toBe("FORBIDDEN_PLATFORM_ADMIN_ONLY");
		});
	});

	describe("admin.plugins.updates", () => {
		test("check lists the plugins which are behind, per worker", async () => {
			const res = await call("admin.plugins.updates.check", {});
			expect(res.updatesAvailable).toBe(1);
			expect(res.behind).toEqual([{ nodeId: WORKER, plugin: "a", behind: 2 }]);
			expect(res.workers).toHaveLength(1);
		});

		test("check passes the plugin name on, and refuses a worker which is not online", async () => {
			await call("admin.plugins.updates.check", { plugin: "a" });
			expect(cluster.calls[0].params).toEqual({ plugin: "a" });
			expect(await errorOf(call("admin.plugins.updates.check", { nodeId: "worker-nope" }))).toBe("WORKER_NOT_FOUND");
		});

		test("apply and rollback go to the named worker with only the fields the worker needs", async () => {
			expect(await call("admin.plugins.updates.apply", { nodeId: WORKER, plugin: "a" })).toMatchObject({ status: "success" });
			await call("admin.plugins.updates.rollback", { nodeId: WORKER, plugin: "a", commit: "abc123" });

			expect(cluster.calls).toEqual([
				expect.objectContaining({ action: "worker.install.gitUpdate", params: { plugin: "a" } }),
				expect.objectContaining({ action: "worker.install.gitRollback", params: { plugin: "a", commit: "abc123" } })
			]);
		});

		test("apply and rollback need a worker and a plugin, and a worker which is online", async () => {
			expect(await errorOf(call("admin.plugins.updates.apply", { plugin: "a" }))).toBe("VALIDATION_ERROR");
			expect(await errorOf(call("admin.plugins.updates.rollback", { nodeId: WORKER, plugin: "a" }))).toBe("VALIDATION_ERROR");
			expect(await errorOf(call("admin.plugins.updates.apply", { nodeId: "worker-nope", plugin: "a" }))).toBe("WORKER_NOT_FOUND");
			expect(cluster.calls).toHaveLength(0);
		});

		test("tenant admins cannot check or change plugin versions", async () => {
			expect(await errorOf(call("admin.plugins.updates.check", {}, "tenant"))).toBe("FORBIDDEN_PLATFORM_ADMIN_ONLY");
			expect(await errorOf(call("admin.plugins.updates.apply", { nodeId: WORKER, plugin: "a" }, "tenant"))).toBe("FORBIDDEN_PLATFORM_ADMIN_ONLY");
			expect(cluster.calls).toHaveLength(0);
		});
	});
});
