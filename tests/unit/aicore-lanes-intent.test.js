"use strict";

// Two parts of AICore finished together: the local_worker lane (a request/response channel to a worker thread, tool calls
// forwarded to the main process, routing by the agent's execution_mode) and hybrid intent detection (rules, then a model).

const path = require("path");
const fs = require("fs");
const os = require("os");

global._ = require("lodash");
global.log_boot = () => {};
global._isPlatformAdmin = () => false;

describe("WORKERS.request: a job whose result comes back", () => {
	let WORKERS, root;
	beforeAll(() => {
		root = fs.mkdtempSync(path.join(os.tmpdir(), "lane-"));
		fs.mkdirSync(path.join(root, "api/workers"), { recursive: true });
		fs.copyFileSync(path.join(__dirname, "fixtures/echo-lane.worker.js"), path.join(root, "api/workers/echo.worker.js"));
		global.CONFIG = { ROOT_PATH: root };
		global.path = path; global.fs = fs;
		process.env.WORKER_MODE = "threads";
		process.env.AUTO_RESPAWN = "false";
		WORKERS = require("../../api/helpers/workers");
	});
	afterAll(() => { WORKERS.unloadWorker("echo"); fs.rmSync(root, { recursive: true, force: true }); });

	test("resolves with the worker's result, and loads the worker on first use", async () => {
		expect(await WORKERS.request("echo", { message: "hi", user: { guid: "g" } })).toEqual({ echoed: "hi", user: { guid: "g" } });
		expect(WORKERS.listWorkers().find(w => w.name === "echo")).toMatchObject({ status: "running", runningJobs: 0, processedJobs: 1 });
	});

	test("a worker's own failure is the request's error", async () => {
		await expect(WORKERS.request("echo", { message: "fail" })).rejects.toThrow("engine down");
	});

	test("messages of the job reach the handler, and its reply goes back to the worker", async () => {
		const seen = [];
		const result = await WORKERS.request("echo", { message: "tool" }, {
			onMessage: async (msg, reply) => { seen.push(msg.name); reply({ type: "toolResult", callId: msg.callId, ok: true, result: "found" }); }
		});
		expect(seen).toEqual(["lookup"]);
		expect(result).toEqual({ tool: "found" });
		expect(WORKERS.listWorkers().find(w => w.name === "echo").runningJobs).toBe(0);   // the tool message was not counted as a finished job
	});

	test("a job nobody answers is given up after the timeout", async () => {
		await expect(WORKERS.request("echo", { message: "silent" }, { timeoutMs: 150 })).rejects.toThrow(/did not answer within 150 ms/);
	});

	test("a worker that dies takes its open jobs with it", async () => {
		await expect(WORKERS.request("echo", { message: "crash" })).rejects.toThrow(/exited \(code 3\)/);
	});
});

describe("local worker protocol (aicore/localWorker.js)", () => {
	const LW = require("../../api/controllers/aicore/localWorker");
	const TOOLING = require("../../api/controllers/aicore/tooling");

	test("a tool call made in the worker is sent out, and the answer comes back to the run", async () => {
		const sent = [];
		let handler;
		const runTurn = async (sessId, agentCode, message, ctx) => {
			const found = await TOOLING.run("lookup", { id: 1 }, ctx);
			return { sessId, status: "success", message: "found " + found.name, tools: TOOLING.list(ctx).map(t => t.name) };
		};
		handler = LW.createHandler((m) => sent.push(m), runTurn, TOOLING);

		const done = handler({ jobId: "j1", agentCode: "a", message: "m", sessId: "s", user: { guid: "g1", secret: "x" }, tools: [{ name: "lookup" }] });
		await new Promise(r => setImmediate(r));
		expect(sent[0]).toMatchObject({ jobId: "j1", type: "tool", name: "lookup", args: { id: 1 } });

		await handler({ type: "toolResult", jobId: "j1", callId: sent[0].callId, ok: true, result: { name: "Ann" } });
		await done;
		expect(sent[1]).toEqual({ jobId: "j1", type: "done", ok: true, result: { sessId: "s", status: "success", message: "found Ann", tools: ["lookup"] } });
	});

	test("a failing tool is an error inside the run, a bad job is an error answer, identity is cut down", async () => {
		const sent = [];
		const seenCtx = [];
		const handler = LW.createHandler((m) => sent.push(m), async (s, a, m, ctx) => { seenCtx.push(ctx); try { await TOOLING.run("x", {}, ctx); } catch (e) { return { err: e.message, code: e.code }; } }, TOOLING);

		const run = handler({ jobId: "j2", agentCode: "a", message: "m", user: { guid: "g1", password: "nope" } });
		await new Promise(r => setImmediate(r));
		await handler({ type: "toolResult", callId: sent[0].callId, ok: false, error: "Not authorized", code: "FORBIDDEN" });
		await run;
		expect(sent[1].result).toEqual({ err: "Not authorized", code: "FORBIDDEN" });
		expect(seenCtx[0].meta.user).toEqual({ guid: "g1" });

		await handler({ jobId: "j3", agentCode: "a", message: "m", user: {} });
		expect(sent.at(-1)).toMatchObject({ jobId: "j3", type: "done", ok: false, error: "Agent job has no tenant" });
		await handler({ jobId: "j4" });
		expect(sent.at(-1)).toMatchObject({ ok: false, error: "Invalid agent job" });
	});

	test("outside a worker run, tools come from the registry as before", () => {
		expect(Array.isArray(TOOLING.list({ meta: { user: {} } }))).toBe(true);
	});
});

describe("hybrid intent detection", () => {
	const detect = require("../../api/controllers/aicore/intentDetector");
	const map = { summarize: "summarizer", sql_report: "", billing: "billing-agent", refunds: "refund-agent" };

	test("rules decide without a model, and configured rules are added to the built-in ones", () => {
		expect(detect("please summarise this").intent).toBe("summarize");
		expect(detect("where is my invoice").intent).toBe("unknown");
		expect(detect("where is my invoice", { billing: ["invoice", "\\bbill(ing)?\\b"] })).toEqual({ intent: "billing", score: 10 });
		expect(detect("summary of my bill", { summarize: ["bill"] }).score).toBe(20);   // a configured pattern joins the built-in intent
		const spy = jest.spyOn(console, "error").mockImplementation(() => {});
		expect(detect("x", { bad: ["(unclosed"] }).intent).toBe("unknown");              // a broken pattern is skipped
		spy.mockRestore();
	});

	test("the model chooses among intents that have an agent, with their descriptions", async () => {
		const classify = jest.fn(async () => ({ category: "refunds: customer wants money back" }));
		const found = await detect.classifyIntent("I want my money back", map, { refunds: "customer wants money back" }, classify, { ctx: 1 });

		expect(found).toEqual({ intent: "refunds", agent: "refund-agent" });
		const labels = classify.mock.calls[0][1];
		expect(labels).toEqual(["summarize", "billing", "refunds: customer wants money back", "none: the message fits none of the above"]);   // sql_report has no agent, so it is no choice
	});

	test("'none', an unknown answer, an empty map or a failing model all mean no agent", async () => {
		const answer = (category) => detect.classifyIntent("hello", map, {}, async () => ({ category }), {});
		expect(await answer("none: the message fits none of the above")).toBeNull();
		expect(await answer("something else")).toBeNull();
		expect(await detect.classifyIntent("hello", { a: "" }, {}, jest.fn(), {})).toBeNull();

		const spy = jest.spyOn(console, "error").mockImplementation(() => {});
		expect(await detect.classifyIntent("hello", map, {}, async () => { throw new Error("engine down"); }, {})).toBeNull();
		spy.mockRestore();
	});
});

describe("routing by execution_mode", () => {
	let AICORE, agent, runTurn;
	const ctx = { meta: { user: { guid: "g1", userId: "u1" } } };

	beforeEach(() => {
		jest.resetModules();
		agent = { agent_code: "a", persona_code: "p", execution_mode: "inline", timeout_ms: 1000 };
		runTurn = jest.fn(async () => ({ status: "success", message: "inline answer" }));
		jest.doMock("../../api/controllers/aicore/agents.js", () => ({ get: async () => agent }));
		jest.doMock("../../api/controllers/aicore/personas.js", () => ({ get: async () => ({ allowed_tools: ["lookup"] }) }));
		jest.doMock("../../api/controllers/aicore/agentLoop.js", () => ({ runTurn }));
		jest.doMock("../../api/controllers/knowledge.js", () => ({}));
		jest.doMock("../../api/controllers/aicore/tooling.js", () => ({
			list: jest.fn((c, allowed) => [{ name: "lookup" }].filter(t => !allowed || allowed.includes(t.name))),
			run: jest.fn()
		}));
		global.UNIQUEID = { generate: () => "sess1" };
		global.WORKERS = { loadWorker: jest.fn(), request: jest.fn(async () => ({ status: "success", message: "worker answer" })) };
		AICORE = require("../../api/controllers/aicore");
	});
	afterEach(() => { delete global.WORKERS; jest.dontMock("../../api/controllers/aicore/agents.js"); });

	test("inline (the default) runs in this process", async () => {
		expect((await AICORE.runAgent("a", "hi", "s", ctx)).message).toBe("inline answer");
		expect(WORKERS.request).not.toHaveBeenCalled();
	});

	test("local_worker runs in the worker, carrying only the tools the persona allows and the owner's identity", async () => {
		agent.execution_mode = "local_worker";
		const result = await AICORE.runAgent("a", "hi", "s", ctx);

		expect(result.message).toBe("worker answer");
		expect(runTurn).not.toHaveBeenCalled();
		const [name, payload, opts] = WORKERS.request.mock.calls[0];
		expect(name).toBe("aiagent");
		expect(payload).toMatchObject({ agentCode: "a", message: "hi", sessId: "s", user: { guid: "g1", userId: "u1" }, tools: [{ name: "lookup" }] });
		expect(opts.timeoutMs).toBe(4000 + 30000);
	});

	test("runAgentInline stays in this process whatever the mode (it is what the worker calls)", async () => {
		agent.execution_mode = "local_worker";
		expect((await AICORE.runAgentInline("a", "hi", "s", ctx)).message).toBe("inline answer");
		expect(WORKERS.request).not.toHaveBeenCalled();
	});

	test("a worker that cannot be started falls back to inline, an error from the worker's run does not", async () => {
		agent.execution_mode = "local_worker";
		const warn = jest.spyOn(console, "warn").mockImplementation(() => {});
		WORKERS.loadWorker.mockImplementationOnce(() => { throw new Error("Worker not found"); });
		expect((await AICORE.runAgent("a", "hi", "s", ctx)).message).toBe("inline answer");
		expect(warn).toHaveBeenCalledWith(expect.stringContaining("running 'a' inline"));
		warn.mockRestore();

		WORKERS.request.mockRejectedValueOnce(new Error("engine down"));
		await expect(AICORE.runAgent("a", "hi", "s", ctx)).rejects.toThrow("engine down");
	});
});
