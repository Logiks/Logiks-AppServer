"use strict";

// USERS.getUserInfo(..., true) joins several tables. The MySQL driver returns a JOIN with table-prefixed keys
// ("lgks_users.id"); callers (generateUserMap, token refresh) read plain keys. When the keys stayed prefixed,
// a refreshed session had no id/userId/guid and its tokens were issued for "undefined:<time>:web".

global.moment = global.moment || require("moment");
global._ = global._ || require("lodash");
global.CONFIG = global.CONFIG || {};

const USERS = require("../../api/controllers/users");
global.USERS = USERS;

// What the driver returns for the JOIN query (verified against the real appdb with nestTables ".")
const joinedRow = () => ({
	"lgks_privileges.privilege_name": "Administrator",
	"lgks_access.access_name": "Full",
	"lgks_access.scope_sites": "*",
	"lgks_users_group.id": 77,
	"lgks_users_group.guid": "group-guid",
	"lgks_users_group.group_name": "Sales",
	"lgks_users.id": 5,
	"lgks_users.guid": "tenant-1",
	"lgks_users.userid": "alice",
	"lgks_users.name": "Alice",
	"lgks_users.roles": "1,2",
	"lgks_users.pwd": "hash",
	"lgks_users.pwd_salt": "salt",
	"lgks_users.userId": "alice",
	"lgks_users.last_updated": "2026-01-01"
});

describe("USERS.flattenJoinedRow", () => {
	test("removes table prefixes and lets later columns win, like a plain SELECT", () => {
		const flat = USERS.flattenJoinedRow(joinedRow());
		expect(flat.id).toBe(5);                 // lgks_users.* comes after lgks_users_group.*
		expect(flat.guid).toBe("tenant-1");
		expect(flat.group_name).toBe("Sales");
		expect(flat.privilege_name).toBe("Administrator");
		expect(flat.scope_sites).toBe("*");
		expect(flat.userid).toBe("alice");
	});

	test("an empty or missing row gives an empty object", () => {
		expect(USERS.flattenJoinedRow(null)).toEqual({});
		expect(USERS.flattenJoinedRow({})).toEqual({});
	});
});

describe("USERS.getUserInfo(..., true)", () => {
	beforeEach(() => {
		global._DB = {
			db_selectQ: async (dbkey, table) => {
				if (table === "lgks_roles") return { results: [{ name: "admin" }, { name: "sales" }] };
				return { results: [joinedRow()] };
			}
		};
		USERS.getUserScopes = async () => ({ orders: ["read"] });
	});

	test("returns plain keys, so the user has an id, userid, guid and roles", async () => {
		const user = await USERS.getUserInfo("alice", { "lgks_users.guid": "tenant-1" }, true);
		expect(user.id).toBe(5);
		expect(user.userid).toBe("alice");
		expect(user.guid).toBe("tenant-1");
		expect(user.roles_list).toEqual(["admin", "sales"]);
		expect(user.scopes).toEqual({ orders: ["read"] });
		expect(user.privilege_name).toBe("Administrator");
	});

	test("the password hash and salt are never returned", async () => {
		const user = await USERS.getUserInfo("alice", {}, true);
		expect(user).not.toHaveProperty("pwd");
		expect(user).not.toHaveProperty("pwd_salt");
	});
});
