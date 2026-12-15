"use strict";

// api/services/**/*.service.js files are required directly (not through the
// real app bootstrap in index.js), so the handful of bare globals they touch
// at module-eval time - not inside a handler - need to exist first. This is
// the minimal subset (found by actually requiring every service file and
// following the ReferenceErrors) rather than replicating all of index.js:
// real DB/cache/transporter connections are intentionally NOT started here,
// so anything that calls through to them belongs in tests/http, not here.
global._ = global._ || require("lodash");
global.fs = global.fs || require("fs");
global.path = global.path || require("path");
global.axios = global.axios || require("axios");
global.moment = global.moment || require("moment");
global.crypto = global.crypto || require("crypto");

global.ROOT_PATH = global.ROOT_PATH || require("path").resolve(__dirname, "../../..");
global.isProd = false;
global.isStaging = false;
global.isDevelopment = true;

global.CONFIG = global.CONFIG || Object.assign(
	{},
	require("../../../config.json"),
	require("../../../system.json")
);

// auth.service.js and _replaceCtx use the session variable helper; it touches no globals until called
global.SESSVAR = global.SESSVAR || require("../../../api/helpers/sessvar");

// Defined in api/server.js in the real app
if (!global.LogiksError) {
	const { MoleculerError } = require("moleculer").Errors;
	global.LogiksError = class LogiksError extends MoleculerError {
		constructor(message = "Source Not Found", errCode = 404, errShortName = "INTERNAL_ONLY", errObj = {}) {
			super(message, errCode, errShortName, errObj);
			this.name = "LogiksError";
		}
	};
}

// auth.service.js wires a Redis error listener on `_CACHE.getRedisInstance()`
// at require time. A fake stub is enough to satisfy that shape without a
// live Redis connection.
global._CACHE = global._CACHE || {
	getRedisInstance: () => ({ on: () => {} }),
	initialize: async () => {},
	fetchDataSync: async () => ({})
};

// Logging globals defined in api/logger.js in the real app; silent here so unit output stays clean
global.log_boot = global.log_boot || (() => {});
global.log_throttled = global.log_throttled || (() => {});
global.log_system = global.log_system || (() => {});
