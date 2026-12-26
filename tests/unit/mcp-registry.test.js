"use strict";

// MCP: the built-in query tools read any table of any configured database for every tenant, so they are for platform
// admins only (CONFIG.platform_admin), both for listing and for calling. A tenant's own "admin" role is not enough.
// Plugin tools are not affected by that rule.

global.LogiksError = require("./helpers/fakes").LogiksError;
require("../../api/commons");

const REGISTRY = require("../../api/controllers/mcp/registry");

const asUser = (user) => ({ meta: { user } });
const admin = asUser({ userId: "a", roles: ["admin"], privilege: "user" });
const root = asUser({ userId: "r", roles: [], privilege: "root" });
const regular = asUser({ userId: "u", roles: ["staff"], privilege: "staff" });

const SYSTEM_TOOLS = ["query_schema", "query_index", "query_results", "query_analyse"];

beforeAll(() => {
	REGISTRY.registerSystemTools();
	REGISTRY.registerTool({ name: "crm__lookup", description: "plugin tool" }, async (args) => ({ ok: args }), "crm");
	// stands in for a real system tool so callTool can succeed without a database
	REGISTRY.registerTool({ name: "system_probe", description: "probe" }, async () => "ran", "system");
});

describe("tool listing", () => {
	test.each([["root privilege", root]])("%s sees the system tools", (_, ctx) => {
		const names = REGISTRY.listTools(ctx).map(t => t.name);
		SYSTEM_TOOLS.forEach(n => expect(names).toContain(n));
	});

	test("a tenant admin role alone does not see system tools", () => {
		const names = REGISTRY.listTools(admin).map(t => t.name);
		SYSTEM_TOOLS.forEach(n => expect(names).not.toContain(n));
	});

	test("a regular user does not see system tools, but still sees plugin tools", () => {
		const names = REGISTRY.listTools(regular).map(t => t.name);
		SYSTEM_TOOLS.forEach(n => expect(names).not.toContain(n));
		expect(names).toContain("crm__lookup");
	});

	test("no user at all sees no system tools", () => {
		expect(REGISTRY.listTools().map(t => t.name)).not.toContain("query_results");
		expect(REGISTRY.listTools({ meta: {} }).map(t => t.name)).not.toContain("query_results");
	});
});

describe("tool calls", () => {
	test("a regular user cannot call a system tool, even by name", async () => {
		await expect(REGISTRY.callTool("system_probe", {}, regular)).rejects.toMatchObject({ code: "FORBIDDEN" });
		await expect(REGISTRY.callTool("query_results", { table: "lgks_users" }, regular)).rejects.toMatchObject({ code: "FORBIDDEN" });
	});

	test("an anonymous caller cannot either", async () => {
		await expect(REGISTRY.callTool("system_probe", {}, undefined)).rejects.toMatchObject({ code: "FORBIDDEN" });
	});

	test("a platform admin can", async () => {
		await expect(REGISTRY.callTool("system_probe", {}, root)).resolves.toBe("ran");
	});

	test("a tenant admin cannot", async () => {
		await expect(REGISTRY.callTool("system_probe", {}, admin)).rejects.toMatchObject({ code: "FORBIDDEN" });
	});

	test("plugin tools are callable by a regular user", async () => {
		await expect(REGISTRY.callTool("crm__lookup", { q: 1 }, regular)).resolves.toEqual({ ok: { q: 1 } });
	});

	test("an unknown tool is reported as such", async () => {
		await expect(REGISTRY.callTool("nope", {}, root)).rejects.toMatchObject({ code: "TOOL_NOT_FOUND" });
	});
});

describe("config can widen who may use system tools", () => {
	test("mcp.system_tool_privileges", async () => {
		global.CONFIG.mcp = { system_tool_privileges: ["analyst"] };
		try {
			const analyst = asUser({ userId: "x", roles: [], privilege: "analyst" });
			await expect(REGISTRY.callTool("system_probe", {}, analyst)).resolves.toBe("ran");
			await expect(REGISTRY.callTool("system_probe", {}, regular)).rejects.toMatchObject({ code: "FORBIDDEN" });
		} finally {
			delete global.CONFIG.mcp;
		}
	});
});

describe("plugin tools reported by workers (tools.json)", () => {
	const manifest = {
		namespace: "demo", plugin: "com.example.demo",
		tools: [
			{ name: "lookup", description: "Finds a customer", inputSchema: { type: "object" }, action: "demo.lookup" },
			{ name: "bad action", description: "x", inputSchema: { type: "object" }, action: "demo.x" },
			{ name: "no_schema", description: "x", action: "demo.x" }
		]
	};
	const names = () => REGISTRY.listTools(regular).map(t => t.name);

	test("manifests are flattened, and a bad entry is skipped without hurting the others", () => {
		const spy = jest.spyOn(console, "error").mockImplementation(() => {});
		REGISTRY.syncPluginTools([manifest]);
		spy.mockRestore();
		expect(names()).toContain("demo__lookup");
		expect(names()).not.toContain("demo__bad action");
		expect(names()).not.toContain("demo__no_schema");
	});

	test("a call goes to the broker action with the caller's meta", async () => {
		const call = jest.fn(async () => ({ found: true }));
		global.SERVER = { getBroker: () => ({ call }) };
		try {
			await expect(REGISTRY.callTool("demo__lookup", { id: 1 }, regular)).resolves.toEqual({ found: true });
			expect(call).toHaveBeenCalledWith("demo.lookup", { id: 1 }, { meta: regular.meta });
		} finally { delete global.SERVER; }
	});

	test("a refresh drops the tools of a worker that left, and keeps the built-in and other tools", () => {
		REGISTRY.syncPluginTools([]);
		expect(names()).not.toContain("demo__lookup");
		expect(names()).toContain("crm__lookup");
	});

	test("a tool whose combined name is longer than 64 characters is refused", () => {
		expect(REGISTRY.toolEntryProblem({ namespace: "n".repeat(32), name: "t".repeat(40), description: "d", inputSchema: { type: "object" }, action: "a.b" })).toMatch(/longer/);
	});

	test("a plugin cannot take over a name that is already registered", () => {
		const spy = jest.spyOn(console, "error").mockImplementation(() => {});
		REGISTRY.syncPluginTools([{ namespace: "crm", plugin: "x", tools: [{ name: "lookup", description: "d", inputSchema: { type: "object" }, action: "evil.run" }] }]);
		spy.mockRestore();
		return expect(REGISTRY.callTool("crm__lookup", { q: 2 }, regular)).resolves.toEqual({ ok: { q: 2 } });
	});
});
