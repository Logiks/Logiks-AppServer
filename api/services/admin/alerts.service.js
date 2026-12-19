// Alerts on the health of the cluster. The monitor (admin.monitor) takes a sample every minute and checks it
// against these rules: CPU, RAM and heap of each node, the share of requests which failed with 5xx, and nodes
// which did not answer, and buffered writes the database refused. Platform admins only.
//
//   list     the rules, the alerts which are active now, and what was raised or cleared lately
//   rules    changes the threshold of a rule, or switches it on or off (kept in Redis, so all gateways use it)
//
// When an alert is raised or cleared, the cluster gets the event admin.alert.raised or admin.alert.cleared,
// and a raised alert is written to the audit log. Listen to the events to send mail, chat or push messages.
// It is announced once, when it starts, not every minute it lasts.

"use strict";

const METRICS = ["cpu", "ram", "heap", "errorRate", "unreachable", "bufferFailed"];

module.exports = {
	name: "admin.alerts",

	actions: {
		list: {
			rest: {
				method: "GET",
				path: "/"
			},
			params: { limit: { type: "number", optional: true, convert: true, integer: true, min: 1, max: 200 } },
			async handler(ctx) {
				await ctx.call("admin.verifyAdmin", { level: "platform" });

				return {
					rules: await ctx.call("admin.monitor.rules"),
					active: await ctx.call("admin.monitor.active"),
					recent: await ctx.call("admin.monitor.alertLog", { limit: ctx.params.limit })
				};
			}
		},

		rules: {
			rest: {
				method: "POST",
				path: "/rules"
			},
			params: {
				metric: { type: "enum", values: METRICS },
				threshold: { type: "number", convert: true, min: 0, optional: true },
				enabled: { type: "boolean", convert: true, optional: true },
				severity: { type: "enum", values: ["info", "warning", "critical"], optional: true }
			},
			async handler(ctx) {
				await ctx.call("admin.verifyAdmin", { level: "platform" });

				const { metric, ...change } = ctx.params;
				Object.keys(change).forEach(k => change[k] === undefined && delete change[k]);
				if (!Object.keys(change).length) throw new LogiksError("Nothing to change", 400, "NOTHING_TO_UPDATE");
				if (["cpu", "ram", "heap", "errorRate"].includes(metric) && change.threshold > 100) {
					throw new LogiksError("A percent cannot be over 100", 400, "INVALID_THRESHOLD");
				}

				const rules = await ctx.call("admin.monitor.setRules", { changes: { [metric]: change } });
				_WORKERS.audit(ctx, "ADMIN_ALERT_RULE", "alerts", metric, change);

				return { status: "success", rules };
			}
		}
	}
};
