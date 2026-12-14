"use strict";

// admin.files, admin.apps and admin.media work on files of the gateway (misc/ and public/media/),
// SAFEPATH keeps every path inside its folder, and application.service forgets cached files when told.

const fs = require("fs");
const path = require("path");
const { startCluster, as, errorOf } = require("./helpers/adminCluster");

describe("SAFEPATH.resolve", () => {
	const SAFEPATH = require("../../api/helpers/admin/safepath");
	const base = fs.mkdtempSync(path.join(require("os").tmpdir(), "safepath-"));
	fs.mkdirSync(path.join(base, "real"));
	fs.symlinkSync("/etc", path.join(base, "link"));

	afterAll(() => fs.rmSync(base, { recursive: true, force: true }));

	test("a file inside the folder resolves, also when it does not exist yet", () => {
		expect(SAFEPATH.resolve(base, "a/b.json")).toBe(path.join(base, "a/b.json"));
	});

	test.each([
		["leaving the folder", "../x"],
		["any .. segment, even when it stays inside", "a/../real/c.json"],
		["leaving it in the middle", "a/../../x"],
		["an absolute path", "/etc/passwd"],
		["a hidden file", ".env"],
		["a hidden folder", "a/.git/config"],
		["node_modules", "node_modules/x"],
		["a null byte", "a\0b"],
		["an empty name", ""],
		["a symbolic link", "link/passwd"]
	])("refuses %s", (_label, file) => {
		expect(SAFEPATH.resolve(base, file)).toBeNull();
	});

	test("the folder itself is not a file", () => {
		expect(SAFEPATH.resolve(base, ".")).toBeNull();
	});
});

describe("admin.files, admin.apps and admin.media", () => {
	let cluster, root;

	beforeAll(async () => {
		cluster = await startCluster({ services: ["files", "apps", "media"], gateways: ["gateway-test-1", "gateway-test-2"] });
		root = cluster.root;
		fs.mkdirSync(path.join(root, "misc/apps/demo/pages"), { recursive: true });
		fs.mkdirSync(path.join(root, "misc/apps/other"), { recursive: true });
		fs.mkdirSync(path.join(root, "misc/automators"), { recursive: true });
		fs.writeFileSync(path.join(root, "misc/apps/demo/pages/a.json"), '{"v":1}');
		global.__apps = [{ appid: "demo", name: "Demo", vers: 1, env: "beta", theme: "indigo", access: "private", secretish: "x" }];
	});
	afterAll(async () => {
		delete global.__apps;
		await cluster.stop();
	});

	const call = (action, params, who = "platform") => cluster.gateway.call(action, params, as(who));

	describe("admin.files", () => {
		test("a tenant admin works on their own app only, and not on themes or automators", async () => {
			expect((await call("admin.files.tree", { area: "apps" }, "tenant")).app).toBe("demo");
			expect(await errorOf(call("admin.files.tree", { area: "apps", app: "other" }, "tenant"))).toBe("FORBIDDEN_APP");
			expect(await errorOf(call("admin.files.tree", { area: "themes" }, "tenant"))).toBe("FORBIDDEN_PLATFORM_ADMIN_ONLY");
			expect(await errorOf(call("admin.files.tree", { area: "apps" }, "plain"))).toBe("FORBIDDEN_ADMIN_ONLY");
		});

		test("every change keeps the old version, and a revert can itself be reverted", async () => {
			const file = { area: "apps", file: "pages/a.json" };

			await call("admin.files.putFile", { ...file, content: '{"v":2}' }, "tenant");
			await call("admin.files.putFile", { ...file, content: '{"v":3}' }, "tenant");

			const { versions } = await call("admin.files.versions", file, "tenant");
			expect(versions).toHaveLength(2);

			await call("admin.files.revertFile", { ...file, version: versions[1].version }, "tenant");
			expect((await call("admin.files.getFile", file, "tenant")).content).toBe('{"v":1}');
			expect((await call("admin.files.versions", file, "tenant")).versions).toHaveLength(3);
		});

		test("a deleted file keeps its versions", async () => {
			const file = { area: "apps", file: "pages/b.json" };
			await call("admin.files.putFile", { ...file, content: "{}" }, "tenant");
			await call("admin.files.putFile", { ...file, content: "[]" }, "tenant");
			await call("admin.files.deleteFile", file, "tenant");

			expect(fs.existsSync(path.join(root, "misc/apps/demo/pages/b.json"))).toBe(false);
			expect((await call("admin.files.versions", file, "tenant")).versions.length).toBeGreaterThan(0);
		});

		test("paths leaving the folder and hidden files are refused", async () => {
			for (const file of ["../../automators/x.js", ".env", "/etc/passwd"]) {
				expect(await errorOf(call("admin.files.getFile", { area: "apps", file }, "tenant"))).toBe("INVALID_PATH");
			}
		});

		test("nothing is written unless ENABLE_FILE_EDIT is true", async () => {
			process.env.ENABLE_FILE_EDIT = "false";
			expect(await errorOf(call("admin.files.putFile", { area: "automators", file: "x.js", content: "//" }))).toBe("FILE_EDIT_DISABLED");
			process.env.ENABLE_FILE_EDIT = "true";
		});

		test("webhelpers and automators say the server must restart", async () => {
			const saved = await call("admin.files.putFile", { area: "automators", file: "job.js", content: "//" });
			expect(saved.restartRequired).toBe(true);
		});

		test("saving a file tells all gateways with admin.files.changed", async () => {
			const heard = [];
			cluster.gateways.forEach(b => b.createService({ name: `listener-${b.nodeID}`, events: { "admin.files.changed": ctx => heard.push(ctx.params) } }));
			await cluster.gateway.waitForServices([`listener-gateway-test-2`], 5000);

			await call("admin.files.putFile", { area: "apps", file: "pages/c.json", content: "{}" }, "tenant");
			for (let i = 0; i < 50 && heard.length < 2; i++) await new Promise(resolve => setTimeout(resolve, 50));

			expect(heard).toHaveLength(2);
			expect(heard.every(h => h.area === "apps" && h.app === "demo" && h.file === "pages/c.json")).toBe(true);
		});

		// syncFiles runs in the background: start it, then wait until the status says it is over
		const sync = async (params, who = "platform") => {
			const started = await call("admin.files.syncFiles", params, who);
			expect(started.state).toBe("running");
			for (let i = 0; i < 100; i++) {
				const status = await call("admin.files.syncStatus", {});
				if (status.state !== "running") return status;
				await new Promise(resolve => setTimeout(resolve, 50));
			}
			throw new Error("sync did not finish");
		};

		test("syncFiles runs in the background and compares the files of two gateways", async () => {
			// both test gateways share one folder, so every file is already the same
			const result = await sync({ area: "automators", from: "gateway-test-1", to: "gateway-test-2" });
			expect(result).toMatchObject({ state: "done", copied: [], deleted: [] });
			expect(result.skipped).toContain("job.js");
			expect(result.done).toBe(result.total);

			expect((await sync({ area: "automators", file: "job.js", from: "gateway-test-2", to: "gateway-test-1" })).skipped).toEqual(["job.js"]);

			// with deleteMissing, files which only the other gateway has would be deleted: here there are none
			expect((await sync({ area: "automators", from: "gateway-test-1", to: "gateway-test-2", deleteMissing: true })).deleted).toEqual([]);

			expect((await sync({ area: "automators", file: "missing.js", from: "gateway-test-1", to: "gateway-test-2" })).failed).toHaveLength(1);
		});

		test("a sync whose gateway died shows as stalled, and its lock expires", async () => {
			await _CACHE.storeDataEx("admin:files:sync:status", { state: "running" }, 60);
			expect((await call("admin.files.syncStatus", {})).state).toBe("stalled");

			await _CACHE.storeDataEx("admin:files:sync:lock", { by: "x" }, 60);
			expect((await call("admin.files.syncStatus", {})).state).toBe("running");
			await _CACHE.deleteKey("admin:files:sync:lock");
			await _CACHE.deleteKey("admin:files:sync:status");
		});

		test("only one sync at a time, and only for platform admins", async () => {
			await _CACHE.storeDataEx("admin:files:sync:lock", { by: "x" }, 60);
			expect(await errorOf(call("admin.files.syncFiles", { area: "automators", from: "gateway-test-1", to: "gateway-test-2" }))).toBe("SYNC_IN_PROGRESS");
			await _CACHE.deleteKey("admin:files:sync:lock");

			expect(await errorOf(call("admin.files.syncFiles", { area: "automators", from: "gateway-test-1", to: "gateway-test-1" }))).toBe("SAME_GATEWAY");
			expect(await errorOf(call("admin.files.syncFiles", { area: "apps", app: "demo", from: "gateway-test-1", to: "gateway-test-2" }, "tenant"))).toBe("FORBIDDEN_PLATFORM_ADMIN_ONLY");
			expect(await errorOf(call("admin.files.syncStatus", {}, "tenant"))).toBe("FORBIDDEN_PLATFORM_ADMIN_ONLY");
		});

		test("the work can be done on another gateway, and an unknown gateway is refused", async () => {
			const tree = await call("admin.files.tree", { area: "automators", nodeId: "gateway-test-2" });
			expect(tree.files.map(f => f.name)).toContain("job.js");

			expect(await errorOf(call("admin.files.tree", { area: "automators", nodeId: "gateway-zzz" }))).toBe("GATEWAY_NOT_FOUND");
			expect(await errorOf(call("admin.files.tree", { area: "automators", nodeId: "worker-test-1" }))).toBe("GATEWAY_NOT_FOUND");
		});
	});

	describe("application.service forgets cached files", () => {
		test("a change to an app tells the navigator to forget its menus, a theme change does not", () => {
			// the service is loaded without its gateway dependencies, only its event handler is used
			global.NAVIGATOR = { clearCache: jest.fn() };
			const application = require("../../api/services/application.service");

			application.events["admin.files.changed"]({ params: { area: "apps", app: "demo", file: "pages/a.json" } });
			expect(NAVIGATOR.clearCache).toHaveBeenCalledWith("demo");

			application.events["admin.files.changed"]({ params: { area: "themes", file: "indigo/style.css" } });
			expect(NAVIGATOR.clearCache).toHaveBeenCalledTimes(1);
		});
	});

	describe("admin.apps", () => {
		test("a tenant admin sees only their app and only the plain facts of it", async () => {
			const list = await call("admin.apps.list", {}, "tenant");
			expect(list).toHaveLength(1);
			expect(list[0]).toMatchObject({ appid: "demo", registered: true, hasFolder: true });

			const info = await call("admin.apps.info", { appid: "demo" }, "tenant");
			expect(info).not.toHaveProperty("entry");
			expect(await errorOf(call("admin.apps.info", { appid: "other" }, "tenant"))).toBe("FORBIDDEN_APP");
		});

		test("a platform admin sees every app, with the whole registry entry", async () => {
			const list = await call("admin.apps.list", {});
			expect(list.map(a => a.appid)).toEqual(expect.arrayContaining(["demo", "other"]));
			expect((await call("admin.apps.info", { appid: "demo" })).entry.secretish).toBe("x");
		});

		test("create, delete and restore, and an app in applications.json cannot be deleted", async () => {
			await call("admin.apps.create", { appid: "fresh" });
			expect(fs.existsSync(path.join(root, "misc/apps/fresh/pages"))).toBe(true);
			expect(await errorOf(call("admin.apps.create", { appid: "fresh" }))).toBe("APP_EXISTS");
			expect(await errorOf(call("admin.apps.create", { appid: "../evil" }))).toBe("INVALID_APP");

			expect(await errorOf(call("admin.apps.delete", { appid: "demo" }))).toBe("APP_IN_USE");

			const { deleted } = await call("admin.apps.delete", { appid: "fresh" });
			expect(fs.existsSync(path.join(root, "misc/apps/fresh"))).toBe(false);
			expect((await call("admin.apps.deleted", {})).apps[0]).toMatchObject({ deleted, appid: "fresh" });

			await call("admin.apps.restore", { deleted, to: "fresh2" });
			expect(fs.existsSync(path.join(root, "misc/apps/fresh2/pages"))).toBe(true);
		});

		test("register and unregister change applications.json", async () => {
			await call("admin.apps.register", { appid: "other", entry: { name: "Other", appid: "ignored" } });
			expect(global.__apps.find(a => a.appid === "other").name).toBe("Other");
			expect(await errorOf(call("admin.apps.register", { appid: "nofolder", entry: {} }))).toBe("APP_NOT_FOUND");

			await call("admin.apps.unregister", { appid: "other" });
			expect(global.__apps.some(a => a.appid === "other")).toBe(false);
			expect(await errorOf(call("admin.apps.unregister", { appid: "other" }))).toBe("APP_NOT_REGISTERED");
			expect(await errorOf(call("admin.apps.register", { appid: "other", entry: {} }, "tenant"))).toBe("FORBIDDEN_PLATFORM_ADMIN_ONLY");
		});

		test("register refuses a bad entry", async () => {
			expect(await errorOf(call("admin.apps.register", { appid: "other", entry: { name: 5 } }))).toBe("INVALID_APP_ENTRY");
			expect(await errorOf(call("admin.apps.register", { appid: "other", entry: { vers: "x" } }))).toBe("INVALID_APP_ENTRY");
			expect(await errorOf(call("admin.apps.register", { appid: "other", entry: { name: "x".repeat(60000) } }))).toBe("INVALID_APP_ENTRY");
		});

		test("domains are added, listed and removed, and the gateways forget their cached domains", async () => {
			const heard = [];
			cluster.gateways.forEach(b => b.createService({ name: `domains-${b.nodeID}`, events: { "admin.domains.changed": ctx => heard.push(ctx.params) } }));
			await cluster.gateway.waitForServices(["domains-gateway-test-2"], 5000);

			await call("admin.apps.addDomain", { host: "Demo.Example.com", appid: "demo" });
			expect((await call("admin.apps.domains", { appid: "demo" })).domains.map(d => d.domain_host)).toEqual(["demo.example.com"]);
			expect(await errorOf(call("admin.apps.addDomain", { host: "demo.example.com", appid: "demo" }))).toBe("DOMAIN_EXISTS");
			expect(await errorOf(call("admin.apps.addDomain", { host: "bad host!", appid: "demo" }))).toBe("INVALID_DOMAIN");
			expect(await errorOf(call("admin.apps.addDomain", { host: "x.com", appid: "demo" }, "tenant"))).toBe("FORBIDDEN_PLATFORM_ADMIN_ONLY");

			// a tenant admin sees the domains of their own app, not of others, and cannot change them
			await call("admin.apps.addDomain", { host: "other.example.com", appid: "other" });
			expect((await call("admin.apps.domains", { appid: "other" }, "tenant")).domains.map(d => d.appid)).toEqual(["demo"]);
			expect(await errorOf(call("admin.apps.domains", {}, "plain"))).toBe("FORBIDDEN_ADMIN_ONLY");
			await call("admin.apps.removeDomain", { host: "other.example.com" });

			await call("admin.apps.removeDomain", { host: "demo.example.com" });
			expect((await call("admin.apps.domains", {})).domains).toEqual([]);
			for (let i = 0; i < 50 && heard.length < 8; i++) await new Promise(resolve => setTimeout(resolve, 50));
			expect(heard.length).toBe(8);
		});

		test("only platform admins create or delete", async () => {
			expect(await errorOf(call("admin.apps.create", { appid: "x1" }, "tenant"))).toBe("FORBIDDEN_PLATFORM_ADMIN_ONLY");
			expect(await errorOf(call("admin.apps.delete", { appid: "other" }, "tenant"))).toBe("FORBIDDEN_PLATFORM_ADMIN_ONLY");
		});
	});

	describe("admin.media", () => {
		const png = Buffer.from("not really a png").toString("base64");

		test("upload cleans the name, refuses types which can run, and does not overwrite by accident", async () => {
			const saved = await call("admin.media.upload", { folder: "logos", name: "My Logo (1).PNG", content: png });
			expect(saved.file).toBe("logos/My_Logo_1.png");
			expect(fs.existsSync(path.join(root, "public/media/logos/My_Logo_1.png"))).toBe(true);

			expect(await errorOf(call("admin.media.upload", { name: "shell.php", content: png }))).toBe("FILE_TYPE_NOT_ALLOWED");
			expect(await errorOf(call("admin.media.upload", { folder: "logos", name: "My Logo (1).PNG", content: png }))).toBe("FILE_EXISTS");
			await call("admin.media.upload", { folder: "logos", name: "My Logo (1).PNG", content: png, overwrite: true });
		});

		test("both kinds of admin can list and preview, only platform admins change", async () => {
			const list = await call("admin.media.list", { folder: "logos" }, "tenant");
			expect(list.items[0]).toMatchObject({ name: "My_Logo_1.png", url: "/media/logos/My_Logo_1.png" });

			const preview = await call("admin.media.preview", { file: "logos/My_Logo_1.png" }, "tenant");
			expect(preview).toMatchObject({ contentType: "image/png", encoding: "base64" });

			expect(await errorOf(call("admin.media.upload", { name: "a.png", content: png }, "tenant"))).toBe("FORBIDDEN_PLATFORM_ADMIN_ONLY");
			expect(await errorOf(call("admin.media.delete", { file: "logos/My_Logo_1.png" }, "tenant"))).toBe("FORBIDDEN_PLATFORM_ADMIN_ONLY");
		});

		test("a path leaving public/media is refused", async () => {
			expect(await errorOf(call("admin.media.preview", { file: "../../config.json" }))).toBe("INVALID_PATH");
			expect(await errorOf(call("admin.media.list", { folder: "../.." }))).toBe("INVALID_PATH");
		});

		test("delete moves the file to temp/media instead of erasing it", async () => {
			await call("admin.media.delete", { file: "logos/My_Logo_1.png" });
			expect(fs.existsSync(path.join(root, "public/media/logos/My_Logo_1.png"))).toBe(false);

			const trashed = fs.readdirSync(path.join(root, "temp/media"));
			expect(fs.existsSync(path.join(root, "temp/media", trashed[trashed.length - 1], "logos/My_Logo_1.png"))).toBe(true);
		});
	});
});
