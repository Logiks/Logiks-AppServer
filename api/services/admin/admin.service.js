// Entry point of the admin layer, and the one place that decides who is an admin. It also holds the
// failed-login lock actions (loginLocks, unlockLogin).
//
// Two kinds of admin use the same admin.* services:
//   platform - the operator of the whole cluster (see _isPlatformAdmin in commons.js)
//   tenant   - the admin of one tenant/app (role "admin" or privilege "admin")
// A platform admin can do everything a tenant admin can.
//
// Every other admin.* service starts its actions with:
//   const level = await ctx.call("admin.verifyAdmin", { level: "platform" });
// and then limits what it returns to the caller's own tenant when level is "tenant".

"use strict";

const LEVELS = ["tenant", "platform"];

// What kind of admin is this user? Returns "platform", "tenant" or false
function adminLevel(user) {
	if (!user) return false;
	if (_isPlatformAdmin(user)) return "platform";

	const hasAdminRole = Array.isArray(user.roles) && user.roles.includes("admin");
	if (hasAdminRole || user.privilege === "admin") return "tenant";

	return false;
}

// Failed-login counters kept by the auth service: loginfail:<appid>:<username lowercased>
const LOGIN_FAIL_PREFIX = "loginfail:";
const LOGIN_FAIL_MAX_KEYS = 5000;

const loginMaxAttempts = () => Number(CONFIG.security?.login_max_attempts || 5);

// The username goes into a Redis MATCH pattern, where * ? [ ] \ are wildcards
const escapeGlob = (text) => String(text).replace(/[\\*?[\]]/g, m => "\\" + m);

async function scanKeys(redis, pattern) {
	const keys = [];
	let cursor = "0";
	do {
		const [next, found] = await redis.scan(cursor, "MATCH", pattern, "COUNT", 500);
		cursor = next;
		keys.push(...found);
	} while (cursor !== "0" && keys.length < LOGIN_FAIL_MAX_KEYS);
	return keys;
}

// "loginfail:<appid>:<username>" -> { appid, username }; the username is the part after the last colon-free app id
function parseLoginKey(key) {
	const rest = key.slice(LOGIN_FAIL_PREFIX.length);
	const at = rest.indexOf(":");
	return at < 0 ? null : { appid: rest.slice(0, at), username: rest.slice(at + 1) };
}

function requireLoginRedis() {
	if (_CACHE.cacheStatus() !== "ready") throw new LogiksError("Login attempts are kept in Redis, which is not available", 503, "CACHE_DOWN");
	return _CACHE.getRedisInstance();
}

module.exports = {
	name: "admin",

	actions: {
		// Throws unless the caller is at least the asked level. Returns the caller's actual level.
		// Not exposed over HTTP (no rest block), other services call it.
		verifyAdmin: {
			params: {
				level: { type: "enum", values: LEVELS, optional: true, default: "tenant" }
			},
			handler(ctx) {
				const actual = adminLevel(ctx.meta.user);

				if (!actual || LEVELS.indexOf(actual) < LEVELS.indexOf(ctx.params.level)) {
					const code = ctx.params.level === "platform" ? "FORBIDDEN_PLATFORM_ADMIN_ONLY" : "FORBIDDEN_ADMIN_ONLY";
					throw new LogiksError("Forbidden", 403, code);
				}

				return actual;
			}
		},

		// Who am I, and which parts of the admin layer can I use? The admin UI uses this to build its menu.
		info: {
			rest: {
				method: "GET",
				path: "/"
			},
			async handler(ctx) {
				const level = await ctx.call("admin.verifyAdmin", { level: "tenant" });

				const sections = {
					apps: true,
					files: true,
					media: true,
					plugins: true,
					nodes: level === "platform",
					events: level === "platform",
					system: level === "platform"
				};

				return {
					status: "ok",
					level,
					appid: ctx.meta.appInfo?.appid,
					sections
				};
			}
		},

		// Cluster at a glance. Asks the broker, so every node of the cluster is counted, not only this one.
		overview: {
			rest: {
				method: "GET",
				path: "/overview"
			},
			async handler(ctx) {
				await ctx.call("admin.verifyAdmin", { level: "platform" });

				const nodes = await ctx.call("$node.list");
				const online = nodes.filter(n => n.available);

				const gateways = online.filter(n => n.id.startsWith("gateway-"));
				const workers = online.filter(n => n.id.startsWith("worker-"));

				return {
					status: "ok",
					timestamp: moment().format("YYYY-MM-DD HH:mm:ss"),
					nodes: {
						online: online.length,
						offline: nodes.length - online.length,
						gateways: gateways.length,
						workers: workers.length,
						other: online.length - gateways.length - workers.length
					},
					version: CONFIG.VERSION,
					environment: process.env.NODE_ENV
				};
			}
		},

		// System stats of the cluster: CPU, RAM (total, used, available) and Node heap of every online node,
		// and cluster totals. Each node answers for itself ($node.health), so the numbers are per machine/process.
		stats: {
			rest: {
				method: "GET",
				path: "/stats"
			},
			async handler(ctx) {
				await ctx.call("admin.verifyAdmin", { level: "platform" });

				const stats = await ctx.call("admin.monitor.collect");
				return { status: "ok", timestamp: moment().format("YYYY-MM-DD HH:mm:ss"), ...stats };
			}
		},

		// The stats of the last hours, one sample a minute (kept for 24 hours). For trend charts.
		statsHistory: {
			rest: {
				method: "GET",
				path: "/stats/history"
			},
			params: { limit: { type: "number", optional: true, convert: true, integer: true, min: 1, max: 1440 } },
			async handler(ctx) {
				await ctx.call("admin.verifyAdmin", { level: "platform" });

				return await ctx.call("admin.monitor.history", { limit: ctx.params.limit });
			}
		},

		// Requests by route (method and path shape, ids replaced by :id) since the gateways started:
		// how often, how slow, how many failed. The gateways are added up.
		routes: {
			rest: {
				method: "GET",
				path: "/routes"
			},
			params: {
				sort: { type: "enum", values: ["count", "avgMs", "maxMs", "errors"], optional: true },
				limit: { type: "number", optional: true, convert: true, integer: true, min: 1, max: 500 }
			},
			async handler(ctx) {
				await ctx.call("admin.verifyAdmin", { level: "platform" });

				const nodes = (await ctx.call("$node.list")).filter(n => n.available && n.id.startsWith("gateway-"));
				const merged = {};

				await Promise.all(nodes.map(async node => {
					try {
						const s = await ctx.call("system.routeStats", {}, { nodeID: node.id, timeout: 5000 });
						for (const [route, r] of Object.entries(s.routes || {})) {
							const m = merged[route] || (merged[route] = { route, count: 0, total: 0, maxMs: 0, errors: 0, clientErrors: 0 });
							m.count += r.count;
							m.total += r.avgMs * r.count;
							m.maxMs = Math.max(m.maxMs, r.maxMs);
							m.errors += r.errors;
							m.clientErrors += r.clientErrors;
						}
					} catch (e) { /* a gateway which does not answer adds nothing */ }
				}));

				const sort = ctx.params.sort || "count";
				const routes = Object.values(merged)
					.map(({ total, ...r }) => ({ ...r, avgMs: Number((total / r.count).toFixed(2)), errorRate: Number((r.errors / r.count * 100).toFixed(2)) }))
					.sort((a, b) => b[sort] - a[sort])
					.slice(0, ctx.params.limit || 100);

				return {
					status: "ok",
					gateways: nodes.length,
					requests: routes.reduce((a, r) => a + r.count, 0),
					routes
				};
			}
		},

		// Is everything which the server needs working? One check each for Redis, the databases, the cluster
		// and the workers, with how long it took. Answers 503 when something essential is down, so an uptime
		// monitor can use it. "degraded" means it works, but something is missing (e.g. no worker online).
		health: {
			rest: {
				method: "GET",
				path: "/health"
			},
			async handler(ctx) {
				await ctx.call("admin.verifyAdmin", { level: "platform" });

				const timed = async fn => {
					const start = Date.now();
					try {
						const detail = await fn();
						return { ok: true, ms: Date.now() - start, ...(detail || {}) };
					} catch (err) {
						return { ok: false, ms: Date.now() - start, error: err.message };
					}
				};
				const sql = async db => {
					const r = await _DB.db_query(db, "SELECT 1 AS up", []);
					if (!r || r.status === "error") throw new Error("query failed");
				};

				const checks = {
					redis: await timed(async () => {
						if (_CACHE.cacheStatus() !== "ready") throw new Error("status " + _CACHE.cacheStatus());
						await _CACHE.getRedisInstance().ping();
					}),
					appdb: await timed(() => sql("appdb")),
					logdb: await timed(() => sql("logdb")),
					cluster: await timed(async () => {
						const nodes = (await ctx.call("$node.list")).filter(n => n.available);
						return { nodes: nodes.length };
					}),
					workers: await timed(async () => {
						const workers = (await ctx.call("$node.list")).filter(n => n.available && n.id.startsWith("worker-"));
						if (!workers.length) throw new Error("no worker online");
						return { online: workers.length };
					})
				};

				const essential = ["redis", "appdb", "cluster"];
				const down = essential.some(k => !checks[k].ok);
				const degraded = !down && Object.values(checks).some(c => !c.ok);
				const status = down ? "down" : (degraded ? "degraded" : "ok");

				if (down) ctx.meta.$statusCode = 503;

				return {
					status,
					timestamp: moment().format("YYYY-MM-DD HH:mm:ss"),
					uptime: Math.round(process.uptime()),
					checks
				};
			}
		},

		// Accounts the failed-login counter has locked (security.login_max_attempts failures, for login_lock_seconds).
		// A tenant admin sees their own app; a platform admin all apps, or one with ?appid=.
		loginLocks: {
			rest: {
				method: "GET",
				path: "/loginLocks"
			},
			params: {
				appid: { type: "string", optional: true },
				onlyLocked: { type: "boolean", convert: true, optional: true, default: true }
			},
			async handler(ctx) {
				const level = await ctx.call("admin.verifyAdmin", { level: "tenant" });
				const redis = requireLoginRedis();

				const appid = level === "tenant" ? String(ctx.meta.appInfo?.appid || "") : ctx.params.appid;
				if (level === "tenant" && !appid) throw new LogiksError("Forbidden", 403, "FORBIDDEN_ADMIN_ONLY");

				const keys = await scanKeys(redis, `${LOGIN_FAIL_PREFIX}${appid ? escapeGlob(appid) : "*"}:*`);
				const limit = loginMaxAttempts();
				const accounts = [];

				for (const key of keys) {
					const parsed = parseLoginKey(key);
					const attempts = parseInt(await redis.get(key)) || 0;
					if (!parsed || !attempts) continue;

					const locked = attempts >= limit;
					if (ctx.params.onlyLocked && !locked) continue;

					accounts.push({ appid: parsed.appid, username: parsed.username, attempts, locked, expiresInSeconds: await redis.ttl(key) });
				}

				accounts.sort((a, b) => b.attempts - a.attempts);
				return { maxAttempts: limit, total: accounts.length, accounts };
			}
		},

		// Clears the failed-login counter of one username, so it can log in again at once. The username is matched exactly.
		unlockLogin: {
			rest: {
				method: "POST",
				path: "/loginLocks/unlock"
			},
			params: {
				username: { type: "string", min: 1, max: 190 },
				appid: { type: "string", optional: true }
			},
			async handler(ctx) {
				const level = await ctx.call("admin.verifyAdmin", { level: "tenant" });
				const redis = requireLoginRedis();

				const username = String(ctx.params.username).toLowerCase();
				// A tenant admin cannot reach past their own app, whatever they send
				const appid = level === "tenant" ? String(ctx.meta.appInfo?.appid || "") : ctx.params.appid;
				if (level === "tenant" && !appid) throw new LogiksError("Forbidden", 403, "FORBIDDEN_ADMIN_ONLY");

				const keys = await scanKeys(redis, `${LOGIN_FAIL_PREFIX}${appid ? escapeGlob(appid) : "*"}:${escapeGlob(username)}`);
				// the pattern can match more than the exact name only through an app id containing a colon: keep exact names
				const exact = keys.filter(key => parseLoginKey(key)?.username === username);
				if (!exact.length) throw new LogiksError("That account has no failed login attempts on record", 404, "NOT_LOCKED");

				const cleared = [];
				for (const key of exact) {
					cleared.push({ appid: parseLoginKey(key).appid, attempts: parseInt(await redis.get(key)) || 0 });
					await redis.del(key);
				}

				_WORKERS.audit(ctx, "ADMIN_LOGIN_UNLOCKED", "loginLocks", username, { appids: cleared.map(c => c.appid) });
				return { status: "success", username, cleared };
			}
		},

		// Creates the missing RBAC policy rows for the caller's own app, from the policies the workers declared.
		// It writes data, so it is a POST.
		buildPolicy: {
			rest: {
				method: "POST",
				path: "/buildPolicy"
			},
			async handler(ctx) {
				await ctx.call("admin.verifyAdmin", { level: "tenant" });

				return await RBAC.buildPolicyTable(ctx);
			}
		}
	}
};
