"use strict";

// admin.config (what runs, what may change) and admin.alerts (rules of the monitor). Platform admins only.

const { startCluster, as, errorOf } = require("./helpers/adminCluster");

describe("admin.config and admin.alerts", () => {
	let cluster, rules, audits;

	beforeAll(async () => {
		cluster = await startCluster({ services: ["config", "alerts"] });
		rules = { cpu: { threshold: 90, enabled: true, severity: "warning" } };
		// The monitor is tested on its own; here it only keeps the rules
		cluster.gateway.createService({
			name: "admin.monitor",
			actions: {
				rules: () => rules,
				active: () => [{ metric: "cpu" }],
				alertLog: ctx => [{ limit: ctx.params.limit }],
				setRules: ctx => { Object.entries(ctx.params.changes).forEach(([k, v]) => { rules[k] = { ...rules[k], ...v }; }); return rules; }
			}
		});
		audits = [];
		cluster.gateway.createService({ name: "audit-tap", events: { "logs.audit": ctx => { audits.push(ctx.params); } } });
		await cluster.gateway.waitForServices(["admin.monitor"]);
	});
	afterAll(async () => cluster.stop());
	beforeEach(() => { audits.length = 0; });

	const call = (action, params, who = "platform") => cluster.gateway.call(action, params, as(who));
	const settle = () => new Promise(resolve => setTimeout(resolve, 50));

	describe("admin.config", () => {
		test("get hides secrets and says what may be changed", async () => {
			CONFIG.api_secret = "hunter2";
			CONFIG.nested = { dbPassword: "pw", host: "localhost", debug_key: "k" };
			const res = await call("admin.config.get", {});

			expect(res.changeable).toEqual({ debug: "boolean", log_requests: "boolean", log_sql: "boolean" });
			expect(res.config.api_secret).toBe("********");
			expect(res.config.nested).toEqual({ dbPassword: "********", host: "localhost", debug_key: "********" });
			expect(JSON.stringify(res)).not.toContain("hunter2");
			delete CONFIG.api_secret; delete CONFIG.nested;
		});

		test("update changes a safe setting in memory and writes it to the audit log", async () => {
			CONFIG.log_sql = false;
			const res = await call("admin.config.update", { key: "log_sql", value: true });
			await settle();

			expect(res).toMatchObject({ status: "success", key: "log_sql", before: false, after: true, persisted: false });
			expect(CONFIG.log_sql).toBe(true);
			expect(audits).toEqual([expect.objectContaining({ nature: "ADMIN_CONFIG_CHANGED", ref_src: "config", ref_id: "log_sql" })]);
		});

		test("update refuses a wrong type, and any setting which is not on the list", async () => {
			CONFIG.debug = false;
			expect(await errorOf(call("admin.config.update", { key: "debug", value: "yes" }))).toBe("INVALID_VALUE");
			expect(await errorOf(call("admin.config.update", { key: "ROOT_PATH", value: "/etc" }))).toBe("VALIDATION_ERROR");
			expect(CONFIG.debug).toBe(false);
			expect(audits).toHaveLength(0);
		});

		test("only a platform admin can read or change it", async () => {
			expect(await errorOf(call("admin.config.get", {}, "tenant"))).toBe("FORBIDDEN_PLATFORM_ADMIN_ONLY");
			expect(await errorOf(call("admin.config.update", { key: "debug", value: true }, "tenant"))).toBe("FORBIDDEN_PLATFORM_ADMIN_ONLY");
			expect(await errorOf(call("admin.config.get", {}, "plain"))).toBe("FORBIDDEN_PLATFORM_ADMIN_ONLY");
		});
	});

	describe("admin.alerts", () => {
		test("list puts rules, active alerts and the recent log together", async () => {
			const res = await call("admin.alerts.list", { limit: 5 });
			expect(res).toEqual({ rules, active: [{ metric: "cpu" }], recent: [{ limit: 5 }] });
		});

		test("rules changes a threshold and audits it", async () => {
			const res = await call("admin.alerts.rules", { metric: "cpu", threshold: 75 });
			await settle();

			expect(res.status).toBe("success");
			expect(rules.cpu).toMatchObject({ threshold: 75, enabled: true });
			expect(audits).toEqual([expect.objectContaining({ nature: "ADMIN_ALERT_RULE", ref_id: "cpu" })]);
		});

		test("rules can switch a rule off, and a rule must change something", async () => {
			await call("admin.alerts.rules", { metric: "ram", enabled: false });
			expect(rules.ram.enabled).toBe(false);
			expect(await errorOf(call("admin.alerts.rules", { metric: "ram" }))).toBe("NOTHING_TO_UPDATE");
		});

		test("a percent over 100 is refused, a count of unreachable nodes is not a percent", async () => {
			expect(await errorOf(call("admin.alerts.rules", { metric: "heap", threshold: 101 }))).toBe("INVALID_THRESHOLD");
			expect(await errorOf(call("admin.alerts.rules", { metric: "unreachable", threshold: 5 }))).toBeNull();
			expect(await errorOf(call("admin.alerts.rules", { metric: "disk", threshold: 5 }))).toBe("VALIDATION_ERROR");
		});

		test("tenant admins cannot read or change the rules", async () => {
			expect(await errorOf(call("admin.alerts.list", {}, "tenant"))).toBe("FORBIDDEN_PLATFORM_ADMIN_ONLY");
			expect(await errorOf(call("admin.alerts.rules", { metric: "cpu", threshold: 1 }, "tenant"))).toBe("FORBIDDEN_PLATFORM_ADMIN_ONLY");
			expect(rules.cpu.threshold).toBe(75);
		});
	});
});
