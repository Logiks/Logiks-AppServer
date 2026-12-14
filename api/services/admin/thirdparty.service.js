// The third-party servers which the platform depends on (payment, mail, SMS, maps, partner APIs):
// a list of them, and a check of each one every minute. Platform admins only.
//
//   list      the servers with status (up, degraded, down), uptime, latency and the last results (trend)
//   add       registers a server by URL
//   update    changes name, URL, tags or timeout
//   remove    removes a server and its history
//   check     checks one server, or all, now
//   history   the results of one server
//
// A check is a GET request to the URL. Any answer under 500 means the server is reachable (an API root often
// answers 401 or 404). No answer, a timeout or a 5xx answer is a failed check. The body is not read.
// down      the last check failed
// degraded  the last check worked, but less than 90% of the last 100 did, or the average latency is over 2 seconds
//
// Because the server fetches a URL which an admin typed, addresses on the internal network (127.x, 10.x,
// 172.16-31.x, 192.168.x, link-local, IPv6 private) are refused, when the name is resolved and again when
// the connection is made. Set ALLOW_PRIVATE_PROBES=true to check servers on your own network.
// Registry and results are kept in Redis (one gateway checks each minute, a Redis lock decides which),
// in memory when there is no Redis.

"use strict";

const crypto = require("crypto");
const dns = require("dns");
const http = require("http");
const https = require("https");
const net = require("net");

const SERVERS_KEY = "admin:thirdparty:servers";
const HISTORY_KEY = id => `admin:thirdparty:history:${id}`;
const LOCK_KEY = "admin:thirdparty:lock";
const KEEP = 100;
const TREND = 20;
const MAX_SERVERS = 100;
const CHECK_EVERY = 60 * 1000;
const SLOW_MS = 2000;

const LOCAL_SERVERS = new Map();
const LOCAL_HISTORY = new Map();
let timer = null;

const redisReady = () => _CACHE.cacheStatus() === "ready";
const redis = () => _CACHE.getRedisInstance();

//-------------------------
// Which addresses may be checked
//-------------------------

function isPrivateAddress(address) {
	if (net.isIPv4(address)) {
		const [a, b] = address.split(".").map(Number);
		return a === 0 || a === 10 || a === 127 || a >= 224 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127);
	}
	if (net.isIPv6(address)) {
		const a = address.toLowerCase();
		const mapped = a.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
		if (mapped) return isPrivateAddress(mapped[1]);
		// new URL() and the resolver write an IPv4 address inside IPv6 in hex (::ffff:7f00:1 is 127.0.0.1)
		const hex = a.match(/^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
		if (hex) {
			const hi = parseInt(hex[1], 16), lo = parseInt(hex[2], 16);
			return isPrivateAddress(`${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`);
		}
		return a === "::1" || a === "::" || a.startsWith("fc") || a.startsWith("fd") || a.startsWith("fe8") || a.startsWith("fe9") || a.startsWith("fea") || a.startsWith("feb") || a.startsWith("ff");
	}
	return true;
}

const allowPrivate = () => process.env.ALLOW_PRIVATE_PROBES === "true";

// Used when the connection is made, so a name which changes its address after the check is caught too
function guardedLookup(hostname, options, callback) {
	dns.lookup(hostname, options, (err, address, family) => {
		if (err) return callback(err);

		const list = Array.isArray(address) ? address : [{ address, family }];
		if (!allowPrivate() && list.some(a => isPrivateAddress(a.address))) return callback(new Error("Address is on a private network"));

		callback(null, address, family);
	});
}

function parseUrl(text) {
	let u;
	try { u = new URL(text); } catch (e) { throw new LogiksError("Invalid URL", 400, "INVALID_URL"); }

	if (!["http:", "https:"].includes(u.protocol)) throw new LogiksError("Only http and https URLs can be checked", 400, "INVALID_URL");
	if (u.username || u.password) throw new LogiksError("Do not put a user or password in the URL", 400, "INVALID_URL");
	if (!allowPrivate() && net.isIP(u.hostname.replace(/^\[|\]$/g, "")) && isPrivateAddress(u.hostname.replace(/^\[|\]$/g, ""))) {
		throw new LogiksError("Addresses of a private network cannot be checked", 400, "PRIVATE_ADDRESS");
	}
	return u;
}

//-------------------------
// Storage
//-------------------------

async function allServers() {
	if (!redisReady()) return [...LOCAL_SERVERS.values()];
	const all = await redis().hgetall(SERVERS_KEY);
	return Object.values(all).map(v => { try { return JSON.parse(v); } catch (e) { return null; } }).filter(Boolean);
}

async function getServer(id) {
	if (!redisReady()) return LOCAL_SERVERS.get(id) || null;
	const raw = await redis().hget(SERVERS_KEY, id);
	try { return raw ? JSON.parse(raw) : null; } catch (e) { return null; }
}

async function saveServer(server) {
	if (!redisReady()) LOCAL_SERVERS.set(server.id, server);
	else await redis().hset(SERVERS_KEY, server.id, JSON.stringify(server));
}

async function deleteServer(id) {
	LOCAL_SERVERS.delete(id);
	LOCAL_HISTORY.delete(id);
	if (redisReady()) { await redis().hdel(SERVERS_KEY, id); await redis().del(HISTORY_KEY(id)); }
}

async function getHistory(id, limit = KEEP) {
	if (!redisReady()) return (LOCAL_HISTORY.get(id) || []).slice(-limit);
	const rows = await redis().lrange(HISTORY_KEY(id), 0, limit - 1);       // newest first in Redis
	return rows.map(r => { try { return JSON.parse(r); } catch (e) { return null; } }).filter(Boolean).reverse();
}

async function addResult(id, result) {
	if (!redisReady()) {
		const list = LOCAL_HISTORY.get(id) || [];
		list.push(result);
		LOCAL_HISTORY.set(id, list.slice(-KEEP));
		return;
	}
	await redis().lpush(HISTORY_KEY(id), JSON.stringify(result));
	await redis().ltrim(HISTORY_KEY(id), 0, KEEP - 1);
}

//-------------------------
// The check
//-------------------------

function probe(server) {
	const u = new URL(server.url);
	const client = u.protocol === "https:" ? https : http;

	return new Promise(resolve => {
		const start = Date.now();
		const done = (ok, status, error) => resolve({ time: new Date().toISOString(), ok, status: status || null, ms: Date.now() - start, error: error || null });

		const req = client.request(u, {
			method: "GET",
			lookup: guardedLookup,
			timeout: server.timeoutMs || 5000,
			headers: { "User-Agent": "Logiks-Monitor", "Accept": "*/*" }
		}, res => {
			res.destroy();                                  // the body is not needed
			done(res.statusCode < 500, res.statusCode, res.statusCode >= 500 ? `HTTP ${res.statusCode}` : null);
		});
		req.on("timeout", () => req.destroy(new Error("Timed out")));
		req.on("error", err => done(false, null, err.message));
		req.end();
	});
}

async function checkServer(server) {
	const result = await probe(server);
	await addResult(server.id, result);
	return result;
}

// Status, uptime, latency and trend from the stored results
function summarise(server, history) {
	const last = history[history.length - 1];
	const okResults = history.filter(h => h.ok);
	const recent = okResults.slice(-TREND);

	const uptime = history.length ? Number((okResults.length / history.length * 100).toFixed(1)) : null;
	const latency = recent.length ? Math.round(recent.reduce((a, h) => a + h.ms, 0) / recent.length) : null;

	let status = "unknown";
	if (last) status = !last.ok ? "down" : ((uptime < 90 || latency > SLOW_MS) ? "degraded" : "up");

	return {
		...server,
		status,
		uptime,
		latencyMs: latency,
		lastChecked: last?.time || null,
		lastError: last && !last.ok ? last.error : null,
		trend: history.slice(-TREND).map(h => h.ok)
	};
}

async function checkAll(broker) {
	const servers = await allServers();
	await Promise.all(servers.map(s => checkServer(s).catch(err => broker.logger.warn(`Check of ${s.name} failed: ${err.message}`))));
}

const FIELDS = {
	name: { type: "string", min: 1, max: 100, trim: true },
	url: { type: "string", max: 500, trim: true },
	tags: { type: "array", items: "string", max: 10, optional: true },
	timeoutMs: { type: "number", integer: true, min: 500, max: 30000, optional: true }
};

module.exports = {
	name: "admin.thirdparty",

	actions: {
		list: {
			rest: {
				method: "GET",
				path: "/"
			},
			params: { status: { type: "enum", values: ["up", "degraded", "down", "unknown"], optional: true }, search: { type: "string", optional: true } },
			async handler(ctx) {
				await ctx.call("admin.verifyAdmin", { level: "platform" });

				const servers = await Promise.all((await allServers()).map(async s => summarise(s, await getHistory(s.id))));

				const withUptime = servers.filter(s => s.uptime !== null), withLatency = servers.filter(s => s.latencyMs !== null);
				const summary = {
					total: servers.length,
					up: servers.filter(s => s.status === "up").length,
					degraded: servers.filter(s => s.status === "degraded").length,
					down: servers.filter(s => s.status === "down").length,
					avgUptime: withUptime.length ? Number((withUptime.reduce((a, s) => a + s.uptime, 0) / withUptime.length).toFixed(1)) : null,
					avgLatencyMs: withLatency.length ? Math.round(withLatency.reduce((a, s) => a + s.latencyMs, 0) / withLatency.length) : null
				};

				const search = (ctx.params.search || "").toLowerCase();
				const shown = servers
					.filter(s => !ctx.params.status || s.status === ctx.params.status)
					.filter(s => !search || `${s.name} ${s.url} ${(s.tags || []).join(" ")}`.toLowerCase().includes(search))
					.sort((a, b) => a.name.localeCompare(b.name));

				return { summary, servers: shown };
			}
		},

		add: {
			rest: {
				method: "POST",
				path: "/add"
			},
			params: FIELDS,
			async handler(ctx) {
				await ctx.call("admin.verifyAdmin", { level: "platform" });

				const url = parseUrl(ctx.params.url);
				if ((await allServers()).length >= MAX_SERVERS) throw new LogiksError(`At most ${MAX_SERVERS} servers can be registered`, 400, "TOO_MANY_SERVERS");

				const server = {
					id: crypto.randomBytes(6).toString("hex"),
					name: ctx.params.name,
					url: url.toString(),
					host: url.host,
					tags: ctx.params.tags || [],
					timeoutMs: ctx.params.timeoutMs || 5000,
					addedAt: new Date().toISOString()
				};
				await saveServer(server);
				_WORKERS.audit(ctx, "ADMIN_THIRDPARTY_ADDED", "thirdparty", server.id, { name: server.name, host: server.host });

				const result = await checkServer(server);          // so the first status is there at once
				return { status: "success", server: summarise(server, [result]) };
			}
		},

		update: {
			rest: {
				method: "POST",
				path: "/update"
			},
			params: { id: "string", name: { ...FIELDS.name, optional: true }, url: { ...FIELDS.url, optional: true }, tags: FIELDS.tags, timeoutMs: FIELDS.timeoutMs },
			async handler(ctx) {
				await ctx.call("admin.verifyAdmin", { level: "platform" });

				const server = await getServer(ctx.params.id);
				if (!server) throw new LogiksError("Server not found", 404, "SERVER_NOT_FOUND");

				const { id, ...changes } = ctx.params;
				if (changes.url) { const u = parseUrl(changes.url); changes.url = u.toString(); changes.host = u.host; }
				Object.keys(changes).forEach(k => changes[k] === undefined && delete changes[k]);
				if (!Object.keys(changes).length) throw new LogiksError("Nothing to update", 400, "NOTHING_TO_UPDATE");

				const saved = { ...server, ...changes };
				await saveServer(saved);
				_WORKERS.audit(ctx, "ADMIN_THIRDPARTY_UPDATED", "thirdparty", id, { name: saved.name, host: saved.host });

				return { status: "success", server: saved };
			}
		},

		remove: {
			rest: {
				method: "POST",
				path: "/remove"
			},
			params: { id: "string" },
			async handler(ctx) {
				await ctx.call("admin.verifyAdmin", { level: "platform" });

				const server = await getServer(ctx.params.id);
				if (!server) throw new LogiksError("Server not found", 404, "SERVER_NOT_FOUND");

				await deleteServer(server.id);
				_WORKERS.audit(ctx, "ADMIN_THIRDPARTY_REMOVED", "thirdparty", server.id, { name: server.name, host: server.host });

				return { status: "success", id: server.id };
			}
		},

		check: {
			rest: {
				method: "POST",
				path: "/check"
			},
			params: { id: { type: "string", optional: true } },
			async handler(ctx) {
				await ctx.call("admin.verifyAdmin", { level: "platform" });

				if (ctx.params.id) {
					const server = await getServer(ctx.params.id);
					if (!server) throw new LogiksError("Server not found", 404, "SERVER_NOT_FOUND");
					return { status: "success", result: await checkServer(server) };
				}

				await checkAll(this.broker);
				return { status: "success" };
			}
		},

		history: {
			rest: {
				method: "GET",
				path: "/history"
			},
			params: { id: "string", limit: { type: "number", optional: true, convert: true, integer: true, min: 1, max: KEEP } },
			async handler(ctx) {
				await ctx.call("admin.verifyAdmin", { level: "platform" });

				const server = await getServer(ctx.params.id);
				if (!server) throw new LogiksError("Server not found", 404, "SERVER_NOT_FOUND");

				return { server, results: await getHistory(server.id, ctx.params.limit || KEEP) };
			}
		}
	},

	started() {
		const tick = async () => {
			try {
				// One gateway checks. The lock lasts a little less than the interval.
				if (redisReady()) {
					const got = await redis().set(LOCK_KEY, this.broker.nodeID, "EX", CHECK_EVERY / 1000 - 5, "NX");
					if (!got) return;
				}
				await checkAll(this.broker);
			} catch (err) {
				this.logger.warn("Third-party check failed: " + err.message);
			}
		};

		timer = setInterval(tick, CHECK_EVERY);
		timer.unref();
	},

	stopped() {
		if (timer) clearInterval(timer);
	}
};
