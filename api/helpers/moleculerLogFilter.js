"use strict";

// Moleculer prints "Service 'x' is creating... / created. / is starting... / started. / is stopping... / stopped." for every
// service, under the service's own name, so the per-module log levels cannot hide them without hiding the service's own logs.
// These Console and Winston loggers drop exactly those lines, unless `showLifecycle` is set (SYSTEM_LOGGER_LEVEL=debug).

const { Loggers } = require("moleculer");

const LIFECYCLE = /^Service '.+' (is creating\.\.\.|created\.|is starting\.\.\.|started\.|is stopping\.\.\.|stopped\.)$/;

function isLifecycle(type, args) {
	return (type === "debug" || type === "info") && typeof args[0] === "string" && args.length === 1 && LIFECYCLE.test(args[0]);
}

function withFilter(Base) {
	return class extends Base {
		constructor(opts) {
			super(opts);
			this.showLifecycle = !!(opts && opts.showLifecycle);
		}

		getLogHandler(bindings) {
			const handler = super.getLogHandler(bindings);
			if (!handler || this.showLifecycle) return handler;
			return (type, args) => {
				if (isLifecycle(type, args)) return;
				return handler(type, args);
			};
		}
	};
}

module.exports = {
	FilteredConsoleLogger: withFilter(Loggers.Console),
	FilteredWinstonLogger: withFilter(Loggers.Winston),
	isLifecycle
};
