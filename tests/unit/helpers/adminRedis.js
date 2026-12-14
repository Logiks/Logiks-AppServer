"use strict";

// A Redis stand-in for the admin services which scan keys, read TTLs, hashes and INFO. Built on FakeRedis.
// install(state) puts it behind _CACHE; state is "ready" (Redis is up) or anything else (Redis is down).

const { FakeRedis } = require("./fakes");

const glob = pattern => new RegExp("^" + pattern.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\?/g, ".") + "$");

class AdminRedis extends FakeRedis {
	constructor() { super(); this.ttls = new Map(); this.hashes = new Map(); this.lists = new Map(); }

	async set(key, value, ...args) {
		if (args.includes("NX") && this.data.has(key)) return null;
		return super.set(key, value);
	}
	async del(...keys) { let n = 0; for (const k of keys) { n += this.data.delete(k) | this.sets.delete(k) | this.hashes.delete(k) | this.lists.delete(k); } return n; }
	async ttl(key) { return this.data.has(key) ? (this.ttls.get(key) ?? -1) : -2; }
	async srem(key, member) { return this.sets.get(key)?.delete(member) ? 1 : 0; }
	async scan(cursor, _match, pattern) {
		const re = glob(pattern);
		return ["0", [...this.data.keys()].filter(k => re.test(k))];
	}
	async dbsize() { return this.data.size; }
	async ping() { return "PONG"; }
	async info(section) {
		const sections = {
			memory: "used_memory:1000\r\nused_memory_peak:2000\r\nmaxmemory:0\r\nmaxmemory_policy:noeviction",
			stats: "keyspace_hits:75\r\nkeyspace_misses:25\r\ninstantaneous_ops_per_sec:3\r\nexpired_keys:4\r\nevicted_keys:0",
			server: "# Server\r\nredis_version:7.0.0\r\nuptime_in_seconds:60",
			clients: "connected_clients:2",
			keyspace: "db0:keys=3,expires=0"
		};
		return sections[section] || "";
	}
	async hset(key, field, value) { if (!this.hashes.has(key)) this.hashes.set(key, new Map()); this.hashes.get(key).set(field, value); return 1; }
	async hget(key, field) { return this.hashes.get(key)?.get(field) ?? null; }
	async hdel(key, field) { return this.hashes.get(key)?.delete(field) ? 1 : 0; }
	async hgetall(key) { return Object.fromEntries(this.hashes.get(key) || []); }
	async lpush(key, value) { const l = this.lists.get(key) || []; l.unshift(value); this.lists.set(key, l); return l.length; }
	async ltrim(key, from, to) { this.lists.set(key, (this.lists.get(key) || []).slice(from, to + 1)); return "OK"; }
	async lrange(key, from, to) { return (this.lists.get(key) || []).slice(from, to + 1); }
}

function install(state = "ready") {
	const redis = new AdminRedis();
	Object.assign(global._CACHE, {
		redis,
		getRedisInstance: () => redis,
		cacheStatus: () => state
	});
	return redis;
}

module.exports = { AdminRedis, install };
