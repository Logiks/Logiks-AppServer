// The audit trail: who changed what. Reads the logdb tables which the logs service writes.
//
//   list      type "audit" (log_audit, changes made through the admin layer and by plugins that emit logs.audit)
//             or "activity" (log_activities, data changes recorded by dbops). Newest first.
//   verify    recomputes the SHA-1 of the before/after state of audit rows and says which rows do not match
//             what was stored, i.e. were edited after they were written.
//
// A tenant admin sees the rows of their own app. A platform admin sees all, and can filter by appid.

"use strict";

const MAX_LIMIT = 500;

const TYPES = {
	audit: {
		table: "log_audit",
		columns: "id, appid, nature, actor_role, entity_type, entity_id, before_state, after_state, trace_id, created_on, created_by",
		fields: { nature: "nature", entity: "entity_type", entityId: "entity_id" },
		hash: "(before_hash <> sha1(before_state) OR after_hash <> sha1(after_state))"
	},
	activity: {
		table: "log_activities",
		columns: "id, appid, ref_src, ref_id, subject, category, subcategory, message, status, pre_data, post_data, trace_id, created_on, created_by",
		fields: { nature: "category", entity: "ref_src", entityId: "ref_id" },
		hash: "(pre_hash <> sha1(pre_data) OR post_hash <> sha1(post_data))"
	}
};

async function read(sql, values) {
	const result = await _DB.db_query("logdb", sql, values, { flat: true });
	if (!result || result.status === "error") throw new LogiksError("The audit log could not be read", 500, "AUDIT_NOT_READ");
	return result.results;
}

// WHERE part from the filters. A tenant admin is always limited to their own app.
function filters(ctx, type) {
	const p = ctx.params;
	const where = [], values = [];
	const add = (condition, value) => { where.push(condition); values.push(value); };

	if (ctx.locals.level === "tenant") add("appid = ?", ctx.meta.appInfo?.appid);
	else if (p.appid) add("appid = ?", p.appid);

	if (p.nature) add(`${type.fields.nature} = ?`, p.nature);
	if (p.entity) add(`${type.fields.entity} = ?`, p.entity);
	if (p.entityId) add(`${type.fields.entityId} = ?`, p.entityId);
	if (p.user) add("created_by = ?", p.user);
	if (p.since) add("created_on >= ?", p.since);
	if (p.until) add("created_on <= ?", p.until);

	return { clause: where.length ? " WHERE " + where.join(" AND ") : "", values };
}

const PARAMS = {
	type: { type: "enum", values: Object.keys(TYPES), optional: true },
	appid: { type: "string", optional: true },
	nature: { type: "string", optional: true },
	entity: { type: "string", optional: true },
	entityId: { type: "string", optional: true },
	user: { type: "string", optional: true },
	since: { type: "string", optional: true },
	until: { type: "string", optional: true }
};

module.exports = {
	name: "admin.audit",

	actions: {
		list: {
			rest: {
				method: "GET",
				path: "/"
			},
			params: {
				...PARAMS,
				limit: { type: "number", optional: true, convert: true, integer: true, min: 1 },
				offset: { type: "number", optional: true, convert: true, integer: true, min: 0 }
			},
			async handler(ctx) {
				ctx.locals.level = await ctx.call("admin.verifyAdmin", { level: "tenant" });

				const type = TYPES[ctx.params.type || "audit"];
				const { clause, values } = filters(ctx, type);
				const limit = Math.min(ctx.params.limit || 100, MAX_LIMIT);

				const rows = await read(
					`SELECT ${type.columns} FROM ${type.table}${clause} ORDER BY id DESC LIMIT ${limit} OFFSET ${ctx.params.offset || 0}`, values);

				return { type: ctx.params.type || "audit", rows };
			}
		},

		verify: {
			rest: {
				method: "GET",
				path: "/verify"
			},
			params: PARAMS,
			async handler(ctx) {
				ctx.locals.level = await ctx.call("admin.verifyAdmin", { level: "tenant" });

				const name = ctx.params.type || "audit";
				const type = TYPES[name];
				const { clause, values } = filters(ctx, type);

				// Rows whose hash was never written (the logs service writes it right after the insert) are not counted as changed
				const checked = await read(`SELECT COUNT(*) AS n FROM ${type.table}${clause}`, values);
				const joiner = clause ? " AND " : " WHERE ";
				const changed = await read(
					`SELECT id, appid, created_on, created_by FROM ${type.table}${clause}${joiner}${type.hash} ORDER BY id DESC LIMIT ${MAX_LIMIT}`, values);

				return {
					type: name,
					checked: checked[0]?.n || 0,
					changed: changed.length,
					intact: changed.length === 0,
					rows: changed
				};
			}
		}
	}
};
