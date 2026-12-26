// Stands in for api/workers/aiagent.worker.js: answers a job, optionally after asking the main process to run a tool.
const { parentPort } = require("worker_threads");
const calls = new Map();
parentPort.on("message", (job) => {
	if (job.type === "toolResult") { calls.get(job.callId)(job); return; }
	if (job.message === "crash") process.exit(3);
	if (job.message === "silent") return;
	if (job.message === "fail") { parentPort.postMessage({ jobId: job.jobId, type: "done", ok: false, error: "engine down" }); return; }
	if (job.message === "tool") {
		const callId = job.jobId + "-1";
		calls.set(callId, (r) => parentPort.postMessage({ jobId: job.jobId, type: "done", ok: true, result: { tool: r.ok ? r.result : "ERR " + r.error } }));
		parentPort.postMessage({ jobId: job.jobId, type: "tool", callId, name: "lookup", args: { q: 1 } });
		return;
	}
	parentPort.postMessage({ jobId: job.jobId, type: "done", ok: true, result: { echoed: job.message, user: job.user } });
});
