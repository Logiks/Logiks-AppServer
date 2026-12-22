"use strict";

/**
 * Plugin blacklist: switches a plugin off for requests, cluster-wide, without touching the workers.
 *
 * The list is one Redis hash (pluginblock:list, field = plugin id, value = JSON), so every gateway sees the same list.
 * A gateway keeps a copy for CACHE_MS and drops it at once when an admin changes the list (event pluginblock.changed).
 * Without Redis each gateway keeps its own list in memory.
 *
 * The check is a Moleculer middleware on the gateway broker: any call made from a gateway to "<plugin>.<action>" is
 * refused with 503 PLUGIN_BLOCKED, whether it comes from an HTTP request, a webhook, a queue consumer or AUTOJOBS.
 * Calls between two workers do not pass a gateway and are not stopped.
 *
 * If Redis cannot be read, the last copy is used; if there is none, calls are allowed (the list never takes the
 * platform down). Set CONFIG.plugin_blacklist.fail_closed = true to refuse everything the list could cover instead.
 */

const KEY = "pluginblock:list";
const CACHE_MS = 3000;
const PLUGIN_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,99}$/;

// Services of the platform itself. They are not plugins and can never be listed.
const RESERVED = new Set([
	"admin", "auth", "application", "data", "dbops", "developers", "files", "logs", "me", "modules", "pages", "public",
	"query", "sse", "system", "tenant", "test", "userstates", "utils", "webhooks", "worker", "agents", "knowledge", "tasks", "mcp"
]);

let snapshot = null;                  // { at, entries: Map(plugin -> entry) }
const memory = new Map();             // used when Redis is not ready

const redisReady = () => typeof _CACHE !== "undefined" && _CACHE.cacheStatus && _CACHE.cacheStatus() === "ready";

function parse(text) {
	try {
		const v = JSON.parse(text);
		return v && typeof v === "object" ? v : null;
	} catch (e) {
		return null;
	}
}

const expired = entry => entry.expires_at && Date.parse(entry.expires_at) <= Date.now();

async function load() {
	if (snapshot && Date.now() - snapshot.at < CACHE_MS) return snapshot.entries;

	const entries = new Map();
	try {
		const raw = redisReady() ? await _CACHE.getRedisInstance().hgetall(KEY) : Object.fromEntries(memory);
		for (const [plugin, text] of Object.entries(raw || {})) {
			const entry = parse(text);
			if (entry && !expired(entry)) entries.set(plugin, { plugin, ...entry });
		}
	} catch (e) {
		if (snapshot) return snapshot.entries;
		return null;                  // nothing known
	}

	snapshot = { at: Date.now(), entries };
	return entries;
}

function pluginOf(actionName) {
	if (typeof actionName !== "string" || actionName.startsWith("$")) return null;
	const first = actionName.split(".")[0];
	return RESERVED.has(first) ? null : first;
}

function failClosed() {
	return typeof CONFIG !== "undefined" && CONFIG.plugin_blacklist && CONFIG.plugin_blacklist.fail_closed === true;
}

const api = {
	KEY, RESERVED, PLUGIN_ID, pluginOf,

	invalidate() {
		snapshot = null;
	},

	// The entry of a blacklisted plugin, or null
	async isBlocked(plugin) {
		const entries = await load();
		if (entries === null) return failClosed() ? { plugin, reason: "Blacklist unavailable" } : null;
		return entries.get(plugin) || null;
	},

	async list() {
		const entries = await load();
		return entries ? [...entries.values()].sort((a, b) => a.plugin.localeCompare(b.plugin)) : [];
	},

	async add(plugin, { reason = "", by = "unknown", ttlSec = 0 } = {}) {
		if (!PLUGIN_ID.test(plugin || "")) throw new LogiksError("Invalid plugin id", 400, "INVALID_PLUGIN");
		if (RESERVED.has(plugin)) throw new LogiksError("This is a platform service, not a plugin", 400, "PLUGIN_RESERVED", { plugin });

		const entry = {
			reason: String(reason).substring(0, 300),
			by,
			at: new Date().toISOString(),
			expires_at: ttlSec > 0 ? new Date(Date.now() + ttlSec * 1000).toISOString() : null
		};

		if (redisReady()) await _CACHE.getRedisInstance().hset(KEY, plugin, JSON.stringify(entry));
		else memory.set(plugin, JSON.stringify(entry));

		api.invalidate();
		return { plugin, ...entry };
	},

	// true when it was listed
	async remove(plugin) {
		let removed;
		if (redisReady()) removed = (await _CACHE.getRedisInstance().hdel(KEY, plugin)) > 0;
		else removed = memory.delete(plugin);

		api.invalidate();
		return removed;
	},

	// Moleculer middleware, for the gateway broker
	middleware: {
		call(next) {
			return async function (actionName, params, opts) {
				const plugin = pluginOf(actionName);
				if (plugin) {
					const entry = await api.isBlocked(plugin);
					if (entry) throw new LogiksError(`Plugin "${plugin}" is switched off`, 503, "PLUGIN_BLOCKED", { plugin, reason: entry.reason || "" });
				}
				return next(actionName, params, opts);
			};
		}
	}
};

module.exports = api;
