// The engine behind admin monitoring. It has no HTTP actions of its own:
//
//   collect    CPU, RAM, heap of every online node (used by admin.stats and by the sampler)
//   history    the samples taken once a minute (used by admin.statsHistory)
//   evaluate   checks the samples against the alert rules (see admin.alerts)
//
// One gateway takes the sample each minute (a Redis lock decides which), and keeps the last 24 hours in Redis,
// so every gateway returns the same history. Without Redis (a single gateway in development) it is kept in memory.

"use strict";

const SAMPLE_EVERY = 60 * 1000 * 5;  // 5 minutes
const KEEP_SAMPLES = 1440;                                  // 24 hours of minutes
const HISTORY_KEY = "admin:monitor:history";
const LOCK_KEY = "admin:monitor:lock";
const RULES_KEY = "admin:alerts:rules";
const ACTIVE_KEY = "admin:alerts:active";
const LOG_KEY = "admin:alerts:log";
const KEEP_ALERT_LOG = 200;
const MIN_REQUESTS = 20;                                    // error rate of fewer requests than this is noise

// metric -> what is measured. threshold is a percent, except unreachable (number of nodes).
const DEFAULT_RULES = {
	cpu: { threshold: 85, enabled: true, severity: "warning", what: "CPU utilization of a node (%)" },
	ram: { threshold: 90, enabled: true, severity: "warning", what: "RAM used on a node (%)" },
	heap: { threshold: 90, enabled: true, severity: "warning", what: "Node heap used of heap total (%)" },
	errorRate: { threshold: 5, enabled: true, severity: "critical", what: "Requests answered with 5xx in the last minute (%)" },
	unreachable: { threshold: 0, enabled: true, severity: "critical", what: "Nodes which did not answer the health check (more than)" },
	bufferFailed: { threshold: 0, enabled: true, severity: "warning", what: "Buffered writes the database refused, waiting in the :failed lists (more than)" }
};

let LOCAL_HISTORY = [];
let LOCAL_RULES = null;
let LOCAL_ACTIVE = {};
let LOCAL_LOG = [];
let LAST_TOTALS = null;
let timer = null;

const redisReady = () => typeof _CACHE !== "undefined" && _CACHE.cacheStatus() === "ready";

const isGateway = id => id.startsWith("gateway-");
const isWorker = id => id.startsWith("worker-");

async function loadJson(key, fallback) {
	if (!redisReady()) return null;
	const raw = await _CACHE.getRedisInstance().get(key);
	try { return raw ? JSON.parse(raw) : fallback; } catch (e) { return fallback; }
}

// One entry per online node, from its own $node.health
async function collect(broker, ctx) {
	const call = ctx ? ctx.call.bind(ctx) : broker.call.bind(broker);
	const nodes = (await call("$node.list")).filter(n => n.available);

	const perNode = await Promise.all(nodes.map(async node => {
		const type = isGateway(node.id) ? "gateway" : (isWorker(node.id) ? "worker" : "other");
		try {
			const h = await call("$node.health", {}, { nodeID: node.id, timeout: 5000 });
			const total = h.mem?.total || 0;
			const free = h.mem?.free || 0;
			const mem = h.process?.memory || {};

			return {
				nodeId: node.id,
				type,
				hostname: node.hostname,
				cpu: {
					cores: h.cpu?.cores,
					load1: h.cpu?.load1,
					load5: h.cpu?.load5,
					load15: h.cpu?.load15,
					utilization: h.cpu?.utilization
				},
				ram: {
					total,
					used: total - free,
					available: free,
					usedPercent: total ? Number(((total - free) / total * 100).toFixed(1)) : null
				},
				heap: {
					total: mem.heapTotal,
					used: mem.heapUsed,
					usedPercent: mem.heapTotal ? Number((mem.heapUsed / mem.heapTotal * 100).toFixed(1)) : null,
					rss: mem.rss,
					external: mem.external
				},
				uptime: h.process?.uptime
			};
		} catch (err) {
			return { nodeId: node.id, type, error: err.message };
		}
	}));

	const ok = perNode.filter(n => !n.error);
	const sum = fn => ok.reduce((a, n) => a + (fn(n) || 0), 0);

	return {
		cluster: {
			nodes: nodes.length,
			gateways: nodes.filter(n => isGateway(n.id)).length,
			workers: nodes.filter(n => isWorker(n.id)).length,
			unreachable: perNode.length - ok.length,
			heapUsed: sum(n => n.heap.used),
			heapTotal: sum(n => n.heap.total),
			rss: sum(n => n.heap.rss)
		},
		nodes: perNode
	};
}

// Requests and 5xx answers of all gateways since they started
async function requestTotals(broker) {
	const nodes = (await broker.call("$node.list")).filter(n => n.available && isGateway(n.id));
	let requests = 0, errors = 0, bytesIn = 0, bytesOut = 0;

	await Promise.all(nodes.map(async node => {
		try {
			const s = await broker.call("system.routeStats", {}, { nodeID: node.id, timeout: 5000 });
			for (const r of Object.values(s.routes || {})) {
				requests += r.count;
				errors += r.errors || 0;
			}
			bytesIn += s.traffic?.bytesIn || 0;
			bytesOut += s.traffic?.bytesOut || 0;
		} catch (e) { /* a gateway which does not answer adds nothing */ }
	}));

	return { requests, errors, bytesIn, bytesOut };
}

async function getRules() {
	const stored = redisReady() ? await loadJson(RULES_KEY, null) : LOCAL_RULES;
	const rules = {};
	for (const [metric, def] of Object.entries(DEFAULT_RULES)) rules[metric] = { ...def, ...(stored?.[metric] || {}) };
	return rules;
}

async function setRules(changes) {
	const stored = (redisReady() ? await loadJson(RULES_KEY, null) : LOCAL_RULES) || {};
	for (const [metric, change] of Object.entries(changes)) stored[metric] = { ...(stored[metric] || {}), ...change };

	if (redisReady()) await _CACHE.getRedisInstance().set(RULES_KEY, JSON.stringify(stored));
	else LOCAL_RULES = stored;

	return getRules();
}

async function getHistory(limit) {
	if (!redisReady()) return LOCAL_HISTORY.slice(-limit);

	const rows = await _CACHE.getRedisInstance().lrange(HISTORY_KEY, 0, limit - 1);   // newest first in Redis
	return rows.map(r => { try { return JSON.parse(r); } catch (e) { return null; } }).filter(Boolean).reverse();
}

async function pushHistory(sample) {
	if (!redisReady()) {
		LOCAL_HISTORY.push(sample);
		if (LOCAL_HISTORY.length > KEEP_SAMPLES) LOCAL_HISTORY = LOCAL_HISTORY.slice(-KEEP_SAMPLES);
		return;
	}

	const redis = _CACHE.getRedisInstance();
	await redis.lpush(HISTORY_KEY, JSON.stringify(sample));
	await redis.ltrim(HISTORY_KEY, 0, KEEP_SAMPLES - 1);
}

async function getActive() {
	if (!redisReady()) return LOCAL_ACTIVE;
	const all = await _CACHE.getRedisInstance().hgetall(ACTIVE_KEY);
	const active = {};
	for (const [k, v] of Object.entries(all)) { try { active[k] = JSON.parse(v); } catch (e) { /* skip */ } }
	return active;
}

async function setActive(key, value) {
	if (!redisReady()) { if (value) LOCAL_ACTIVE[key] = value; else delete LOCAL_ACTIVE[key]; return; }
	const redis = _CACHE.getRedisInstance();
	if (value) await redis.hset(ACTIVE_KEY, key, JSON.stringify(value));
	else await redis.hdel(ACTIVE_KEY, key);
}

async function getAlertLog(limit) {
	if (!redisReady()) return LOCAL_LOG.slice(0, limit);
	const rows = await _CACHE.getRedisInstance().lrange(LOG_KEY, 0, limit - 1);
	return rows.map(r => { try { return JSON.parse(r); } catch (e) { return null; } }).filter(Boolean);
}

async function logAlert(entry) {
	if (!redisReady()) { LOCAL_LOG.unshift(entry); LOCAL_LOG = LOCAL_LOG.slice(0, KEEP_ALERT_LOG); return; }
	const redis = _CACHE.getRedisInstance();
	await redis.lpush(LOG_KEY, JSON.stringify(entry));
	await redis.ltrim(LOG_KEY, 0, KEEP_ALERT_LOG - 1);
}

// The values which the rules look at: [metric, node, value]
function readings(sample) {
	const out = [];
	for (const n of sample.nodes) {
		if (n.cpu != null) out.push(["cpu", n.nodeId, n.cpu]);
		if (n.ram != null) out.push(["ram", n.nodeId, n.ram]);
		if (n.heap != null) out.push(["heap", n.nodeId, n.heap]);
	}
	if (sample.errorRate != null) out.push(["errorRate", "cluster", sample.errorRate]);
	out.push(["unreachable", "cluster", sample.unreachable]);
	if (sample.bufferFailed != null) out.push(["bufferFailed", "cluster", sample.bufferFailed]);
	return out;
}

// Raises an alert when a reading goes over its threshold, and clears it when it is back under.
// The change is announced (events admin.alert.raised / admin.alert.cleared), logged and kept in the alert log.
// Only the change is announced, not every minute that the problem lasts.
async function evaluate(broker, sample) {
	const rules = await getRules();
	const active = await getActive();
	const seen = new Set();

	for (const [metric, node, value] of readings(sample)) {
		const rule = rules[metric];
		if (!rule || !rule.enabled) continue;

		const key = `${metric}|${node}`;
		seen.add(key);
		const over = value > rule.threshold;

		if (over && !active[key]) {
			const alert = { metric, nodeId: node, value, threshold: rule.threshold, severity: rule.severity, since: sample.time };
			await setActive(key, alert);
			await logAlert({ ...alert, state: "raised", time: sample.time });
			broker.logger.warn(`ALERT ${metric} on ${node}: ${value} is over ${rule.threshold}`);
			broker.emit("admin.alert.raised", alert);
			broker.emit("logs.audit", { nature: "ALERT_RAISED", ref_src: "alerts", ref_id: key, data: alert });
		} else if (!over && active[key]) {
			const cleared = { ...active[key], value, state: "cleared", time: sample.time };
			await setActive(key, null);
			await logAlert(cleared);
			broker.logger.info(`ALERT cleared ${metric} on ${node}: ${value}`);
			broker.emit("admin.alert.cleared", cleared);
		}
	}

	// A node which is gone has no reading any more, so its alerts end
	for (const key of Object.keys(active)) {
		if (!seen.has(key) && key.split("|")[1] !== "cluster") await setActive(key, null);
	}
}

async function takeSample(broker) {
	const stats = await collect(broker);
	const totals = await requestTotals(broker);

	// Requests of the last interval, from the change of the counters. A restarted gateway resets them.
	let errorRate = null, requests = 0, bytesIn = 0, bytesOut = 0;
	if (LAST_TOTALS && totals.requests >= LAST_TOTALS.requests) {
		requests = totals.requests - LAST_TOTALS.requests;
		bytesIn = Math.max(0, totals.bytesIn - LAST_TOTALS.bytesIn);
		bytesOut = Math.max(0, totals.bytesOut - LAST_TOTALS.bytesOut);
		if (requests >= MIN_REQUESTS) errorRate = Number(((totals.errors - LAST_TOTALS.errors) / requests * 100).toFixed(2));
	}
	LAST_TOTALS = totals;

	const sample = {
		time: new Date().toISOString(),
		nodes: stats.nodes.filter(n => !n.error).map(n => ({
			nodeId: n.nodeId,
			cpu: n.cpu.utilization,
			ram: n.ram.usedPercent,
			heap: n.heap.usedPercent,
			heapUsed: n.heap.used,
			rss: n.heap.rss
		})),
		unreachable: stats.cluster.unreachable,
		bufferFailed: typeof _DB !== "undefined" && _DB.db_bufferFailed ? await _DB.db_bufferFailed() : null,
		requests,
		bytesIn,
		bytesOut,
		errorRate
	};

	await pushHistory(sample);
	await evaluate(broker, sample);
	return sample;
}

module.exports = {
	name: "admin.monitor",

	actions: {
		// Not exposed over HTTP. The callers have already checked who is asking.
		collect: {
			async handler(ctx) {
				return await collect(this.broker, ctx);
			}
		},

		history: {
			params: { limit: { type: "number", optional: true, convert: true, integer: true, min: 1, max: KEEP_SAMPLES } },
			async handler(ctx) {
				return {
					everySeconds: SAMPLE_EVERY / 1000,
					samples: await getHistory(ctx.params.limit || 60)
				};
			}
		},

		rules: { async handler() { return await getRules(); } },
		setRules: { params: { changes: "object" }, async handler(ctx) { return await setRules(ctx.params.changes); } },
		active: { async handler() { return Object.values(await getActive()); } },
		alertLog: { params: { limit: { type: "number", optional: true } }, async handler(ctx) { return await getAlertLog(ctx.params.limit || 50); } }
	},

	started() {
		if (process.env.ADMIN_MONITOR === "false") return;

		const tick = async () => {
			try {
				// One gateway takes the sample. The lock lasts a little less than the interval.
				if (redisReady()) {
					const got = await _CACHE.getRedisInstance().set(LOCK_KEY, this.broker.nodeID, "EX", SAMPLE_EVERY / 1000 - 5, "NX");
					if (!got) return;
				}
				await takeSample(this.broker);
			} catch (err) {
				this.logger.warn("Monitor sample failed: " + err.message);
			}
		};

		timer = setInterval(tick, SAMPLE_EVERY);
		timer.unref();
	},

	stopped() {
		if (timer) clearInterval(timer);
	}
};
