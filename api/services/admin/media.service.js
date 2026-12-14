// Media files of this AppServer, the folder public/media/ (logos, images and other assets of the apps).
// The files are served as /media/<path>.
//
//   list, preview     tenant admins and platform admins
//   upload, delete    platform admins only, because the folder is shared by all apps
//
// A deleted file is not erased, it is moved to temp/media/<time>/ .
// File names are cleaned, and file types which can run on a browser or server (see UPLOADS.isBlockedExtension) are refused.
// Content is sent as base64 text, so a file can be at most 10 MB.
//
// Each gateway has its own public/ folder, so send nodeId to work on a particular gateway.
// Changing needs ENABLE_FILE_EDIT=true in the .env of the gateway.

"use strict";

const fs = require("fs");
const path = require("path");
const SAFEPATH = require("../../helpers/admin/safepath");
const mime = require("mime-types");

const MAX_FILE_BYTES = 10 * 1024 * 1024;

const NODE = { nodeId: { type: "string", optional: true } };

module.exports = {
	name: "admin.media",

	actions: {
		// Files and folders inside one folder
		list: {
			rest: {
				method: "GET",
				path: "/"
			},
			params: { ...NODE, folder: { type: "string", optional: true } },
			async handler(ctx) {
				await ctx.call("admin.verifyAdmin", { level: "tenant" });

				return await _WORKERS.onGateway(ctx, () => {
					const dir = folderPath(ctx.params.folder);
					if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) return { folder: relative(dir), items: [] };

					const items = fs.readdirSync(dir, { withFileTypes: true })
						.filter(e => !e.name.startsWith(".") && (e.isFile() || e.isDirectory()))
						.sort((a, b) => b.isDirectory() - a.isDirectory() || a.name.localeCompare(b.name))
						.map(e => {
							const file = relative(path.join(dir, e.name));
							if (e.isDirectory()) return { name: e.name, path: file, type: "folder" };

							const { size, mtime } = fs.statSync(path.join(dir, e.name));
							return { name: e.name, path: file, type: "file", size, modified: mtime.toISOString(), url: `/media/${file}` };
						});

					return { folder: relative(dir), items };
				});
			}
		},

		// The content of one file, as base64
		preview: {
			rest: {
				method: "GET",
				path: "/preview"
			},
			params: { ...NODE, file: "string" },
			async handler(ctx) {
				await ctx.call("admin.verifyAdmin", { level: "tenant" });

				return await _WORKERS.onGateway(ctx, () => {
					const target = filePath(ctx.params.file);
					assertFile(target);

					if (fs.statSync(target).size > MAX_FILE_BYTES) {
						throw new LogiksError("File is too large", 413, "FILE_TOO_LARGE");
					}

					return {
						file: relative(target),
						contentType: mime.lookup(target) || "application/octet-stream",
						size: fs.statSync(target).size,
						encoding: "base64",
						content: fs.readFileSync(target, "base64")
					};
				});
			}
		},

		upload: {
			rest: {
				method: "POST",
				path: "/upload"
			},
			params: {
				...NODE,
				folder: { type: "string", optional: true },
				name: "string",
				content: "string",
				overwrite: { type: "boolean", optional: true }
			},
			async handler(ctx) {
				await ctx.call("admin.verifyAdmin", { level: "platform" });

				return await _WORKERS.onGateway(ctx, () => {
					assertEditable();

					const name = UPLOADS.sanitizeFileName(ctx.params.name);
					if (UPLOADS.isBlockedExtension(name)) throw new LogiksError("File type not allowed", 400, "FILE_TYPE_NOT_ALLOWED");

					const content = Buffer.from(ctx.params.content, "base64");
					if (content.length > MAX_FILE_BYTES) throw new LogiksError("File is too large", 413, "FILE_TOO_LARGE");

					const target = path.join(folderPath(ctx.params.folder), name);
					if (fs.existsSync(target) && !ctx.params.overwrite) {
						throw new LogiksError("A file with this name already exists", 409, "FILE_EXISTS");
					}
					if (SAFEPATH.resolve(mediaRoot(), relative(target)) === null) {
						throw new LogiksError("Invalid file path", 400, "INVALID_PATH");
					}

					fs.mkdirSync(path.dirname(target), { recursive: true });
					if (fs.existsSync(target)) moveToTrash(target);
					fs.writeFileSync(target, content);

					_WORKERS.audit(ctx, "ADMIN_MEDIA_SAVED", "media", relative(target));
					return { status: "success", file: relative(target), url: `/media/${relative(target)}` };
				});
			}
		},

		delete: {
			rest: {
				method: "POST",
				path: "/delete"
			},
			params: { ...NODE, file: "string" },
			async handler(ctx) {
				await ctx.call("admin.verifyAdmin", { level: "platform" });

				return await _WORKERS.onGateway(ctx, () => {
					assertEditable();

					const target = filePath(ctx.params.file);
					assertFile(target);
					moveToTrash(target);

					_WORKERS.audit(ctx, "ADMIN_MEDIA_DELETED", "media", relative(target));
					return { status: "success", file: relative(target) };
				});
			}
		}
	}
};

// ---------------------------------------------------------------------------

function mediaRoot() {
	return path.join(CONFIG.ROOT_PATH, "public", "media");
}

// The folder asked for, "" or leaving it out is the media folder itself
function folderPath(folder) {
	if (!folder) return mediaRoot();

	const dir = SAFEPATH.resolve(mediaRoot(), folder);
	if (!dir) throw new LogiksError("Invalid folder", 400, "INVALID_PATH", { folder });
	return dir;
}

function filePath(file) {
	const target = SAFEPATH.resolve(mediaRoot(), file);
	if (!target) throw new LogiksError("Invalid file path", 400, "INVALID_PATH", { file });
	return target;
}

function relative(target) {
	return SAFEPATH.relative(mediaRoot(), target);
}

function assertFile(target) {
	if (!fs.existsSync(target) || !fs.statSync(target).isFile()) {
		throw new LogiksError("File not found", 404, "FILE_NOT_FOUND");
	}
}

function assertEditable() {
	if (process.env.ENABLE_FILE_EDIT !== "true") {
		throw new LogiksError("File editing is disabled on this server", 403, "FILE_EDIT_DISABLED");
	}
}

// temp/media/<time>/<path of the file>
function moveToTrash(target) {
	const trashed = path.join(CONFIG.ROOT_PATH, "temp", "media", String(Date.now()), relative(target));

	fs.mkdirSync(path.dirname(trashed), { recursive: true });
	fs.renameSync(target, trashed);
}
