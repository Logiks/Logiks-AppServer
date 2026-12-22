// The Redis cache of the cluster: how it is doing, and what is in it. Platform admins only.
//
//   status   memory, hit rate, number of keys, and the keys counted by their first part (prefix)
//   flush    deletes the keys which start with a prefix
//
// Some prefixes hold data which is not a cache: sessions (user:, refresh:, user_sessions:) and the
// registered workers (cluster:). Deleting those logs people out or hides workers, so flush needs
// force: true for them.

"use strict";

const MAX_SCAN = 20000;
const PROTECTED = ["user:", "refresh:", "user_sessions:", "revoked_before:", "blacklist:", "pluginblock:", "cluster:", "admin:"];

async function scan(redis, pattern, max = MAX_SCAN) {
	const keys = [];
	let cursor = "0";
	do {
		const [next, found] = await redis.scan(cursor, "MATCH", pattern, "COUNT", 500);
		cursor = next;
		keys.push(...found);
	} while (cursor !== "0" && keys.length < max);
	return { keys: keys.slice(0, max), complete: cursor === "0" };
}

function parseInfo(text) {
	const out = {};
	for (const line of String(text).split("\r\n")) {
		const i = line.indexOf(":");
		if (i > 0 && !line.startsWith("#")) out[line.slice(0, i)] = line.slice(i + 1);
	}
	return out;
}

module.exports = {
	name: "admin.cache",

	actions: {
		status: {
			rest: {
				method: "GET",
				path: "/status"
			},
			async handler(ctx) {
				await ctx.call("admin.verifyAdmin", { level: "platform" });

				if (_CACHE.cacheStatus() !== "ready") return { status: _CACHE.cacheStatus(), ready: false };

				const redis = _CACHE.getRedisInstance();
				const pingStart = process.hrtime.bigint();
				await redis.ping();
				const pingMs = Number((Number(process.hrtime.bigint() - pingStart) / 1e6).toFixed(2));

				const [memory, stats, server, keyspace, size, clients] = await Promise.all([
					redis.info("memory"), redis.info("stats"), redis.info("server"), redis.info("keyspace"), redis.dbsize(), redis.info("clients")
				]);
				const m = parseInfo(memory), s = parseInfo(stats), v = parseInfo(server);

				const hits = Number(s.keyspace_hits || 0), misses = Number(s.keyspace_misses || 0);

				// Keys counted by the text before the first ":" (a sample of at most MAX_SCAN keys on a big cache)
				const { keys, complete } = await scan(redis, "*");
				const prefixes = {};
				for (const key of keys) {
					const prefix = key.includes(":") ? key.split(":")[0] + ":" : "(none)";
					prefixes[prefix] = (prefixes[prefix] || 0) + 1;
				}

				return {
					status: "ready",
					ready: true,
					version: v.redis_version,
					uptimeSeconds: Number(v.uptime_in_seconds || 0),
					keys: size,
					pingMs,
					connectedClients: Number(parseInfo(clients).connected_clients || 0),
					opsPerSecond: Number(s.instantaneous_ops_per_sec || 0),
					memory: {
						used: Number(m.used_memory || 0),
						peak: Number(m.used_memory_peak || 0),
						max: Number(m.maxmemory || 0),
						evictionPolicy: m.maxmemory_policy
					},
					hitRate: hits + misses ? Number((hits / (hits + misses) * 100).toFixed(1)) : null,
					hits,
					misses,
					expiredKeys: Number(s.expired_keys || 0),
					evictedKeys: Number(s.evicted_keys || 0),
					keyspace: parseInfo(keyspace),
					prefixes: Object.fromEntries(Object.entries(prefixes).sort((a, b) => b[1] - a[1])),
					prefixesComplete: complete
				};
			}
		},

		flush: {
			rest: {
				method: "POST",
				path: "/flush"
			},
			params: {
				prefix: { type: "string", min: 2 },
				force: { type: "boolean", optional: true }
			},
			async handler(ctx) {
				await ctx.call("admin.verifyAdmin", { level: "platform" });

				const prefix = ctx.params.prefix;
				if (/[*?\[\]\\]/.test(prefix)) throw new LogiksError("The prefix is text, not a pattern", 400, "INVALID_PREFIX");

				const protectedHit = PROTECTED.find(p => p.startsWith(prefix) || prefix.startsWith(p));
				if (protectedHit && !ctx.params.force) {
					throw new LogiksError(`${protectedHit} keys are sessions or cluster data, not cache. Send force: true to delete them.`, 400, "PROTECTED_PREFIX", { prefix: protectedHit });
				}
				if (_CACHE.cacheStatus() !== "ready") throw new LogiksError("Cache is not available", 503, "CACHE_DOWN");

				const redis = _CACHE.getRedisInstance();
				const { keys } = await scan(redis, prefix + "*", 100000);
				for (let i = 0; i < keys.length; i += 500) await redis.del(...keys.slice(i, i + 500));

				_WORKERS.audit(ctx, "ADMIN_CACHE_FLUSHED", "cache", prefix, { deleted: keys.length, force: !!ctx.params.force });
				return { status: "success", prefix, deleted: keys.length };
			}
		}
	}
};
