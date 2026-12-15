"use strict";

// log_system / log_boot called inside a worker (thread or forked process) reach the main console through LOGGER.printFromWorker,
// and are not mistaken for job results.

const path = require("path");
const { Worker } = require("worker_threads");
const { fork } = require("child_process");
const WL = require("../../api/helpers/workerLog");

const FIXTURE = path.join(__dirname, "fixtures/log-worker.js");

let printed;
beforeEach(() => {
	printed = [];
	global.LOGGER = { printFromWorker: (source, kind, text, where) => printed.push({ source, kind, text, where }) };
});

// Runs one job through a worker the way api/helpers/workers.js does; resolves with the job result
function runJob(worker, name) {
	return new Promise((resolve, reject) => {
		worker.on("message", (msg) => {
			if (WL.handle(name, msg)) return;
			resolve(msg);
		});
		worker.on("error", reject);
		(worker.send ? worker.send.bind(worker) : worker.postMessage.bind(worker))({ id: "job-1" });
	});
}

describe("worker log relay", () => {
	test("a worker thread's log_system reaches the main console, tagged with the worker and the caller", async () => {
		const w = new Worker(FIXTURE);
		const result = await runJob(w, "testworker");
		await w.terminate();

		expect(result).toEqual({ ok: true, result: "job-1" });           // log lines did not count as the job result
		const sys = printed.find(p => p.kind === "system");
		expect(sys.source).toBe("testworker");
		expect(sys.text).toContain("job received");
		expect(sys.text).toContain("nested");                             // objects are printed, not "[object Object]"
		expect(sys.where).toMatch(/fixtures\/log-worker\.js:\d+/);
		expect(printed.find(p => p.kind === "boot").text).toBe("worker booted");
	});

	test("the same works for a forked process", async () => {
		const child = fork(FIXTURE, [], { silent: true });
		const result = await runJob(child, "testworker");
		child.kill();

		expect(result).toEqual({ ok: true, result: "job-1" });
		expect(printed.map(p => p.kind).sort()).toEqual(["boot", "system"]);
	});

	test("printf-style first arguments are applied, as with console.log", () => {
		expect(WL.format(["\x1b[36m%s\x1b[0m", "Database Engine Initialized"])).toContain("Database Engine Initialized");
		expect(WL.format(["\x1b[36m%s\x1b[0m", "x"])).not.toContain("%s");
		expect(WL.format(["rows", 3, { a: 1 }])).toBe("rows 3 { a: 1 }");
	});

	test("handle ignores anything that is not a log line", () => {
		expect(WL.handle("w", { ok: true })).toBe(false);
		expect(WL.handle("w", null)).toBe(false);
		expect(printed).toHaveLength(0);
	});
});

describe("LOGGER.printFromWorker (main console side)", () => {
	let logged;
	const realLog = console.log;
	beforeEach(() => { logged = []; });

	test("prints a tagged line, drops control characters, honours SERVER_BOOT_LOG=false", () => {
		jest.isolateModules(() => {
			const spy = jest.spyOn(console, "log").mockImplementation((...a) => logged.push(a.join(" ")));
			const L = require("../../api/logger");
			L.printFromWorker("aiagent", "system", "\x1b[36mhello\x1b[0m \x1b[2J world\x07", "api/x.js:5");
			process.env.SERVER_BOOT_LOG = "false";
			L.printFromWorker("aiagent", "boot", "muted", "");
			delete process.env.SERVER_BOOT_LOG;
			spy.mockRestore();
		});
		expect(logged).toHaveLength(1);
		expect(logged[0]).toContain("[SYSTEM aiagent api/x.js:5]");
		expect(logged[0]).toContain("hello [2J world");   // colour codes removed, other escapes lose their ESC
		expect(logged[0]).not.toMatch(/\x1b\[2J/);
		expect(logged[0]).not.toContain("\x07");
	});
});
