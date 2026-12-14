// Updates of the code of the cluster nodes: the AppServer (gateways) and the Workers, each from its own git
// repository. Platform admins only.
//
//   list       every node: version, commit, branch, remote, uncommitted changes, state of its last update
//   check      fetches from the remote and says how many commits a node is behind (one node, or all)
//   apply      fast-forwards one node, runs npm install if package.json changed, then restarts it
//   rollback   puts a node back to the commit before its last update (or one you name), and restarts it
//
// If the update fails before the restart (git, npm install), the node's code is put back at once. A new
// version which does not start cannot undo itself: its state stays "restarting" in temp/update-state.json.
// Rollback works on a node which is online. For one which is down, run on that machine
// git reset --hard <from>, where <from> is in that file, and start it again.
// A node needs ENABLE_APP_UPDATE=true and has to run under PM2, Docker or Kubernetes, which start it again.
// A gateway restarts itself after it has answered.

"use strict";

const fs = require("fs");
const path = require("path");
const { execFile } = require("child_process");

const GITOPS = require("../../lib/admin/gitops");

const ROOT = process.cwd();
const STATE_FILE = path.join(ROOT, "temp", "update-state.json");
const CONFIRM_AFTER_MS = 30000;
const PACKAGE_FILES = ["package.json", "package-lock.json"];
let timer = null;

const readState = () => { try { return JSON.parse(fs.readFileSync(STATE_FILE, "utf8")); } catch (e) { return null; } };
const writeState = state => { fs.mkdirSync(path.dirname(STATE_FILE), { recursive: true }); fs.writeFileSync(STATE_FILE, JSON.stringify(state, null, 2)); };
const hasSupervisor = () => process.env.pm_id !== undefined || process.env.KUBERNETES_SERVICE_HOST !== undefined || fs.existsSync("/.dockerenv");

function assertEnabled() {
	if (process.env.ENABLE_APP_UPDATE !== "true") throw new LogiksError("Updating the application is disabled on this gateway (ENABLE_APP_UPDATE)", 403, "APP_UPDATE_DISABLED");
}

function npmInstall() {
	return new Promise((resolve, reject) => {
		execFile("npm", ["install", "--omit=dev", "--no-audit", "--no-fund"], { cwd: ROOT, timeout: 600000, maxBuffer: 16 * 1024 * 1024 }, (err, stdout, stderr) => {
			if (err) return reject(new LogiksError("npm install failed: " + String(stderr || err.message).trim().substring(0, 300), 500, "NPM_INSTALL_FAILED"));
			resolve();
		});
	});
}

// git errors are reported like the other errors of the server
async function git(fn) {
	try {
		return await fn();
	} catch (err) {
		if (err.name === "GitError") throw new LogiksError(err.message, err.code, err.type, err.data);
		throw err;
	}
}

const nodeType = id => id.startsWith("gateway-") ? "gateway" : (id.startsWith("worker-") ? "worker" : "other");

// The node asked for, and the action to run on it: a gateway runs its own local action, a worker its worker.update
async function route(ctx, nodeId, gatewayAction, workerAction, params = {}) {
	const node = (await ctx.call("$node.list")).find(n => n.id === nodeId && n.available);
	if (!node) throw new LogiksError("Node not found or offline", 404, "NODE_NOT_FOUND", { nodeId });

	const type = nodeType(nodeId);
	if (type === "gateway") return await ctx.call(gatewayAction, params, { nodeID: nodeId, timeout: 15 * 60 * 1000 });
	if (type === "worker") return await ctx.call(workerAction, params, { nodeID: nodeId, timeout: 15 * 60 * 1000 });
	throw new LogiksError("Only gateways and workers can be updated", 400, "NODE_NOT_UPDATABLE", { nodeId });
}

module.exports = {
	name: "admin.update",

	actions: {
		// Run on each gateway for itself. Not exposed over HTTP.
		localInfo: {
			handler() {
				return git(async () => ({
					nodeID: this.broker.nodeID,
					version: CONFIG.VERSION,
					updatesEnabled: process.env.ENABLE_APP_UPDATE === "true",
					supervised: hasSupervisor(),
					repository: GITOPS.isRepo(ROOT) ? await GITOPS.info(ROOT) : null,
					state: readState()
				}));
			}
		},

		localCheck: {
			handler() {
				return git(async () => ({ nodeID: this.broker.nodeID, ...(await GITOPS.check(ROOT)) }));
			}
		},

		localApply: {
			params: { restart: { type: "boolean", optional: true, default: true }, by: { type: "string", optional: true } },
			handler(ctx) {
				return git(async () => {
					assertEnabled();
					if (ctx.params.restart && !hasSupervisor()) throw new LogiksError("Restart needs the gateway to run under PM2, Docker or Kubernetes", 409, "RESTART_NOT_AVAILABLE");

					const result = await GITOPS.update(ROOT, async change => {
						if (change.files.some(f => PACKAGE_FILES.includes(f))) await npmInstall();
					});

					if (result.updated) {
						writeState({ status: ctx.params.restart ? "restarting" : "updated", from: result.from, to: result.to, at: new Date().toISOString(), by: ctx.params.by || "unknown" });
						if (ctx.params.restart) setTimeout(() => process.kill(process.pid, "SIGTERM"), 500);
					}
					return { status: "success", ...result, restarting: !!(result.updated && ctx.params.restart) };
				});
			}
		},

		localRollback: {
			params: { commit: { type: "string", optional: true }, restart: { type: "boolean", optional: true, default: true }, by: { type: "string", optional: true } },
			handler(ctx) {
				return git(async () => {
					assertEnabled();
					const commit = ctx.params.commit || readState()?.from;
					if (!commit) throw new LogiksError("There is no earlier commit known. Send commit.", 404, "NO_PREVIOUS_COMMIT");
					if (ctx.params.restart && !hasSupervisor()) throw new LogiksError("Restart needs the gateway to run under PM2, Docker or Kubernetes", 409, "RESTART_NOT_AVAILABLE");

					const before = await GITOPS.info(ROOT);
					const after = await GITOPS.rollback(ROOT, commit);
					const files = (await GITOPS.run(ROOT, ["diff", "--name-only", before.commit, after.commit])).split("\n");
					if (files.some(f => PACKAGE_FILES.includes(f))) await npmInstall();

					writeState({ status: "rolled-back", from: before.commit, to: after.commit, at: new Date().toISOString(), by: ctx.params.by || "unknown" });
					if (ctx.params.restart) setTimeout(() => process.kill(process.pid, "SIGTERM"), 500);

					return { status: "success", from: before.commit, to: after.commit, restarting: !!ctx.params.restart };
				});
			}
		},

		list: {
			rest: {
				method: "GET",
				path: "/"
			},
			async handler(ctx) {
				await ctx.call("admin.verifyAdmin", { level: "platform" });

				const nodes = (await ctx.call("$node.list")).filter(n => n.available && ["gateway", "worker"].includes(nodeType(n.id)));
				const answers = await Promise.all(nodes.map(async n => {
					try {
						const info = await route(ctx, n.id, "admin.update.localInfo", "worker.update.info");
						return { nodeId: n.id, type: nodeType(n.id), hostname: n.hostname, ...info };
					} catch (err) {
						return { nodeId: n.id, type: nodeType(n.id), hostname: n.hostname, error: err.message };
					}
				}));

				return { nodes: answers.sort((a, b) => a.nodeId.localeCompare(b.nodeId)) };
			}
		},

		check: {
			rest: {
				method: "POST",
				path: "/check"
			},
			params: { nodeId: { type: "string", optional: true } },
			async handler(ctx) {
				await ctx.call("admin.verifyAdmin", { level: "platform" });

				const nodes = ctx.params.nodeId
					? [ctx.params.nodeId]
					: (await ctx.call("$node.list")).filter(n => n.available && ["gateway", "worker"].includes(nodeType(n.id))).map(n => n.id);

				const results = await Promise.all(nodes.map(async nodeId => {
					try {
						return { nodeId, ...(await route(ctx, nodeId, "admin.update.localCheck", "worker.update.check")) };
					} catch (err) {
						return { nodeId, error: err.message, type: err.type };
					}
				}));

				return { updatesAvailable: results.filter(r => r.behind > 0).length, nodes: results };
			}
		},

		apply: {
			rest: {
				method: "POST",
				path: "/apply"
			},
			params: { nodeId: "string", restart: { type: "boolean", optional: true } },
			async handler(ctx) {
				await ctx.call("admin.verifyAdmin", { level: "platform" });

				const by = ctx.meta.user?.userId || ctx.meta.user?.username || "unknown";
				const result = await route(ctx, ctx.params.nodeId, "admin.update.localApply", "worker.update.apply", { restart: ctx.params.restart !== false, by });
				_WORKERS.audit(ctx, "ADMIN_NODE_UPDATED", "nodes", ctx.params.nodeId, { from: result.from, to: result.to });

				return result;
			}
		},

		rollback: {
			rest: {
				method: "POST",
				path: "/rollback"
			},
			params: { nodeId: "string", commit: { type: "string", optional: true }, restart: { type: "boolean", optional: true } },
			async handler(ctx) {
				await ctx.call("admin.verifyAdmin", { level: "platform" });

				const by = ctx.meta.user?.userId || ctx.meta.user?.username || "unknown";
				const result = await route(ctx, ctx.params.nodeId, "admin.update.localRollback", "worker.update.rollback", { commit: ctx.params.commit, restart: ctx.params.restart !== false, by });
				_WORKERS.audit(ctx, "ADMIN_NODE_ROLLED_BACK", "nodes", ctx.params.nodeId, { from: result.from, to: result.to });

				return result;
			}
		}
	},

	started() {
		const state = readState();
		if (state?.status !== "restarting") return;

		// The new code is running. After it has run for a while without stopping, it counts as good.
		timer = setTimeout(() => writeState({ ...state, status: "confirmed", confirmedAt: new Date().toISOString() }), CONFIRM_AFTER_MS);
		timer.unref();
	},

	stopped() {
		if (timer) clearTimeout(timer);
	}
};
