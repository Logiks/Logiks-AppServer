"use strict";

// PROVIDERS.send: which Authorization header a provider gets, and that a caller cannot set one.

const mockAxios = jest.fn(async () => ({ status: 200, data: { ok: true } }));
global.axios = mockAxios;
global.MISC = { _replaceObj: async (o) => o, generateDefaultDBRecord: () => ({}) };

let provider;
global._DB = {
	db_selectQ: async () => ({ results: [provider] }),
	db_updateQ: () => {},
	db_insertQ1: async () => {},
	db_now: () => "now"
};
const PROVIDERS = require("../../api/controllers/providers");

const sentHeaders = async (info, callerHeaders = {}) => {
	provider = { server_url: "https://p.example", ...info };
	mockAxios.mockClear();
	await PROVIDERS.send("g1", "code", "/x", null, { headers: callerHeaders }, "GET");
	return mockAxios.mock.calls[0][0].headers;
};

describe("PROVIDERS.send Authorization header", () => {
	test.each([
		["bearer", "Bearer k1"],
		["basic", "Basic k1"],
		["Basic", "Basic k1"]
	])("type %s sends %s", async (type, expected) => {
		expect((await sentHeaders({ authorization: type, authorization_key: "k1" })).Authorization).toBe(expected);
	});

	test.each(["apikey", "APIKEY"])("type %s sends X-API-Key, not Authorization", async (type) => {
		const h = await sentHeaders({ authorization: type, authorization_key: "k1" });
		expect(h["X-API-Key"]).toBe("k1");
		expect(h).not.toHaveProperty("Authorization");
	});

	test("an Authorization set on the provider row overrides the auth type", async () => {
		const h = await sentHeaders({ authorization: "bearer", authorization_key: "k1", headers: JSON.stringify({ authorization: "Custom abc", "X-Extra": "1" }) });
		expect(h.authorization).toBe("Custom abc");
		expect(h).not.toHaveProperty("Authorization");
		expect(h["X-Extra"]).toBe("1");
	});

	test("GET sends no body, POST keeps an empty one", async () => {
		await sentHeaders({});
		expect(mockAxios.mock.calls[0][0]).not.toHaveProperty("data");
		provider = { server_url: "https://p.example" };
		await PROVIDERS.send("g1", "code", "/x", null, {}, "POST");
		expect(mockAxios.mock.calls[1][0].data).toEqual({});
	});

	test("an unknown type sends no header, never a bare key", async () => {
		const warn = jest.spyOn(console, "warn").mockImplementation(() => {});
		expect(await sentHeaders({ authorization: "digest", authorization_key: "k1" })).not.toHaveProperty("Authorization");
		expect(await sentHeaders({ authorization: "", authorization_key: "k1" })).not.toHaveProperty("Authorization");
		expect(await sentHeaders({ authorization_key: "k1" })).not.toHaveProperty("Authorization");
		warn.mockRestore();
	});

	test("no key sends no header", async () => {
		expect(await sentHeaders({ authorization: "bearer", authorization_key: "" })).not.toHaveProperty("Authorization");
		expect(await sentHeaders({ authorization: "bearer" })).not.toHaveProperty("Authorization");
	});

	test("the provider's own auth wins over a caller-supplied one, which is dropped", async () => {
		const h = await sentHeaders({ authorization: "bearer", authorization_key: "k1" }, { authorization: "Bearer evil", "X-Api-Key": "evil", "X-Other": "ok" });
		expect(h.Authorization).toBe("Bearer k1");
		expect(h.authorization).toBeUndefined();
		expect(h["X-Api-Key"]).toBeUndefined();
		expect(h["X-Other"]).toBe("ok");
	});

	test("a caller cannot add Authorization to a provider that has none", async () => {
		const h = await sentHeaders({ authorization: "bearer" }, { Authorization: "Bearer evil" });
		expect(h.Authorization).toBeUndefined();
	});

	test("the stored provider record is not modified", async () => {
		const info = { authorization: "BEARER", authorization_key: "k1" };
		await sentHeaders(info);
		expect(provider.authorization).toBe("BEARER");
	});
});
