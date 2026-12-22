"use strict";

// WEBHOOKS.receiveRequest: auth-key check, and what ends up in the log.

const { LogiksError } = require("./helpers/fakes");
global.LogiksError = LogiksError;
global._ = require("lodash");

const logs = [];
const updates = [];
global.MISC = { generateDefaultDBRecord: () => ({}), executeFunctionByName: async (name, params) => ({ ran: name, params }) };
global.VALIDATIONS = { validateRule: () => ({ status: true, errors: {} }) };

let webhookRow;
global._DB = {
	db_insertQ1: async (db, table, row) => { logs.push(row); return { insertId: 1 }; },
	db_updateQ: async (db, table, data) => { updates.push(data); },
	db_selectQ: async () => ({ results: webhookRow ? [webhookRow] : [] })
};

global.net = require("net");
global.AUTHKEY = require("../../api/controllers/authkey");
const WEBHOOKS = require("../../api/controllers/webhooks");

const request = (overrides = {}) => ({
	query: {}, params: { event: "paid" }, headers: {},
	meta: { appInfo: { appid: "app1" }, method: "POST", remoteIP: "1.2.3.4", headers: {} },
	...overrides
});

beforeEach(() => {
	logs.length = 0;
	updates.length = 0;
	webhookRow = { guid: "g1", func_name: "billing.paid", authkey: "s3cret-key", keep_log: "true" };
	jest.spyOn(console, "log").mockImplementation(() => {});
});
afterEach(() => jest.restoreAllMocks());

describe("webhook authentication", () => {
	test("the right key in the header runs the function", async () => {
		const out = await WEBHOOKS.receiveRequest("hook", request({ meta: { ...request().meta, headers: { "x-webhook-auth": "s3cret-key" } } }));
		expect(out).toMatchObject({ status: "success", ran: "billing.paid" });
	});

	test("a wrong or missing key is refused", async () => {
		expect(await WEBHOOKS.receiveRequest("hook", request())).toMatchObject({ status: "error", message: /Unauthorized/ });
		const wrong = request({ meta: { ...request().meta, headers: { "x-webhook-auth": "s3cret-kez" } } });
		expect(await WEBHOOKS.receiveRequest("hook", wrong)).toMatchObject({ status: "error" });
	});

	test("a key of a different length is refused without throwing", async () => {
		const short = request({ meta: { ...request().meta, headers: { "x-webhook-auth": "x" } } });
		expect(await WEBHOOKS.receiveRequest("hook", short)).toMatchObject({ status: "error" });
	});
});

describe("webhook request log", () => {
	test("credentials are redacted before the request is stored", async () => {
		const req = request({
			query: { auth: "s3cret-key", page: "1" },
			params: { auth: "s3cret-key", event: "paid" },
			headers: { "x-webhook-auth": "s3cret-key", authorization: "Bearer abc", cookie: "sid=1", "content-type": "application/json" },
			meta: { ...request().meta, headers: { "x-webhook-auth": "s3cret-key" } }
		});
		await WEBHOOKS.receiveRequest("hook", req);

		const stored = JSON.parse(logs[0].request_payload);
		expect(logs[0].request_payload).not.toContain("s3cret-key");
		expect(logs[0].request_payload).not.toContain("Bearer abc");
		expect(stored.headers["content-type"]).toBe("application/json");
		expect(stored.query.page).toBe("1");
		expect(stored.headers.authorization).toBe("[REDACTED]");
	});
});

describe("queued webhooks (use_queue)", () => {
	const authed = () => request({
		params: { event: "paid", auth: "s3cret-key" },
		meta: { ...request().meta, headers: { "x-webhook-auth": "s3cret-key", "x-signature": "abc" } }
	});

	beforeEach(() => {
		webhookRow.use_queue = "true";
		global.SERVER = { getBroker: () => ({ call: jest.fn(), emit: jest.fn(), broadcast: jest.fn() }) };
		global.BASEAPP = { getAppInfo: async (appid) => ({ appid }) };
		global.QUEUE = { publish: jest.fn(async () => ({ published: true })) };
		jest.spyOn(console, "warn").mockImplementation(() => {});
		jest.spyOn(console, "error").mockImplementation(() => {});
	});

	test("the request is queued without credentials and answered 202", async () => {
		const run = jest.spyOn(MISC, "executeFunctionByName");
		const req = authed();

		expect(await WEBHOOKS.receiveRequest("hook", req)).toEqual({ status: "accepted" });
		expect(req.meta.$statusCode).toBe(202);
		expect(run).not.toHaveBeenCalled();

		const [guid, key, message] = QUEUE.publish.mock.calls[0];
		expect([guid, key]).toEqual(["g1", "webhooks"]);
		expect(message).toMatchObject({ func: "billing.paid", logId: 1, meta: { appid: "app1", headers: { "x-signature": "abc" } } });
		expect(JSON.stringify(message)).not.toContain("s3cret-key");
	});

	test("an unavailable queue answers 503 and does not run the function inline", async () => {
		const run = jest.spyOn(MISC, "executeFunctionByName");
		for (const publish of [async () => false, async () => { throw new Error("broker down"); }]) {
			QUEUE.publish = publish;
			const req = authed();
			expect(await WEBHOOKS.receiveRequest("hook", req)).toMatchObject({ status: "error" });
			expect(req.meta.$statusCode).toBe(503);
		}
		expect(run).not.toHaveBeenCalled();
	});

	test("an unauthenticated request is never queued", async () => {
		await WEBHOOKS.receiveRequest("hook", request());
		expect(QUEUE.publish).not.toHaveBeenCalled();
	});

	test("the consumer runs the function with a context and logs the result", async () => {
		const run = jest.spyOn(MISC, "executeFunctionByName");
		const out = await WEBHOOKS.runQueued({ func: "billing.paid", params: { event: "paid" }, meta: { appid: "app1" }, keepLog: "true", logId: 1 });

		expect(out).toEqual({ status: "success" });
		expect(run.mock.calls[0][2].meta.appInfo).toEqual({ appid: "app1" });
		expect(updates.at(-1)).toMatchObject({ status_code: "200" });
	});

	test("a failing function is logged and rethrown so the queue retries it", async () => {
		jest.spyOn(MISC, "executeFunctionByName").mockRejectedValue(new Error("boom"));

		await expect(WEBHOOKS.runQueued({ func: "billing.paid", meta: {}, logId: 1 })).rejects.toThrow("boom");
		expect(updates.at(-1)).toMatchObject({ status_code: "500" });
	});

	test("a queue that never answers ends in 503 instead of a hanging request", async () => {
		jest.useFakeTimers();
		QUEUE.publish = () => new Promise(() => {});
		const req = authed();
		const out = WEBHOOKS.receiveRequest("hook", req);
		await jest.advanceTimersByTimeAsync(5000);

		expect(await out).toMatchObject({ status: "error" });
		expect(req.meta.$statusCode).toBe(503);
		jest.useRealTimers();
	});
});

describe("webhook request without a query object", () => {
	test("a missing auth header is refused, not a crash", async () => {
		const req = request();
		delete req.query;
		expect(await WEBHOOKS.receiveRequest("hook", req)).toMatchObject({ status: "error", message: /Unauthorized/ });
	});
});

describe("webhook ip whitelist", () => {
	const withKey = ip => request({ meta: { ...request().meta, remoteIP: ip, headers: { "x-webhook-auth": "s3cret-key" } } });

	test("an address outside the list is refused with 403 in the log", async () => {
		webhookRow.ip_whitelist = JSON.stringify(["10.0.0.0/8", "5.5.5.5"]);
		const out = await WEBHOOKS.receiveRequest("hook", withKey("1.2.3.4"));
		expect(out.status).toBe("error");
		expect(updates.pop()).toMatchObject({ status_code: "403" });
	});

	test("an exact address and a CIDR range pass, as JSON or comma separated", async () => {
		webhookRow.ip_whitelist = "5.5.5.5, 10.0.0.0/8";
		expect((await WEBHOOKS.receiveRequest("hook", withKey("5.5.5.5"))).status).toBe("success");
		webhookRow.ip_whitelist = JSON.stringify(["10.0.0.0/8"]);
		expect((await WEBHOOKS.receiveRequest("hook", withKey("10.9.8.7"))).status).toBe("success");
	});

	test("an empty list does not restrict", async () => {
		webhookRow.ip_whitelist = "";
		expect((await WEBHOOKS.receiveRequest("hook", withKey("1.2.3.4"))).status).toBe("success");
	});
});
