// The record of events fired in the cluster (table log_sysevents in logdb, written by helpers/eventtap.js).
// Platform admins only: events carry data of all tenants.
//
//   log       the events, newest first, with filters
//   summary   how often each event was fired in the last hours
//   purge     deletes the events older than some days
//
// Recording is off until ENABLE_EVENT_LOG=true (on the gateways and on the workers).
// admin.nodes.events lists which events the services listen to.

"use strict";

const TABLE = "log_sysevents";
const MAX_LIMIT = 500;

module.exports = {
	name: "admin.events",

	actions: {
		// name may end in * (e.g. "worker.jobs.*"). since and until are dates like 2026-12-01 or 2026-12-01 10:30:00.
		log: {
			rest: {
				method: "GET",
				path: "/log"
			},
			params: {
				name: { type: "string", optional: true },
				source: { type: "string", optional: true },
				plugin: { type: "string", optional: true },
				user: { type: "string", optional: true },
				appid: { type: "string", optional: true },
				since: { type: "string", optional: true },
				until: { type: "string", optional: true },
				limit: { type: "number", optional: true, convert: true, integer: true, min: 1 },
				offset: { type: "number", optional: true, convert: true, integer: true, min: 0 }
			},
			async handler(ctx) {
				await ctx.call("admin.verifyAdmin", { level: "platform" });

				const p = ctx.params;
				const where = [];
				const values = [];
				const add = (condition, value) => { where.push(condition); values.push(value); };

				if (p.name) add("event_name LIKE ?", like(p.name));
				if (p.source) add("source_node LIKE ?", like(p.source));
				if (p.plugin) add("plugin = ?", p.plugin);
				if (p.user) add("user_id = ?", p.user);
				if (p.appid) add("appid = ?", p.appid);
				if (p.since) add("created_on >= ?", p.since);
				if (p.until) add("created_on <= ?", p.until);

				const limit = Math.min(p.limit || 100, MAX_LIMIT);
				const clause = where.length ? " WHERE " + where.join(" AND ") : "";
				const found = await read(`SELECT * FROM ${TABLE}${clause} ORDER BY id DESC LIMIT ${limit} OFFSET ${p.offset || 0}`, values);

				return { enabled: process.env.ENABLE_EVENT_LOG === "true", events: found, ...EVENTTAP.pending() };
			}
		},

		summary: {
			rest: {
				method: "GET",
				path: "/summary"
			},
			params: { hours: { type: "number", optional: true, convert: true, integer: true, min: 1, max: 720 } },
			async handler(ctx) {
				await ctx.call("admin.verifyAdmin", { level: "platform" });

				const hours = ctx.params.hours || 24;
				const since = new Date(Date.now() - hours * 3600 * 1000).toISOString().slice(0, 19).replace("T", " ");
				const events = await read(
					`SELECT event_name, COUNT(*) AS fired, COUNT(DISTINCT source_node) AS nodes, MAX(created_on) AS last_fired FROM ${TABLE} WHERE created_on >= ? GROUP BY event_name ORDER BY fired DESC LIMIT 500`,
					[since]);

				return { hours, events };
			}
		},

		purge: {
			rest: {
				method: "POST",
				path: "/purge"
			},
			params: { days: { type: "number", convert: true, integer: true, min: 1 } },
			async handler(ctx) {
				await ctx.call("admin.verifyAdmin", { level: "platform" });

				const before = new Date(Date.now() - ctx.params.days * 86400 * 1000).toISOString().slice(0, 19).replace("T", " ");
				const result = await _DB.db_query("logdb", `DELETE FROM ${TABLE} WHERE created_on < ?`, [before]);
				if (!result || result.status === "error") throw new LogiksError("Events could not be deleted", 500, "EVENTS_NOT_DELETED");

				_WORKERS.audit(ctx, "ADMIN_EVENTS_PURGED", "events", `older than ${ctx.params.days} days`);
				return { status: "success", before };
			}
		}
	}
};

// A * in the text is the wildcard, the rest is taken as it is
function like(text) {
	return text.replace(/[\\%_]/g, "\\$&").replace(/\*/g, "%");
}

async function read(sql, values) {
	const result = await _DB.db_query("logdb", sql, values, { flat: true });
	if (!result || result.status === "error") throw new LogiksError("Events could not be read", 500, "EVENTS_NOT_READ");

	return result.results;
}
