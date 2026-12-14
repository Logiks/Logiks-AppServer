// Files of this AppServer under misc/ : apps, themes, webhelpers and automators.
// (The files of plugins live on the workers, see admin.plugins.)
//
//   apps        misc/apps/<app>/   tenant admin (own app only) or platform admin
//   themes      misc/themes/       platform admin
//   webhelpers  misc/webhelpers/   platform admin
//   automators  misc/automators/   platform admin
//
// Webhelpers and automators are code the server runs, so only platform admins can change them.
//
// Versions: before a file is changed or deleted, a copy goes to temp/files/<area>/<app>/<file>/<version>.
// The newest 20 are kept, and any of them can be brought back with revertFile.
//
// Cluster: these files belong to one gateway, and with several gateway servers each has its own copy.
// Send nodeId to work on a particular gateway, leave it out to work on the one serving the request.
//
// Writing needs ENABLE_FILE_EDIT=true in the .env of the gateway, the same switch the workers use.
//
// Cache: after every change the event admin.files.changed goes to all gateways, and application.service
// forgets the cached theme, pages and menus of what changed. Browsers may still keep what they were sent.
//
// syncFiles copies files from one gateway to another, in the background (syncStatus shows the progress).

"use strict";

const fs = require("fs");
const path = require("path");
const SAFEPATH = require("../../helpers/admin/safepath");

const MAX_FILE_BYTES = 5 * 1024 * 1024;
const MAX_VERSIONS = 20;
const MAX_SYNC_FILES = 10000;
const SYNC_LOCK = "admin:files:sync:lock";
const SYNC_STATUS = "admin:files:sync:status";
const SYNC_LOCK_SECONDS = 120;   // renewed while the sync runs, so a gateway which dies frees it within minutes

const AREAS = ["apps", "themes", "webhelpers", "automators"];
const TENANT_AREAS = ["apps"];
const READ_ON_START = ["webhelpers", "automators"];   // the server reads these only when it starts

const APP_NAME = /^[A-Za-z0-9][A-Za-z0-9_-]*$/;

const WHERE = {
	nodeId: { type: "string", optional: true },
	area: { type: "enum", values: AREAS },
	app: { type: "string", optional: true }           // for area "apps": the app folder. Tenant admins always get their own.
};
const FILE = { ...WHERE, file: "string" };
const ENCODING = { type: "enum", values: ["utf8", "base64"], optional: true };

module.exports = {
	name: "admin.files",

	actions: {
		tree: {
			rest: {
				method: "GET",
				path: "/"
			},
			params: WHERE,
			async handler(ctx) {
				return await run(ctx, (level) => {
					const place = locate(ctx, level, ctx.params);
					return { area: place.area, app: place.owner, files: tree(place.base) };
				});
			}
		},

		getFile: {
			rest: {
				method: "GET",
				path: "/content"
			},
			params: { ...FILE, encoding: ENCODING },
			async handler(ctx) {
				return await run(ctx, (level) => {
					const item = locateFile(ctx, level);
					assertFile(item);

					if (fs.statSync(item.target).size > MAX_FILE_BYTES) {
						throw new LogiksError("File is too large", 413, "FILE_TOO_LARGE");
					}
					const encoding = ctx.params.encoding || "utf8";

					return { file: item.file, encoding, content: fs.readFileSync(item.target, encoding) };
				});
			}
		},

		// Copies files from one gateway to another, so the gateways can be kept alike without git or shared storage.
		// One file when file is given, otherwise everything of the area (or app). Files which are already the same
		// are skipped. With deleteMissing (whole area or app only) the files which only the target has are deleted
		// there, their old content stays in the versions.
		// It runs in the background, one sync at a time in the cluster: the answer is the status at the start,
		// and syncStatus shows the progress.
		syncFiles: {
			rest: {
				method: "POST",
				path: "/sync"
			},
			params: {
				area: { type: "enum", values: AREAS },
				app: { type: "string", optional: true },
				file: { type: "string", optional: true },
				from: "string",
				to: "string",
				deleteMissing: { type: "boolean", optional: true }
			},
			async handler(ctx) {
				await ctx.call("admin.verifyAdmin", { level: "platform" });

				const { area, app, file, from, to } = ctx.params;
				if (from === to) throw new LogiksError("Choose two different gateways", 400, "SAME_GATEWAY");

				const files = file ? [file] : flatten((await ctx.call("admin.files.tree", { area, app, nodeId: from })).files);
				if (files.length > MAX_SYNC_FILES) {
					throw new LogiksError(`Too many files to sync at once (${MAX_SYNC_FILES} at most), sync a part`, 413, "TOO_MANY_FILES");
				}

				const locked = await _CACHE.storeDataEx(SYNC_LOCK, { by: ctx.meta.user.username }, SYNC_LOCK_SECONDS, true);
				if (!locked) throw new LogiksError("A sync is running, wait for it to finish", 409, "SYNC_IN_PROGRESS");

				const status = {
					state: "running", area, app: app || null, from, to,
					total: files.length, done: 0, copied: [], skipped: [], deleted: [], failed: [],
					startedAt: new Date().toISOString(), finishedAt: null
				};
				await _CACHE.storeDataEx(SYNC_STATUS, status, 24 * 3600);
				_WORKERS.audit(ctx, "ADMIN_FILES_SYNC_STARTED", "files", `${area}/${app || ""}: ${from} -> ${to}`, { file, deleteMissing: ctx.params.deleteMissing });

				// No await: the request answers now, the work goes on in the background
				runSync(ctx, files, status);

				return status;
			}
		},

		syncStatus: {
			rest: {
				method: "GET",
				path: "/sync"
			},
			async handler(ctx) {
				await ctx.call("admin.verifyAdmin", { level: "platform" });

				const status = await _CACHE.fetchDataSync(SYNC_STATUS, { state: "none" });

				// Running, but nobody holds the lock any more: the gateway which ran it stopped
				if (status.state === "running" && !(await _CACHE.fetchDataSync(SYNC_LOCK, null))) return { ...status, state: "stalled" };
				return status;
			}
		},

		// Adds a new file, or replaces an existing one
		putFile: {
			rest: {
				method: "POST",
				path: "/upload"
			},
			params: { ...FILE, content: "string", encoding: ENCODING },
			async handler(ctx) {
				return await run(ctx, (level) => {
					assertEditable();

					const item = locateFile(ctx, level);
					const content = Buffer.from(ctx.params.content, ctx.params.encoding || "utf8");

					if (content.length > MAX_FILE_BYTES) {
						throw new LogiksError("File is too large", 413, "FILE_TOO_LARGE");
					}
					if (fs.existsSync(item.target)) assertFile(item);

					const backup = saveVersion(item);
					writeFile(item.target, content);

					return changed(ctx, "SAVED", item, backup);
				});
			}
		},

		deleteFile: {
			rest: {
				method: "POST",
				path: "/delete"
			},
			params: FILE,
			async handler(ctx) {
				return await run(ctx, (level) => {
					assertEditable();

					const item = locateFile(ctx, level);
					assertFile(item);

					const backup = saveVersion(item);
					fs.unlinkSync(item.target);

					return changed(ctx, "DELETED", item, backup);
				});
			}
		},

		// Older versions of a file, newest first. A deleted file still has them.
		versions: {
			rest: {
				method: "GET",
				path: "/versions"
			},
			params: FILE,
			async handler(ctx) {
				return await run(ctx, (level) => {
					const item = locateFile(ctx, level);

					const versions = listVersions(item).map(version => ({
						version,
						date: new Date(Number(version)).toISOString(),
						size: fs.statSync(path.join(item.backups, version)).size
					}));

					return { file: item.file, versions };
				});
			}
		},

		revertFile: {
			rest: {
				method: "POST",
				path: "/revert"
			},
			params: { ...FILE, version: "string" },
			async handler(ctx) {
				return await run(ctx, (level) => {
					assertEditable();

					const item = locateFile(ctx, level);

					if (!listVersions(item).includes(ctx.params.version)) {
						throw new LogiksError("Version not found", 404, "VERSION_NOT_FOUND");
					}
					// Read first, as saving the current file may remove the oldest version
					const content = fs.readFileSync(path.join(item.backups, ctx.params.version));
					const backup = saveVersion(item);   // so that a revert can also be reverted
					writeFile(item.target, content);

					return changed(ctx, "REVERTED", item, backup);
				});
			}
		}
	}
};

// ---------------------------------------------------------------------------
// Who, and on which gateway
// ---------------------------------------------------------------------------

// Checks the caller is an admin, and runs work(level) on the gateway asked for in nodeId
async function run(ctx, work) {
	const level = await ctx.call("admin.verifyAdmin", { level: "tenant" });

	return await _WORKERS.onGateway(ctx, () => work(level));
}

// ---------------------------------------------------------------------------
// Paths
// ---------------------------------------------------------------------------

// Where an area (and for apps, one app) is on disk, and the owner name used for its versions
function locate(ctx, level, params) {
	const area = params.area;

	if (level === "tenant" && !TENANT_AREAS.includes(area)) {
		throw new LogiksError("Platform admin access only", 403, "FORBIDDEN_PLATFORM_ADMIN_ONLY");
	}

	const root = path.join(CONFIG.ROOT_PATH, "misc", area);
	if (area !== "apps") return { area, owner: "", base: root };

	// A tenant admin can only work on the app of the domain they are logged in to
	let app = params.app;
	if (level === "tenant") {
		if (app && app !== ctx.meta.appInfo?.appid) {
			throw new LogiksError("Not allowed for this app", 403, "FORBIDDEN_APP");
		}
		app = ctx.meta.appInfo?.appid;
	}

	if (!app || !APP_NAME.test(app)) throw new LogiksError("A valid app is required", 400, "INVALID_APP");

	const base = path.join(root, app);
	if (!fs.existsSync(base) || !fs.statSync(base).isDirectory()) {
		throw new LogiksError("App not found", 404, "APP_NOT_FOUND", { app });
	}

	return { area, owner: app, base };
}

// Full path of the requested file, and of the folder holding its older versions
function locateFile(ctx, level) {
	const place = locate(ctx, level, ctx.params);
	const target = SAFEPATH.resolve(place.base, ctx.params.file);

	if (!target) throw new LogiksError("Invalid file path", 400, "INVALID_PATH", { file: ctx.params.file });
	const file = SAFEPATH.relative(place.base, target);

	return {
		...place,
		file,
		target,
		backups: path.join(CONFIG.ROOT_PATH, "temp", "files", place.area, place.owner, file)
	};
}

function assertFile(item) {
	if (!fs.existsSync(item.target) || !fs.statSync(item.target).isFile()) {
		throw new LogiksError("File not found", 404, "FILE_NOT_FOUND", { file: item.file });
	}
}

function assertEditable() {
	if (process.env.ENABLE_FILE_EDIT !== "true") {
		throw new LogiksError("File editing is disabled on this server", 403, "FILE_EDIT_DISABLED");
	}
}

// ---------------------------------------------------------------------------
// Files and versions
// ---------------------------------------------------------------------------

// The work of syncFiles. Calls go through the broker with the caller's meta, as the request has finished by now.
async function runSync(ctx, files, status) {
	const { area, app, file, from, to, deleteMissing } = ctx.params;
	const call = (action, params) => ctx.broker.call(action, params, { meta: ctx.meta });
	let savedAt = Date.now();

	try {
		for (const name of files) {
			try {
				const source = await call("admin.files.getFile", { area, app, file: name, encoding: "base64", nodeId: from });
				const same = await call("admin.files.getFile", { area, app, file: name, encoding: "base64", nodeId: to })
					.then(other => other.content === source.content, () => false);

				if (same) {
					status.skipped.push(name);
				} else {
					await call("admin.files.putFile", { area, app, file: name, content: source.content, encoding: "base64", nodeId: to });
					status.copied.push(name);
				}
			} catch (err) {
				status.failed.push({ file: name, error: err.message });
			}

			status.done++;
			if (Date.now() - savedAt > 5000) {
				await _CACHE.storeDataEx(SYNC_STATUS, status, 24 * 3600);
				await _CACHE.extendKey(SYNC_LOCK, SYNC_LOCK_SECONDS);
				savedAt = Date.now();
			}
		}

		// Files which only the other gateway has. The old content stays in its versions.
		if (deleteMissing && !file) {
			const there = flatten((await call("admin.files.tree", { area, app, nodeId: to })).files);

			for (const name of there.filter(n => !files.includes(n))) {
				try {
					await call("admin.files.deleteFile", { area, app, file: name, nodeId: to });
					status.deleted.push(name);
				} catch (err) {
					status.failed.push({ file: name, error: err.message });
				}
			}
		}
		status.state = "done";
	} catch (err) {
		status.state = "failed";
		status.error = err.message;
	}

	status.finishedAt = new Date().toISOString();
	await _CACHE.storeDataEx(SYNC_STATUS, status, 24 * 3600);
	await _CACHE.deleteKey(SYNC_LOCK);
	_WORKERS.audit(ctx, "ADMIN_FILES_SYNCED", "files", `${area}/${app || ""}: ${from} -> ${to}`, {
		state: status.state, copied: status.copied.length, deleted: status.deleted.length, failed: status.failed.length
	});
}

// Paths of all files in a tree
function flatten(nodes) {
	return nodes.flatMap(n => n.type === "folder" ? flatten(n.children) : [n.path]);
}

// Hidden files, node_modules and symbolic links are not listed
function tree(dir, parent = "") {
	if (!fs.existsSync(dir)) return [];

	return fs.readdirSync(dir, { withFileTypes: true })
		.filter(e => !e.name.startsWith(".") && e.name !== "node_modules" && (e.isFile() || e.isDirectory()))
		.sort((a, b) => b.isDirectory() - a.isDirectory() || a.name.localeCompare(b.name))
		.map(e => {
			const full = path.join(dir, e.name);
			const node = { name: e.name, path: parent ? `${parent}/${e.name}` : e.name };

			if (e.isDirectory()) {
				return { ...node, type: "folder", children: tree(full, node.path) };
			}
			const { size, mtime } = fs.statSync(full);
			return { ...node, type: "file", size, modified: mtime.toISOString() };
		});
}

function writeFile(target, content) {
	fs.mkdirSync(path.dirname(target), { recursive: true });
	fs.writeFileSync(target, content);
}

// Version names are the time they were saved
function listVersions(item) {
	if (!fs.existsSync(item.backups)) return [];

	return fs.readdirSync(item.backups, { withFileTypes: true })
		.filter(e => e.isFile() && /^\d+$/.test(e.name))
		.map(e => e.name)
		.sort((a, b) => b - a);
}

// Copies the current file, if any, and returns the version name
function saveVersion(item) {
	if (!fs.existsSync(item.target)) return null;

	// Never earlier than the newest one, even for two changes in the same millisecond
	const version = String(Math.max(Date.now(), Number(listVersions(item)[0] || 0) + 1));

	fs.mkdirSync(item.backups, { recursive: true });
	fs.copyFileSync(item.target, path.join(item.backups, version));

	listVersions(item).slice(MAX_VERSIONS)
		.forEach(old => fs.unlinkSync(path.join(item.backups, old)));

	return version;
}

function changed(ctx, what, item, backup) {
	_WORKERS.audit(ctx, `ADMIN_FILE_${what}`, "files", `${item.area}/${item.owner}/${item.file}`);

	// Every gateway keeps its own cache of themes, pages and menus, so all of them are told
	ctx.broker.broadcast("admin.files.changed", { area: item.area, app: item.owner, file: item.file });

	return {
		status: "success",
		file: item.file,
		backup,
		restartRequired: READ_ON_START.includes(item.area)
	};
}
