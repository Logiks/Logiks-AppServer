// Safe file paths for the admin file services (admin.files, admin.apps, admin.media).
// Lives in helpers/admin, so it is not a global: the admin services require it explicitly.

"use strict";

const path = require("path");
const fs = require("fs");

module.exports = {

	// Full path of a file inside baseDir, or null if the request is not safe:
	// a path leaving baseDir, an absolute path, a hidden file (such as .env), node_modules, or a symbolic link
	resolve: function(baseDir, file) {
		if (typeof file !== "string" || file.length === 0 || file.includes("\0") || path.isAbsolute(file)) return null;

		const parts = file.split(/[\/\\]/);
		if (parts.some(part => part.startsWith(".") || part === "node_modules")) return null;

		const target = path.resolve(baseDir, file);
		if (!target.startsWith(path.resolve(baseDir) + path.sep)) return null;

		return hasLink(baseDir, target) ? null : target;
	},

	// The path of target relative to baseDir, always with "/"
	relative: function(baseDir, target) {
		return path.relative(baseDir, target).split(path.sep).join("/");
	}
};

// A symbolic link could point anywhere on the server
function hasLink(base, target) {
	let current = base;

	return path.relative(base, target).split(path.sep).some(part => {
		current = path.join(current, part);
		try {
			return fs.lstatSync(current).isSymbolicLink();
		} catch (e) {
			return false;   // does not exist yet
		}
	});
}
