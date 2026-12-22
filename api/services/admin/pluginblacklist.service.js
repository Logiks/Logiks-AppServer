// The plugin blacklist: which plugins refuse requests, on every gateway at once. Platform admins only.
//
//   list     the blacklisted plugins, with reason, who and when, and when it ends
//   add      refuse requests to a plugin (optionally for ttlSec seconds only)
//   remove   let the plugin receive requests again
//   check    is one plugin blacklisted
//
// The plugin keeps running on its workers (jobs, tasks and its own calls are not stopped); only calls that pass
// a gateway are refused, see api/lib/pluginblacklist.js. Every change is written to the audit log.

"use strict";

const BLACKLIST = require("../../lib/pluginblacklist");

module.exports = {
	name: "admin.plugins.blacklist",

	events: {
		// Another gateway changed the list: forget the copy
		"pluginblock.changed"() {
			BLACKLIST.invalidate();
		}
	},

	actions: {
		list: {
			rest: { method: "GET", path: "/list" },
			async handler(ctx) {
				await ctx.call("admin.verifyAdmin", { level: "platform" });
				return { plugins: await BLACKLIST.list() };
			}
		},

		check: {
			rest: { method: "GET", path: "/check" },
			params: { plugin: "string" },
			async handler(ctx) {
				await ctx.call("admin.verifyAdmin", { level: "platform" });
				const entry = await BLACKLIST.isBlocked(ctx.params.plugin);
				return { plugin: ctx.params.plugin, blocked: !!entry, entry };
			}
		},

		add: {
			rest: { method: "POST", path: "/add" },
			params: {
				plugin: "string",
				reason: { type: "string", optional: true, max: 300 },
				ttlSec: { type: "number", optional: true, convert: true, integer: true, min: 0, max: 31536000 }
			},
			async handler(ctx) {
				await ctx.call("admin.verifyAdmin", { level: "platform" });

				const entry = await BLACKLIST.add(ctx.params.plugin, {
					reason: ctx.params.reason,
					ttlSec: ctx.params.ttlSec,
					by: ctx.meta.user?.username || "unknown"
				});

				ctx.broadcast("pluginblock.changed", { plugin: ctx.params.plugin });
				_WORKERS.audit(ctx, "admin.plugins.blacklist.add", "plugin", ctx.params.plugin, { reason: entry.reason, expires_at: entry.expires_at });
				return { status: "success", entry };
			}
		},

		remove: {
			rest: { method: "POST", path: "/remove" },
			params: { plugin: "string" },
			async handler(ctx) {
				await ctx.call("admin.verifyAdmin", { level: "platform" });

				const removed = await BLACKLIST.remove(ctx.params.plugin);
				if (!removed) throw new LogiksError("Plugin is not blacklisted", 404, "PLUGIN_NOT_BLACKLISTED", { plugin: ctx.params.plugin });

				ctx.broadcast("pluginblock.changed", { plugin: ctx.params.plugin });
				_WORKERS.audit(ctx, "admin.plugins.blacklist.remove", "plugin", ctx.params.plugin, {});
				return { status: "success", plugin: ctx.params.plugin };
			}
		}
	}
};
