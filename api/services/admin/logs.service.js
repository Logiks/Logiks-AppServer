// The log files of this gateway (the logs/ folder), for the log viewer. Platform admins only.
// Logs of a worker are read with admin.dev.logs.
//
//   files    the files of logs/ with size and time
//   read     the last lines of a file (or the lines from an offset), with an optional search
//   errors   the latest error lines of all log files, newest first (for a "recent errors" panel)
//
// Only files inside logs/ can be read, and a file is read from its end, so a big file is not loaded whole.

"use strict";

const fs = require("fs");
const path = require("path");
const SAFEPATH = require("../../helpers/admin/safepath");

const LOG_DIR = path.resolve(process.cwd(), "logs");
const MAX_LINES = 1000;
const MAX_READ = 2 * 1024 * 1024;                         // bytes read from the end of a file

function listFiles(dir = LOG_DIR, base = "") {
	if (!fs.existsSync(dir)) return [];

	return fs.readdirSync(dir, { withFileTypes: true }).flatMap(e => {
		if (e.name.startsWith(".")) return [];
		const rel = base ? `${base}/${e.name}` : e.name;
		if (e.isDirectory()) return listFiles(path.join(dir, e.name), rel);

		const stat = fs.statSync(path.join(dir, e.name));
		return [{ name: rel, size: stat.size, modified: stat.mtime.toISOString(), compressed: e.name.endsWith(".gz") }];
	});
}

// The last bytes of a file as lines. The first line is dropped when the read started in the middle of it.
function tail(file, maxBytes = MAX_READ) {
	const fd = fs.openSync(file, "r");
	try {
		const size = fs.fstatSync(fd).size;
		const start = Math.max(0, size - maxBytes);
		const buffer = Buffer.alloc(size - start);
		fs.readSync(fd, buffer, 0, buffer.length, start);

		const lines = buffer.toString("utf8").split("\n");
		if (start > 0) lines.shift();
		if (lines.length && lines[lines.length - 1] === "") lines.pop();
		return { lines, size };
	} finally {
		fs.closeSync(fd);
	}
}

function resolveLog(name) {
	const full = SAFEPATH.resolve(LOG_DIR, name);
	if (!full || !fs.existsSync(full) || !fs.statSync(full).isFile()) throw new LogiksError("Log file not found", 404, "LOG_NOT_FOUND", { name });
	if (full.endsWith(".gz")) throw new LogiksError("Compressed log files cannot be read here", 400, "LOG_COMPRESSED", { name });
	return full;
}

module.exports = {
	name: "admin.logs",

	actions: {
		files: {
			rest: {
				method: "GET",
				path: "/files"
			},
			async handler(ctx) {
				await ctx.call("admin.verifyAdmin", { level: "platform" });

				return { node: this.broker.nodeID, files: listFiles().sort((a, b) => b.modified.localeCompare(a.modified)) };
			}
		},

		read: {
			rest: {
				method: "GET",
				path: "/read"
			},
			params: {
				name: "string",
				lines: { type: "number", optional: true, convert: true, integer: true, min: 1, max: MAX_LINES },
				search: { type: "string", optional: true }
			},
			async handler(ctx) {
				await ctx.call("admin.verifyAdmin", { level: "platform" });

				const { lines, size } = tail(resolveLog(ctx.params.name));
				const search = (ctx.params.search || "").toLowerCase();
				const found = (search ? lines.filter(l => l.toLowerCase().includes(search)) : lines).slice(-(ctx.params.lines || 200));

				return { name: ctx.params.name, size, lines: found };
			}
		},

		errors: {
			rest: {
				method: "GET",
				path: "/errors"
			},
			params: { limit: { type: "number", optional: true, convert: true, integer: true, min: 1, max: 200 } },
			async handler(ctx) {
				await ctx.call("admin.verifyAdmin", { level: "platform" });

				const limit = ctx.params.limit || 20;
				const files = listFiles().filter(f => !f.compressed).sort((a, b) => b.modified.localeCompare(a.modified)).slice(0, 5);
				const found = [];

				for (const f of files) {
					const { lines } = tail(path.join(LOG_DIR, f.name), 256 * 1024);
					for (const line of lines) {
						if (/\b(error|fatal)\b/i.test(line)) found.push({ file: f.name, modified: f.modified, line: line.substring(0, 500) });
					}
				}

				// Lines usually start with a time, so sorting by it puts the newest first
				found.sort((a, b) => b.line.localeCompare(a.line));
				return { node: this.broker.nodeID, errors: found.slice(0, limit) };
			}
		}
	}
};
