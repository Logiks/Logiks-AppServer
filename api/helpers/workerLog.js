"use strict";

// Logs from workers (worker_threads, forked processes) into the main console.
//
// In a worker, install() replaces log_system / log_boot / log_throttled with versions that send the line to the main process,
// which prints it through LOGGER.printFromWorker(), tagged with the worker name and the file:line of the caller:
//     [SYSTEM aiagent api/controllers/aicore.js:88] text...
// Nothing else changes for the worker code: it just calls log_system(...) as anywhere else.
//
// Main process side: api/helpers/workers.js passes every worker message to handle(), which keeps log lines out of the job accounting.

const path = require("path");
const util = require("util");

const ROOT = path.resolve(__dirname, "../..") + path.sep;
const THROTTLE_MS = 10000;

//Same as console.log: %s and friends in the first argument are applied, objects are printed in full rather than as [object Object]
function format(args) {
	return util.format(...args);
}

// file:line of whoever called log_system (frames: Error, callerWhere, push, the log_* function, the caller)
function callerWhere() {
	const frame = (new Error().stack || "").split("\n")[4] || "";
	const found = (frame.match(/\(?([^()\s]+:\d+):\d+\)?\s*$/) || [])[1] || "";
	return found.replace(ROOT, "");
}

module.exports = {
	// Worker side. `send` posts one message to the parent (parentPort.postMessage or process.send).
	install: function (send, source) {
		const push = (kind, args) => {
			try {
				send({ __log: true, source, kind, text: format(args), where: callerWhere() });
			} catch (err) {
				console.error(`[${source}] could not send a log line to the main process:`, err.message);
			}
		};

		global.log_system = (...args) => push("system", args);
		global.log_boot = (...args) => push("boot", args);

		const last = {};
		global.log_throttled = (kind, ...args) => {
			const now = Date.now();
			if (last[kind] && now - last[kind] < THROTTLE_MS) return;
			last[kind] = now;
			console.error(...args);
		};
	},

	// Main process side. Returns true when `msg` was a log line (and has been printed), so the caller can skip its own handling.
	handle: function (source, msg) {
		if (!msg || msg.__log !== true) return false;
		if (typeof LOGGER !== "undefined" && LOGGER.printFromWorker) {
			LOGGER.printFromWorker(source, msg.kind, msg.text, msg.where);
		}
		return true;
	},

	format
};
