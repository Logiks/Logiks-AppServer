"use strict";

const WORKERCONFIG = require("../lib/workerconfigstore");

const ROUTE_MAP = {};
const MAX_ROUTE_KEYS = 500;

// Bytes in and out (from the Content-Length headers, so chunked answers are not counted) and the last requests
const TRAFFIC = { requests: 0, bytesIn: 0, bytesOut: 0, since: Date.now() };
const RECENT = [];
const MAX_RECENT = 200;

// Query string removed, and ids (numbers, UUIDs, long hex or random-looking segments) replaced by ":id",
// so /api/files/preview/123 and /api/files/preview/456 count as one route
function normalizeRoutePath(path) {
	return String(path || "")
		.split("?")[0]
		.split("/")
		.map(seg => (/^\d+$/.test(seg) || /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(seg) || /^[0-9a-f]{16,}$/i.test(seg) || seg.length >= 24) ? ":id" : seg)
		.join("/")
		.substring(0, 200);
}

// Registered workers. They are kept in Redis, so every gateway sees the same workers and a heartbeat
// which reaches another gateway still counts. A worker which stops sending heartbeats drops out after
// WORKER_TTL seconds. Without Redis (a single gateway in development) the local map is used.
const LOCAL_WORKERS = new Map();
const WORKER_TTL = 180;
const redisReady = () => _CACHE.cacheStatus() === "ready";
const workerKey = nodeID => `cluster:worker:${nodeID}`;

async function saveWorker(worker) {
	LOCAL_WORKERS.set(worker.nodeID, worker);
	await _CACHE.storeDataEx(workerKey(worker.nodeID), worker, WORKER_TTL);
}

async function getWorker(nodeID) {
	if (!redisReady()) return LOCAL_WORKERS.get(nodeID) || null;

	const stored = await _CACHE.fetchDataSync(workerKey(nodeID), null);
	return (stored && typeof stored === "object") ? stored : null;
}

async function removeWorker(nodeID) {
	LOCAL_WORKERS.delete(nodeID);
	if (redisReady()) await _CACHE.deleteKey(workerKey(nodeID));
}

// All workers as a Map of nodeID -> worker. With Redis only what Redis holds counts, so a worker whose
// heartbeats stopped drops out; the local list is for a single gateway without Redis.
async function allWorkers() {
	if (!redisReady()) return new Map(LOCAL_WORKERS);

	const workers = new Map();
	for (const key of await _CACHE.listCacheKeys("cluster:worker:*")) {
		const worker = await _CACHE.fetchDataSync(key, null);
		if (worker && typeof worker === "object" && worker.nodeID) workers.set(worker.nodeID, worker);
	}
	return workers;
}

// Cluster actions may only be used by a node that registered with the cluster token, or by a platform admin
async function isRegisteredWorkerCall(ctx, nodeID) {
	return ctx.nodeID === nodeID && !!(await getWorker(nodeID));
}
function isPlatformAdminCall(ctx) {
	return !!ctx.meta.user && _isPlatformAdmin(ctx.meta.user);
}

// What a worker reports about its settings in a heartbeat, cut down to what is shown
function pickConfigState(c) {
	return {
		rev: String(c.rev || "").substring(0, 20),
		appliedAt: Number(c.appliedAt) || 0,
		restartRequired: Array.isArray(c.restartRequired) ? c.restartRequired.map(k => String(k).substring(0, 60)).slice(0, 50) : [],
		rejected: c.rejected && typeof c.rejected === "object" ? Object.fromEntries(Object.entries(c.rejected).slice(0, 50).map(([k, v]) => [String(k).substring(0, 60), String(v).substring(0, 200)])) : {}
	};
}

function sameToken(a, b) {
	const x = Buffer.from(String(a || "")), y = Buffer.from(String(b || ""));
	return x.length > 0 && x.length === y.length && require("crypto").timingSafeEqual(x, y);
}

module.exports = {
	name: "system",

    created() {
		this.activeColor = process.env.ACTIVE_WORKER_COLOR || "blue"; // blue/green switch
	},

	actions: {
		/**
		 * Called automatically by worker on startup.
		 * Used for:
		 * - Data migration
		 * - Cache pre-warm
		 * - DB seed
		 * - System registration
		 */
		// Request statistics of this gateway since it started, by route shape. Called by admin.routes.
		// Not exposed over HTTP.
		routeStats: {
			handler() {
				return { nodeId: this.broker.nodeID, routes: this.routeStatsSummary(), traffic: { ...TRAFFIC }, recent: RECENT.slice(-MAX_RECENT) };
			}
		},

		registerWorker: {
			params: {
				nodeID: "string",
				token: "string",
				role: "string",
				host: "string",
				pid: "number",
				pwd: "string",
				color: "string",
				services: { type: "array", items: "string" },
				menus: "object",
				plugins: "array",
				policies: "object",
				// tools.json manifests of the worker's plugins, see api/controllers/mcp/registry.js
				tools: { type: "array", optional: true, max: 500 },
				nodeKey: { type: "string", optional: true, max: 100 },
			},
			async handler(ctx) {
				const w = ctx.params;

				if(!sameToken(w.token, process.env.CLUSTER_TOKEN)) {
					console.warn("CLUSTER_TOKEN_ERROR", "Worker registeration failed due to cluster token mismatch", { nodeID: w.nodeID, host: w.host });
					// The token itself is not logged, and the worker is not added to the registry
					LOGGER.get("server").warn("Worker registeration failed due to cluster token mismatch", { nodeID: w.nodeID, host: w.host });

					return {
						success: false,
						message: "Cluster Token Mismatch"
					};
				}

                await saveWorker({
					...w,
					status: "active",
					lastSeen: Date.now()
				});

				LOGGER.get("server").info("📌 Worker registered", w);
				
				// Example tasks you may perform here:
				// ----------------------------------------
				// 1. Run DB migrations
				// await this.broker.call("db.migrate");

				// 2. Seed data (only once if needed)
				// await this.broker.call("db.seedIfRequired");

				// 3. Warm caches
				// await this.broker.call("cache.warmup");

				// 4. Store worker registry in DB/Redis
				// await this.broker.call("cluster.storeWorker", data);

                // inside system.registerWorker
                // const lock = await this.broker.cacher?.get("db_migration_lock");

                // if (!lock) {
                //     await this.broker.cacher?.set("db_migration_lock", true, 60);
                //     await this.broker.call("db.migrate");
                //     await this.broker.cacher?.del("db_migration_lock");
                // }

				// Every gateway re-reads the plugin tools: this worker's may be new or changed
				this.broker.broadcast("mcp.refreshTools");

				return {
					success: true,
					message: "Worker registered successfully"
				};
			}
		},
        /**
		 * Worker heartbeat
		 */
		workerHeartbeat: {
			params: {
				nodeID: "string",
				color: "string",
				ts: "number"
			},
			handler: async (ctx) => {
				const w = ctx.params;
				const existing = await getWorker(w.nodeID);
				if (existing && await isRegisteredWorkerCall(ctx, w.nodeID)) {
					// config is what the worker says it runs with, shown in admin.workerconfig
					await saveWorker({ ...existing, lastSeen: w.ts, ...(w.config && typeof w.config === "object" ? { config: pickConfigState(w.config) } : {}) });

					// The worker pulls its settings (system.workerConfig) when this is not what it runs with
					return { ok: true, configRev: (await WORKERCONFIG.effectiveFor(existing.nodeKey || "default")).rev };
				}
				return { ok: true };
			}
		},

		/**
		 * The settings the AppServer sets for this worker (lgks_workers): the global ones, then those of its node over them.
		 * Called by a registered worker at startup and when its heartbeat says they changed.
		 */
		workerConfig: {
			params: {
				nodeID: "string"
			},
			async handler(ctx) {
				const { nodeID } = ctx.params;
				if (!(await isRegisteredWorkerCall(ctx, nodeID))) throw new LogiksError("Not allowed to read the settings of this node", 403, "FORBIDDEN");

				const worker = await getWorker(nodeID);
				const found = await WORKERCONFIG.effectiveFor(worker.nodeKey || "default");
				return { nodeKey: worker.nodeKey || "default", rev: found.rev, values: found.values };
			}
		},

		/**
		 * Drain a worker before shutdown (rolling restart)
		 */
		drainWorker: {
			params: {
				nodeID: "string"
			},
			handler: async (ctx) => {
				const { nodeID } = ctx.params;

				if(!(await isRegisteredWorkerCall(ctx, nodeID)) && !isPlatformAdminCall(ctx)) {
					throw new LogiksError("Not allowed to drain this node", 403, "FORBIDDEN");
				}

				const worker = await getWorker(nodeID);
				if (worker) {
					worker.status = "draining";
					LOGGER.get("server").warn("🚫 Worker draining", worker);

					await saveWorker(worker);

					setTimeout(() => removeWorker(nodeID).then(() => this.broker.broadcast("mcp.refreshTools")).catch(() => {}), 5000).unref();
				}

				return { ok: true };
			}
		},

		/**
		 * Blue/Green switch — route traffic only to this color
		 */
		switchActiveColor: {
			rest: {
				method: "POST",
				path: "/system/switch-color"
			},
			params: {
				color: { type: "string", enum: ["blue", "green"] }
			},
			async handler(ctx) {
				const fromWorker = !!(await getWorker(ctx.nodeID));
				if(!fromWorker && !isPlatformAdminCall(ctx)) {
					throw new LogiksError("Platform admin access only", 403, "FORBIDDEN_PLATFORM_ADMIN_ONLY");
				}

				this.activeColor = ctx.params.color;
				LOGGER.get("server").warn("🔁 Active worker color switched to", this.activeColor);
				return { activeColor: this.activeColor };
			}
		},

		helpers: {
			params: {
				cmd: "string",
				params: "array"
			},
			handler: async (ctx) => {
				switch(ctx.params.cmd) {
					case "list_helpers":
						return {
							"status": "success",
							"data": ctx.meta.user ? (CONFIG.request_whitelist?.helpers || []) : _ENV.HELPERS
						};
						break;
					default:
						const cmd = ctx.params.cmd.split(".");
						const params = ctx.params.params;
						// A call that came from a user request may only use what CONFIG.request_whitelist.helpers lists;
						// calls from other cluster nodes carry no user and are not restricted here
						if(ctx.meta.user && !_matchWhitelist(CONFIG.request_whitelist?.helpers, ctx.params.cmd)) {
							throw new LogiksError("This helper method is not available through requests", 403, "HELPER_NOT_WHITELISTED");
						}
						if(_ENV.HELPERS.indexOf(cmd[0].toUpperCase())<0) {
							return {
								"status": "error",
								"message": "Helper Not Found",
								"errors": ["Helper not found"]
							};
						}
						if(!Object.prototype.hasOwnProperty.call(global[cmd[0].toUpperCase()], cmd[1]) || typeof global[cmd[0].toUpperCase()][cmd[1]] !== "function" || cmd[1] === "initialize") {
							return {
								"status": "error",
								"message": "Helper Does not Contain the required method",
								"errors": ["Mtehod not found"]
							};
						}
						// const data = await global[cmd[0].toUpperCase()][cmd[1]](...params, ctx);
						const callCtx = await resolveCallerIdentity(ctx, global[cmd[0].toUpperCase()], cmd[1], params);
						const data = await callWithCtx(global[cmd[0].toUpperCase()], cmd[1], params, callCtx);

						// console.log(cmd, params);
						return {
							"status": "success",
							"data": data
						};
				}
			}
		},
		controllers: {
			params: {
				cmd: "string",
				params: "array"
			},
			handler: async (ctx) => {
				switch(ctx.params.cmd) {
					case "list_controllers":
						return {
							"status": "success",
							"data": ctx.meta.user ? (CONFIG.request_whitelist?.controllers || []) : _ENV.CONTROLLERS_PUBLIC
						};
						break;
					default:
						const cmd = ctx.params.cmd.split(".");
						const params = ctx.params.params;
						if(ctx.meta.user && !_matchWhitelist(CONFIG.request_whitelist?.controllers, ctx.params.cmd)) {
							throw new LogiksError("This controller method is not available through requests", 403, "CONTROLLER_NOT_WHITELISTED");
						}
						if(_ENV.CONTROLLERS_PUBLIC.indexOf(cmd[0].toUpperCase())<0) {
							return {
								"status": "error",
								"message": "Contoller Not Found",
								"errors": ["Contoller not found"]
							};
						}
						if(!Object.prototype.hasOwnProperty.call(global[cmd[0].toUpperCase()], cmd[1]) || typeof global[cmd[0].toUpperCase()][cmd[1]] !== "function" || cmd[1] === "initialize") {
							return {
								"status": "error",
								"message": "Contoller Does not Contain the required method",
								"errors": ["Mtehod not found"]
							};
						}
						// const data = await global[cmd[0].toUpperCase()][cmd[1]](...params, ctx);
						const callCtx = await resolveCallerIdentity(ctx, global[cmd[0].toUpperCase()], cmd[1], params);
						const data = await callWithCtx(global[cmd[0].toUpperCase()], cmd[1], params, callCtx);

						// console.log(cmd, params);
						return {
							"status": "success",
							"data": data
						};
				}
			}
		},
		plugins: {
			params: {
				// nodeID: "string"
			},
			handler: async (ctx) => {
				const { nodeID, more } = ctx.params;
				const SERVICE_WORKERS = await allWorkers();
				
				var RESULTS = {};

				if(more) {
					RESULTS = {};
					if(nodeID) {
						SERVICE_WORKERS.forEach((node, key) => {
							if(nodeID == key) {
								RESULTS[key] = {"PLUGINS": [], "SERVICES": [], "MENUS": [], "TOOLS": []};

								RESULTS[key].TOOLS = node.tools || [];
								RESULTS[key].PLUGINS = node.plugins;
								RESULTS[key].SERVICES = node.services.filter(a=>a!="$node");
								RESULTS[key].MENUS = Object.keys(node.menus);
							}
						});
					} else {
						SERVICE_WORKERS.forEach((node, key) => {
							RESULTS[key] = {"PLUGINS": [], "SERVICES": [], "MENUS": [], "TOOLS": []};
							RESULTS[key].TOOLS = node.tools || [];
							RESULTS[key].PLUGINS = node.plugins;
							RESULTS[key].SERVICES = node.services.filter(a=>a!="$node");
							RESULTS[key].MENUS = Object.keys(node.menus);
						});
					}
				} else {
					RESULTS = {"PLUGINS": [], "SERVICES": [], "MENUS": [], "TOOLS": []};
					if(nodeID) {
						SERVICE_WORKERS.forEach((node, key) => {
							if(nodeID == key) {
								RESULTS.TOOLS = [...RESULTS.TOOLS, ...(node.tools || [])];
								RESULTS.PLUGINS = [...RESULTS.PLUGINS, ...node.plugins];
								RESULTS.SERVICES = [...RESULTS.SERVICES, ...node.services.filter(a=>a!="$node")];
								RESULTS.MENUS = [...RESULTS.MENUS, ...Object.keys(node.menus)];
							}
						});
					} else {
						SERVICE_WORKERS.forEach((node, key) => {
							RESULTS.TOOLS = [...RESULTS.TOOLS, ...(node.tools || [])];
							RESULTS.PLUGINS = [...RESULTS.PLUGINS, ...node.plugins];
							RESULTS.SERVICES = [...RESULTS.SERVICES, ...node.services.filter(a=>a!="$node")];
							RESULTS.MENUS = [...RESULTS.MENUS, ...Object.keys(node.menus)];
						});
					}
				}

				return RESULTS;
			}
		},

		policyCatalog: async function() {
			var RESULTS = {};
			(await allWorkers()).forEach((node, key) => {
				RESULTS = {...RESULTS, ...node.policies}
			});

			return RESULTS;
		},

		//Private Function
		selfRestart() {
			this.logger.warn(`SELF RESTART triggered on ${this.broker.nodeID}`);

			// Same path as a normal stop (see shutdown in server.js): finish running requests, stop the broker, exit.
			// PM2, Docker or Kubernetes then starts the process again.
			setTimeout(() => process.kill(process.pid, "SIGTERM"), 500);

			return {
				node: this.broker.nodeID,
				status: "restarting"
			};
		},

		routeStatsSummary() {
			const result = {};

			for (const [route, s] of Object.entries(ROUTE_MAP)) {
				result[route] = {
					count: s.count,
					avgMs: Number((s.total / s.count).toFixed(2)),
					maxMs: s.max,
					errors: s.errors || 0,
					clientErrors: s.clientErrors || 0
				};
			}

			return result;
		}
	},

	events: {
		// A worker registered or left: plugin tools are read again (see api/controllers/mcp/registry.js)
		"mcp.refreshTools"() {
			if (typeof SERVER === "undefined") return;
			require("../controllers/mcp/registry.js").loadPluginTools().catch(() => {});
		},

		"system.request_completed"(ctx) {
			const data = ctx.params;
			let key = `${data.method} ${normalizeRoutePath(data.path)}`;
			// console.log("API REQUEST STATS", key, data);

			// The map is keyed by route shape, and is capped, so a client cannot grow it by inventing URLs
			if (!ROUTE_MAP[key] && Object.keys(ROUTE_MAP).length >= MAX_ROUTE_KEYS) {
				key = `${data.method} (other)`;
			}

			if (!ROUTE_MAP[key]) {
				ROUTE_MAP[key] = {
					count: 0,
					total: 0,
					max: 0,
					errors: 0,         // answered with 5xx
					clientErrors: 0    // answered with 4xx
				};
			}

			const stats = ROUTE_MAP[key];
			stats.count++;
			stats.total += data.duration;
			stats.max = Math.max(stats.max, data.duration);
			if (data.status >= 500) stats.errors++;
			else if (data.status >= 400) stats.clientErrors++;

			TRAFFIC.requests++;
			TRAFFIC.bytesIn += data.bytesIn || 0;
			TRAFFIC.bytesOut += data.bytesOut || 0;
			RECENT.push({ time: new Date().toISOString(), method: data.method, path: String(data.path || "").substring(0, 200), status: data.status, ms: data.duration, bytesIn: data.bytesIn || 0, bytesOut: data.bytesOut || 0 });
			if (RECENT.length > MAX_RECENT) RECENT.shift();
		}
	},
};

async function loadPluginAttributes(pluginId) {

}

// @author - Vasudev
// Place ctx at the position the method declares for it, instead of right after whatever the caller sent
function callWithCtx(target, method, params, ctx) {
	const fn = target[method];
	const args = Array.isArray(params) ? [...params] : [];

	const ctxIndex = getCtxIndex(fn);

	if (ctxIndex >= 0) {
		while (args.length < ctxIndex) args.push(undefined);   // pad so defaults apply
		args[ctxIndex] = ctx;                                    // never let caller data occupy the ctx slot
		return fn.apply(target, args);
	}

	// Method doesn't declare ctx: don't pass it
	return fn.apply(target, args);
}


// Builds the user, sessionId and tenantInfo that authenticate() sets for a verified Bearer token.
// keep in sync with authenticate() in server.js
async function buildUserFromVerifiedToken(payload, token) {
	const user = {
		id: payload.id,
		userId: payload.userId,
		sessionId: payload.sessionId,
		username: payload.username,
		privilege: payload.privilege,
		tenantId: payload.tenantId ? payload.tenantId : payload.guid,
		roles: payload.roles || [],
		scopes: payload.scopes || [],
		secure_hash: await ENCRYPTER.generateHash(token),
		deviceId: payload?.deviceId || "-",
		deviceType: payload?.deviceType || "web"
	};
	if (!user.guid) user.guid = user.tenantId;
	const tenantInfo = await TENANT.getTenantInfo(user.tenantId);
	return { user, sessionId: user.sessionId, tenantInfo };
}

// Index of the "ctx" parameter in fn's declared parameter list, or -1 when not declared
function getCtxIndex(fn) {
	// Parameter list text, e.g. "apiCode, payload = {}, providerCode = false, ctx"
	const src = Function.prototype.toString.call(fn);
	const sig = src.match(/^[^(]*\(([^)]*)\)/)?.[1] || "";
	const names = sig.split(",").map(p => p.split("=")[0].replace(/[.\s]/g, "")).filter(Boolean);
	return names.indexOf("ctx");
}


// Builds the ctx that is passed to a helper/controller. It is a per-call object derived from the RPC ctx with its own
// meta, so ctx.call/ctx.emit keep working and the shared RPC ctx and its meta are never modified.
// A user is attached only when the token found at params[ctxIndex].meta.accessTokenRaw is verified by auth.verifyAccessToken.
async function resolveCallerIdentity(ctx, target, method, params) {
	let callCtx = ctx;
	let meta = ctx.meta;
	const ownCopy = () => {
		if (callCtx === ctx) {
			callCtx = Object.create(ctx);
			meta = { ...(ctx.meta || {}) };
			callCtx.meta = meta;
		}
	};

	// A remote caller cannot claim an identity through meta
	// ctx.nodeID is the broker's own id for a local call and the sender's id for a request from another node
	const isRemote = !!ctx.nodeID && ctx.nodeID !== (ctx.broker && ctx.broker.nodeID);
	if (isRemote && ctx.meta && ["user", "sessionId", "tenantInfo"].some(k => k in ctx.meta)) {
		ownCopy();
		delete meta.user;
		delete meta.sessionId;
		delete meta.tenantInfo;
	}

	// Direct gateway user request: keep the gateway's identity, params is end-user data
	if (meta && meta.user) return callCtx;

	const ctxIndex = getCtxIndex(target[method]);
	if (ctxIndex < 0) return callCtx;

	// The caller puts a ctx-like object (with meta.accessTokenRaw) at the ctx slot of params. callWithCtx
	// overwrites that slot afterwards, so the token is read here first.
	const arg = Array.isArray(params) ? params[ctxIndex] : undefined;
	const token = (arg !== null && typeof arg === "object") ? arg.meta?.accessTokenRaw : undefined;
	if (typeof token !== "string" || token.length === 0) return callCtx;

	let payload;
	try {
		payload = await ctx.call("auth.verifyAccessToken", { token, returnAppId: true });
		//console.log("payload: ", payload)
	} catch (e) {
		payload = null;
	}
	if (!payload) {
		throw new LogiksError("Invalid or expired token", 401, "INVALID_TOKEN");
	}

	const built = await buildUserFromVerifiedToken(payload, token);
	ownCopy();
	meta.user = built.user;
	meta.sessionId = built.sessionId;
	meta.tenantInfo = built.tenantInfo;
	meta.accessTokenRaw = token;

	// The app comes only from the verified token. If it cannot be resolved, appInfo stays unset and the call continues.
	if (payload.appId) {
		try {
			const appInfo = await BASEAPP.getAppInfo(payload.appId);
			if (appInfo) meta.appInfo = appInfo;
		} catch (e) {
			// leave appInfo unset
		}
	}

	return callCtx;
}
