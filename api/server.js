"use strict";

/**
 * Main Moleculer server bootstrap
 *
 */

const path = require("path");
const fs = require("fs");
const os = require("os");
const crypto = require("crypto");
const session = require("express-session");

//Two log knobs. CORE_LOGGER_LEVEL: the app's own logs. SYSTEM_LOGGER_LEVEL: Moleculer's internals (transit, registry, broker,
//gateway route lists...), which are very chatty at debug/info. System defaults to warn, or to CORE if that is quieter.
const LOG_LEVEL = LOGGER.LEVEL;
const LOG_RANK = { error: 0, warn: 1, info: 2, debug: 3 };
const SYSTEM_LOG_LEVEL = (function () {
	const raw = String(process.env.SYSTEM_LOGGER_LEVEL || "").trim().toLowerCase();
	if (LOG_RANK[raw] !== undefined) return raw;
	return LOG_RANK[LOG_LEVEL] < LOG_RANK.warn ? LOG_LEVEL : "warn";
})();
//Moleculer matches the first pattern that fits the module name; everything else is app code
const MOLECULER_LOG_LEVELS = (function () {
	const levels = {};
	["TRANSIT", "TRANSPORTER", "REGISTRY", "DISCOVERER", "BROKER", "CIRCUIT-BREAKER", "CACHER", "SERIALIZER", "VALIDATOR", "TRACER", "METRICS", "STORE"]
		.forEach(mod => { levels[mod] = SYSTEM_LOG_LEVEL; });
	//The API gateway service (moleculer-web) prints its whole route list at info
	const gw = `${process.env.SERVER_ID}_MAIN`;
	levels[gw] = SYSTEM_LOG_LEVEL;
	levels[gw.toUpperCase()] = SYSTEM_LOG_LEVEL;
	levels["**"] = LOG_LEVEL;
	return levels;
})();
const { RedisStore } = require("connect-redis");
const DailyRotateFile = require("winston-daily-rotate-file");
const { FilteredConsoleLogger, FilteredWinstonLogger } = require("./helpers/moleculerLogFilter");
const cookieParser = require("cookie-parser");
const idempotency = require("./lib/idempotency");
const helmet = require("helmet");

const FastestValidator = require("fastest-validator");

const { ServiceBroker, Errors } = require("moleculer");
const ApiService = require("moleculer-web");
const { MoleculerError } = require("moleculer").Errors;
// const { Errors } = require("moleculer");
// const { MoleculerClientError } = Errors;

// Distributed rate limit settings
const RATE_LIMIT_WINDOW_MS = Number(process.env.RATE_LIMIT_WINDOW_MS || 60000);
const RATE_LIMIT_MAX = Number(process.env.RATE_LIMIT_MAX || 3000);

// const v = new FastestValidator();

// v.add("json", value => {
//   try {
//     if (typeof value === "string") {
//       JSON.parse(value);
//       return true;
//     }
//     if (typeof value === "object") {
//       return true;
//     }
//     return false;
//   } catch (err) {
//     return false;
//   }
// });

//Error Controller
class LogiksError extends MoleculerError {
  constructor(message = "Source Not Found", errCode = 404, errShortName = "INTERNAL_ONLY", errObj = {}) {
    super(message, errCode, errShortName, errObj);
    this.name = "LogiksError";
  }
}
global.LogiksError = LogiksError;

let MAINBROKER = null;

// Tokens that can travel in a query string are blanked before a URL is written to logs or events (see MISC.redactUrl)
function redactUrl(url) {
	return MISC.redactUrl(url);
}

// CONFIG.log_requests: prints every incoming request (method, url, query, headers, body) via log_system, for debugging.
// In production (isProd) credentials never reach the log: secret-looking headers and body keys are blanked and token query params are
// redacted. In every other mode the request is logged as received, so debugging sees the real values. Big bodies are always cut.
const LOG_REQ_MAX = 2000;
function logIncomingRequest(req, route) {
	if (!CONFIG.log_requests) return;
	try {
		const clean = isProd ? (v => MISC.redact(v)) : (v => v);
		const cleanUrl = isProd ? redactUrl : (u => String(u || ""));
		let body = req.body;
		if (body === undefined) body = req.headers && req.headers["content-length"] > 0 ? "(not parsed - streamed route)" : undefined;
		else body = clean(body);
		let bodyText = body === undefined ? undefined : (typeof body === "string" ? body : JSON.stringify(body));
		if (bodyText && bodyText.length > LOG_REQ_MAX) bodyText = bodyText.slice(0, LOG_REQ_MAX) + `...(+${bodyText.length - LOG_REQ_MAX} chars)`;
		log_system("REQUEST", req.method, cleanUrl(req.originalUrl || req.url), {
			ip: req.socket && req.socket.remoteAddress,
			route: route && route.path,
			query: clean(req.query),
			headers: clean(req.headers),
			body: bodyText
		});
	} catch (err) {
		console.warn("log_requests failed:", err.message);
	}
}

// -------------------------
// SERVER START
// -------------------------
// The dev fallback is a publicly known string; sessions signed with it can be forged, so every non-development mode must set its own.
function sessionSecret() {
	if(process.env.SESSION_SECRET) return process.env.SESSION_SECRET;
	if(!isDevelopment) throw new Error("SESSION_SECRET must be set outside development");
	return "dev_super_secret_change_me";
}

// Checks the credentials on an upload request before any part of the body is written to disk
async function verifyUploadCaller(req) {
	const authHeader = req.headers["authorization"];
	const apiKey = req.headers["x-api-key"] || req.headers["x-api_key"] || (req.query && req.query.api_key);

	if(authHeader && authHeader.startsWith("Bearer ")) {
		await MAINBROKER.call("auth.verifyAccessToken", { token: authHeader.slice(7) }, {
			meta: { headers: req.headers, appInfo: { appid: "-" }, remoteIP: MISC.getClientIP(req), serverHost: req.headers.host }
		});
		return true;
	}
	if(apiKey) {
		return !!(await AUTHKEY.getAPIKeyInfo(apiKey, "api"));
	}
	return false;
}

function parseUpload(req, res, next) {
				if(req.method=="POST") {
										const BASE_UPLOAD_ROOT = UPLOADS.baseUploadFolder();
										const TEMP_UPLOAD_ROOT = UPLOADS.tempUploadFolder();

										// req.url carries the query string (eg. /files/upload?folder=x), which must not change the route match
										const urlPath = String(req.url || "").split("?")[0].replace(/\/+$/, "");

										// A rejected upload (blocked type, too large) is an error for the caller, not a request with no file
										const uploadError = (err) => new LogiksError(
											err.message || "Upload failed",
											err.code === "LIMIT_FILE_SIZE" ? 413 : 400,
											"UPLOAD_REJECTED"
										);

										// Field names come from the client; these must never overwrite request metadata
										const RESERVED_META = ["user", "appInfo", "tenantInfo", "headers", "method", "sessionId", "remoteIP", "serverIP", "serverHost", "accessTokenRaw", "file", "files", "fields", "url"];

										switch(urlPath) {
											case "/files/upload":
												UPLOADS.getUploadHandler().single("file")(req, res, err => {
													if (err) return next(uploadError(err));

													req.$ctx.meta.file = req.file;

													next();
												});
												break;
											case "/files/uploadbulk":
												UPLOADS.getUploadHandler().array("files", 50)(req, res, err => {
													if (err) return next(uploadError(err));

													req.$ctx.meta.files = req.files;

													next();
												});
												break;
											default:
												UPLOADS.getUploadHandler().any()(req, res, err => {
													if (err) return next(uploadError(err));
													
													try {
														const uploaded = req.files || [];
														const fileFields = [...new Set(uploaded.map(f => f.fieldname))];

														_.each(fileFields, function(field, k) {
															if(!/^[A-Za-z0-9_]+$/.test(field) || RESERVED_META.includes(field) || /^(SESS_|TMP_|META_|USERID$)/i.test(field)) return;

															const file = uploaded.find(f => f.fieldname === field);
															req.$ctx.meta[field] = file?.path.replace(BASE_UPLOAD_ROOT, "").replace(TEMP_UPLOAD_ROOT, "");
														});

														req.$ctx.meta.fields = req.body || {};

														next();
													} catch(e) {
														next();
													}
												});
										}
									} else {
										next();
									}
								}

module.exports = {

	getBroker: function() {
		return MAINBROKER;
	},

	start: async function startServer() {
		try {
			// -------------------------
			// Redis for distributed rate limiting
			// -------------------------
			const rateRedis = _CACHE.getRedisInstance();

			//Redis connection errors are logged (throttled) by api/cache.js, which owns this instance

			// const nodeID = (process.env.SERVER_ID || os.hostname())+`_${UNIQUEID.generate(8)}`;
			// console.log("NODEID", nodeID);

			MAINBROKER = new ServiceBroker({
				nodeID: `gateway-${process.env.SERVER_ID}-${os.hostname()}-${process.pid}`,
				namespace: process.env.NAMESPACE || "default",
				// Moleculer's own signal handler exits as soon as the broker has stopped, cutting off the shutdown below
				skipProcessEventRegistration: true,
				transporter: process.env.TRANSPORTER,
				internalServices: true,
				// validator: v,
				serializer: process.env.TRANSPORTER_SERIALIZER || "json",

				// Redis Cacher (distributed)
				cacher: process.env.CLUSTER_CACHE === "true" ? {
					type: "Redis",
					options: {
						ttl: Number(process.env.CLUSTER_CACHE_TTL || 60),
						redis: CONFIG.cache
					}
				} : null,

				metadata: {
					authToken: process.env.CLUSTER_TOKEN
				},

				// Records the events fired in the cluster in log_sysevents (when ENABLE_EVENT_LOG=true)
				middlewares: [require("./helpers/eventtap").middleware, require("./lib/pluginblacklist").middleware],

				// Per-call timeout. Keep below the nginx proxy_read_timeout so clients get our error, not a 504
				requestTimeout: Number(process.env.REQUEST_TIMEOUT_MS || 330 * 1000),
				maxCallLevel: 20,

				// Finish in-flight calls before a pm2 reload/stop instead of dropping them
				tracking: {
					enabled: true,
					shutdownTimeout: 10 * 1000
				},

				// Pick the least loaded worker instead of plain round-robin; prefer local actions
				registry: {
					strategy: process.env.LB_STRATEGY || "CpuUsage",
					preferLocal: true
				},

				// Retry only failures where the request never ran (no node for it, queue full).
				// A timed out or dropped request may still be running: a retry would run it again and duplicate its writes.
				retryPolicy: {
					enabled: true,
					retries: Number(process.env.RETRY_COUNT || 2),
					delay: 200,
					maxDelay: 100000,
					factor: 2,
					check: (err) => ["SERVICE_NOT_FOUND", "SERVICE_NOT_AVAILABLE", "QUEUE_FULL"].includes(err?.type)
				},
				circuitBreaker: {
					enabled: true,
					threshold: 0.5,
					minRequestCount: 20,
					windowTime: 30,
					halfOpenTime: 5 * 1000
				},
				// Per action, per process. Size this to what the action does (I/O-bound can go much higher than 10)
				bulkhead: {
					enabled: true,
					concurrency: Number(process.env.BULKHEAD_CONCURRENCY || 50),
					maxQueueSize: Number(process.env.BULKHEAD_MAX_QUEUE || 500)
				},

				// Metrics cost CPU on every call; enable only when something is scraping them
				metrics: process.env.METRICS_ENABLED === "true",
				statistics: process.env.METRICS_ENABLED === "true",
				heartbeatInterval: 5,
				heartbeatTimeout: 15,
				maxCallLevel: 20,

				logger: [
					new FilteredConsoleLogger({
						level: MOLECULER_LOG_LEVELS,
						showLifecycle: SYSTEM_LOG_LEVEL === "debug",
					}),
					// {
					// 	type: "File",
					// 	options: {
					// 		//formatter: (level, args, bindings) => [`[${level.toUpperCase()}]`, ...args],
							
					// 		// Logging level
					// 		level: "info",
					// 		// Folder path to save files. You can use {nodeID} & {namespace} variables.
					// 		folder: `${ROOT_PATH}/logs/`,
					// 		// Filename template. You can use {date}, {nodeID} & {namespace} variables.
					// 		filename: "moleculer-{date}.log",
					// 		// Line formatter. It can be "json", "short", "simple", "full", a `Function` or a template string like "{timestamp} {level} {nodeID}/{mod}: {msg}"
					// 		formatter: "json",
					// 		// Custom object printer. If not defined, it uses the `util.inspect` method.
					// 		objectPrinter: null,
					// 		// End of line. Default values comes from the OS settings.
					// 		eol: "\n",
					// 		// File appending interval in milliseconds.
					// 		interval: 1 * 1000
					// 	}
					// },
					new FilteredWinstonLogger({
							// Logging level (per module, see MOLECULER_LOG_LEVELS)
							level: MOLECULER_LOG_LEVELS,
							showLifecycle: SYSTEM_LOG_LEVEL === "debug",

							winston: {
								// More settings: https://github.com/winstonjs/winston#creating-your-own-logger
								transports: [
									// new winston.transports.Console(),
									//new winston.transports.File({ filename: `${ROOT_PATH}/logs/moleculer.log` })
									new DailyRotateFile({
										filename: `${ROOT_PATH}/logs/moleculer.log`.replace(".log", "-%DATE%.log"),
										level: LOG_LEVEL,//the per-module levels above do the real filtering
										datePattern: "YYYY-MM-DD",
										zippedArchive: true,
										maxSize: "10m",
										maxFiles: "10d",
									})
								]
							}
					}),
				],
				logLevel: MOLECULER_LOG_LEVELS,//info, debug, trace, error, warn
			});

			const FABRIC_LOGIN_REQUIRED = CONFIG?.fabric?.login_required !== false;

			// Unauthenticated routes only accept small bodies; the private /api route keeps its larger limit
			const PUBLIC_BODY_LIMIT = CONFIG?.limits?.public_body || "1MB";
			const WEBHOOK_BODY_LIMIT = CONFIG?.limits?.webhook_body || "5MB";

			// In-process limit per client IP (MISC.getClientIP, so X-Forwarded-For cannot be spoofed).
			// The Redis limiter in applyDistributedRateLimit adds the cluster-wide limit.
			// Limits per minute are overridable in config.json: "limits": {"rate": {"auth": 10, "events": 60, "webhooks": 120, "pages": 300, "public": 120}}
			const RATE_DEFAULTS = { auth: 10, events: 60, webhooks: 120, pages: 300, public: 120 };
			const rateFor = (name) => {
				const v = Number(CONFIG?.limits?.rate?.[name]);
				return Number.isFinite(v) && v > 0 ? v : RATE_DEFAULTS[name];
			};
			const ipRateLimit = (name) => ({
				window: 60 * 1000,
				limit: rateFor(name),
				headers: true,
				key: (req) => MISC.getClientIP(req)
			});

			// Without a cors section in config.json no other origin is allowed. List origins explicitly: ["https://app.example.com"]
			const CORS_CONFIG = CONFIG.cors || {
				origin: [],
				methods: ["GET", "POST", "PUT", "DELETE", "OPTIONS"],
				// methods: ["GET", "POST", "PUT", "HEAD", "OPTIONS", "PATCH", "DELETE", "CONNECT", "TRACE"],
				credentials: false,
				allowedHeaders: "*",
				exposedHeaders: "*",
			};

			// -------------------------
			// API GATEWAY SERVICE
			// -------------------------
			MAINBROKER.createService({
				name: `${process.env.SERVER_ID}_MAIN`,
				mixins: [ApiService],

				// Global middlewares. Applied to all routes.
				use: [
					cookieParser(),
					helmet({
						contentSecurityPolicy: {
							directives: {
								defaultSrc: ["'self'"],
								scriptSrc: ["'self'"],
								styleSrc: ["'self'", "https:"],
								imgSrc: ["'self'", "data:", "https:"],
								connectSrc: ["'self'"],
								fontSrc: ["'self'", "https:", "data:"],
								objectSrc: ["'none'"],
								frameAncestors: ["'none'"],
								baseUri: ["'self'"],
								formAction: ["'self'"]
							}
						},
						// Cross-origin isolation (COEP) would stop pages from loading images and fonts from other hosts, so it stays off
						crossOriginEmbedderPolicy: false,
						crossOriginOpenerPolicy: { policy: "same-origin" },
						crossOriginResourcePolicy: { policy: "same-site" },
						// Query strings carry tokens in a few places (SSE ticket, TL / S2S tokens), so no Referer is sent at all
						referrerPolicy: { policy: "no-referrer" },
						hsts: {
							maxAge: 31536000,
							includeSubDomains: true,
							preload: true
						}
					})
				],

				// errorHandler(err, info) {
				// 	this.logger.warn("Log the error:", err);
				// 	throw err; // Throw further
				// },

				settings: {
					port: process.env.PORT || 3000,
					ip: process.env.HOST || "0.0.0.0",
					// Closes an idle socket, so it has to outlast the call timeout or the client never sees the response
					httpServerTimeout: Number(process.env.REQUEST_TIMEOUT_MS || 330 * 1000) + 30 * 1000,

					cors: CORS_CONFIG,

					// SERVE STATIC FILES
					assets: {
						folder: path.join(ROOT_PATH, "public"),

						// Optional: enable caching headers
						options: {
							maxAge: "1d",        // cache assets for 1 days
							etag: true,          // enable etag validation
							lastModified: true,  // enable Last-Modified
							// index: true
							index: ["index.html"] 
						},
						// Enable GZIP/Brotli compression
						compression: {
							enabled: true,
							options: {
								threshold: 1024 // only compress files > 1KB
							}
						},
						// route: "/static"
						// Fallback index.html for SPA routing
        				// index: "index.html" // OLD ONE
					},

					routes: [
						//Auth Login for authentication related APIs
						{
							path: "/",//auth 
							authentication: false,
							authorization: false,
							opts: {
								authRequired: false
							},
							whitelist: [
								"auth.*"
							],
							bodyParsers: {
								json: {
									strict: false,
									limit: "1MB"
								},
								urlencoded: {
									extended: true,
									limit: "1MB"
								}
							},
							rateLimit: ipRateLimit("auth"),
							// Attach Express-compatible middlewares
							use: [
								// Attach IP/UA on every request
								(req, res, next) => {
									req.clientIp = MISC.getClientIP(req);
									req.clientUa = req.headers["user-agent"] || "unknown";
									next();
								}
							],
							// Enable GZIP/Brotli compression
							compression: {
								enabled: true,
								options: {
									threshold: 1024 // only compress files > 1KB
								}
							},
							mappingPolicy: "restrict",
							autoAliases: true,
							// aliases: {
							//	"POST /webhook/:webhookid": "webhook.runWebhook",
							// },

							onAfterCall(ctx, route, req, res, data) {
								try {
									const start = ctx.meta.__start || Date.now();
									const duration = Date.now() - start;

									ctx.broker.emit("system.request_completed", {
										method: req.method,
										path: redactUrl(req.url),
										status: res?.statusCode,
										bytesIn: Number(req.headers?.["content-length"]) || 0,
										bytesOut: Number(res?.getHeader?.("content-length")) || 0,
										duration
									});
								} catch (err) {
									this.logger.error("onAfterCall error:", err);
								}

								return data;
							},

							onBeforeCall: async function (ctx, route, req, res) {
								logIncomingRequest(req, route);
								ctx.meta.$http = {
									headers: req.headers,
									query: req.query,
									ip: req.socket.remoteAddress
								};
								
								ctx.meta.headers = req.headers; 
								ctx.meta.method = req.method; 
								ctx.meta.__start = Date.now();

								const serverIP = req.socket.localAddress || req.connection.localAddress;
								const serverHost = req.headers.host;
								const remoteIP = MISC.getClientIP(req);

								// console.log("REQUEST_AUTH", { url: req.url, method: req.method, headers: req.headers, query: req.query, body: req.body, params: req.params, meta: ctx.meta });
								
								// Security headers
								res.setHeader("X-Content-Type-Options", "nosniff");
								res.setHeader("X-Frame-Options", "DENY");
								res.setHeader("X-XSS-Protection", "0");
								// res.setHeader("Expires", new Date(Date.now() + 7 * 86400 * 1000).toUTCString());

								// IP
								const domainApp = await BASEAPP.getAppForDomain(serverHost);
								if(!domainApp) {
									throw new LogiksError(
										"The no application found for current domain/url",
										401,
										"INVALID_REQUEST"
									);
								}
								
								const appInfo = await BASEAPP.getAppInfo(domainApp.appid);
								if(!appInfo) {
									throw new LogiksError(
										"Application not defined or not found on server",
										401,
										"INVALID_REQUEST"
									);
								}

								const ipAllowed = await AUTHKEY.checkClientIP(remoteIP, appInfo.appid, true);
								if(!ipAllowed) {
									throw new LogiksError(
										"Client Request IP is required pre-approval",
										401,
										"INVALID_REQUEST"
									);
								}
								
								ctx.meta.appInfo = appInfo || {};
								ctx.meta.serverHost = serverHost || "";

								ctx.meta.serverIP = serverIP;
								ctx.meta.serverHost = serverHost;
								ctx.meta.remoteIP = remoteIP;
							}
						},

						//SSE Code
						//EventSource(./api/events/e1f55806)
						{
							path: "/api/events",
							rateLimit: ipRateLimit("events"),
							authentication: false,
							authorization: false,
							opts: {
								authRequired: false
							},
							whitelist: [
								"sse.*"
							],
							bodyParsers:{
								json: {
									strict: false,
									limit: PUBLIC_BODY_LIMIT
								},
								urlencoded: {
									extended: true,
									limit: PUBLIC_BODY_LIMIT
								}
							},
							// Attach Express-compatible middlewares
							// use: [
							// 	// Attach IP/UA on every request
							// 	(req, res, next) => {
							// 		req.clientIp = MISC.getClientIP(req);
							// 		req.clientUa = req.headers["user-agent"] || "unknown";
							// 		next();
							// 	}
							// ],
							compression: {
								enabled: false
							},
							mappingPolicy: "restrict",
							// autoAliases: true,
							aliases: {
								"GET /:eventId": "sse.recieveEvents"
							},

							onBeforeCall: async function (ctx, route, req, res) {
								logIncomingRequest(req, route);
								ctx.meta.$http = {
									headers: req.headers,
									query: req.query,
									ip: req.socket.remoteAddress
								};
								
								// ctx.meta.headers = req.headers; 
								// ctx.meta.method = req.method; 
								ctx.meta.__start = Date.now();

								const serverIP = req.socket.localAddress || req.connection.localAddress;
								const serverHost = req.headers.host;
								const remoteIP = MISC.getClientIP(req);



								// IP
								// const domainApp = await BASEAPP.getAppForDomain(serverHost);
								// if(!domainApp) {
								// 	throw new LogiksError(
								// 		"The no application found for current domain/url",
								// 		401,
								// 		"INVALID_REQUEST"
								// 	);
								// }
								
								// const appInfo = await BASEAPP.getAppInfo(domainApp.appid);
								// if(!appInfo) {
								// 	throw new LogiksError(
								// 		"Application not defined or not found on server",
								// 		401,
								// 		"INVALID_REQUEST"
								// 	);
								// }

								// const ipAllowed = await AUTHKEY.checkClientIP(remoteIP, appInfo.appid, true);
								// if(!ipAllowed) {
								// 	throw new LogiksError(
								// 		"Client Request IP is required pre-approval",
								// 		401,
								// 		"INVALID_REQUEST"
								// 	);
								// }
								
								// ctx.meta.appInfo = appInfo || {};
								// ctx.meta.serverHost = serverHost || "";

								ctx.meta.serverIP = serverIP;
								ctx.meta.serverHost = serverHost;
								ctx.meta.remoteIP = remoteIP;
								
								ctx.meta.$responseType = "text/event-stream";
								ctx.meta.$responseHeaders = {
								    "Cache-Control": "no-cache",
								    "Connection": "keep-alive"
								};

								ctx.meta.$req = req;
								ctx.meta.$res = res;
							}
						},

						//Nginx-style proxy where the upstream target is resolved dynamically per
						{
							path: "/fabric",
							// Login is required unless the config says login_required is exactly false
							authentication: FABRIC_LOGIN_REQUIRED,
							authorization: FABRIC_LOGIN_REQUIRED,
							opts: {
								authRequired: FABRIC_LOGIN_REQUIRED
							},
							// whitelist: [
							// 	"sse.*"
							// ],
							bodyParsers: false,
							// bodyParsers:{
							// 	json: {
							// 		strict: false,
							// 		limit: "20MB"
							// 	},
							// 	urlencoded: {
							// 		extended: true,
							// 		limit: "20MB"
							// 	}
							// },
							// Attach Express-compatible middlewares
							// use: [
							// 	// Attach IP/UA on every request
							// 	(req, res, next) => {
							// 		req.clientIp = MISC.getClientIP(req);
							// 		req.clientUa = req.headers["user-agent"] || "unknown";
							// 		next();
							// 	}
							// ],
							// compression: {
							// 	enabled: false
							// },
							cors: CORS_CONFIG,
							mappingPolicy: "restrict",
							// autoAliases: true,
							aliases: {
								// Matches everything under /api/fabric/** and hands the raw
								// req/res to our own method (bound to `this` = the service).
								"/*path": function proxyHandler(req, res) {
									// console.log("req.url:", req.url);
									// console.log("req.originalUrl:", req.originalUrl);
									// console.log("req.params:", req.params);
									// console.log("req.path:", req.path);
									return FABRIC.forwardRequest(req, res);
								}
							},

							onBeforeCall: async function (ctx, route, req, res) {
								logIncomingRequest(req, route);
								ctx.meta.$http = {
									headers: req.headers,
									query: req.query,
									ip: req.socket.remoteAddress
								};
								
								// ctx.meta.headers = req.headers; 
								// ctx.meta.method = req.method; 
								ctx.meta.__start = Date.now();
								
								const serverIP = req.socket.localAddress || req.connection.localAddress;
								const serverHost = req.headers.host;
								const remoteIP = MISC.getClientIP(req);

								// 	console.log("REQUEST_EVENTS", { url: req.url, method: req.method, headers: req.headers, query: req.query, body: req.body, params: req.params, meta: ctx.meta });


								// IP
								const domainApp = await BASEAPP.getAppForDomain(serverHost);
								if(!domainApp) {
									throw new LogiksError(
										"The no application found for current domain/url",
										401,
										"INVALID_REQUEST"
									);
								}
									
								const appInfo = await BASEAPP.getAppInfo(domainApp.appid);
								if(!appInfo) {
									throw new LogiksError(
										"Application not defined or not found on server",
										401,
										"INVALID_REQUEST"
									);
								}

								const ipAllowed = await AUTHKEY.checkClientIP(remoteIP, appInfo.appid, true);
								if(!ipAllowed) {
									throw new LogiksError(
										"Client Request IP is required pre-approval",
										401,
										"INVALID_REQUEST"
									);
								}
									
								ctx.meta.appInfo = appInfo || {};
								ctx.meta.serverHost = serverHost || "";

								ctx.meta.serverIP = serverIP;
								ctx.meta.serverHost = serverHost;
								ctx.meta.remoteIP = remoteIP;

								// 	ctx.meta.$req = req;
								// 	ctx.meta.$res = res;
							}
						},

						//For Integrated MCP tools exposed for using in Claude etc
						{
							path: "/mcp",
							authentication: true,
							authorization: true,
							opts: {
								authRequired: true
							},
							bodyParsers: false,
							cors: CORS_CONFIG,
							mappingPolicy: "restrict",
							aliases: {
								"/*path": function mcpHandler(req, res) {
									return MCP.handleRequest(req, res);
								}
							},
							
							onBeforeCall: async function (ctx, route, req, res) {
								logIncomingRequest(req, route);
								ctx.meta.$http = {
									headers: req.headers,
									query: req.query,
									ip: req.socket.remoteAddress
								};
								
								// ctx.meta.headers = req.headers; 
								// ctx.meta.method = req.method; 
								ctx.meta.__start = Date.now();
								
								const serverIP = req.socket.localAddress || req.connection.localAddress;
								const serverHost = req.headers.host;
								const remoteIP = MISC.getClientIP(req);

								// 	console.log("REQUEST_EVENTS", { url: req.url, method: req.method, headers: req.headers, query: req.query, body: req.body, params: req.params, meta: ctx.meta });


								// IP
								const domainApp = await BASEAPP.getAppForDomain(serverHost);
								if(!domainApp) {
									throw new LogiksError(
										"The no application found for current domain/url",
										401,
										"INVALID_REQUEST"
									);
								}
									
								const appInfo = await BASEAPP.getAppInfo(domainApp.appid);
								if(!appInfo) {
									throw new LogiksError(
										"Application not defined or not found on server",
										401,
										"INVALID_REQUEST"
									);
								}

								const ipAllowed = await AUTHKEY.checkClientIP(remoteIP, appInfo.appid, true);
								if(!ipAllowed) {
									throw new LogiksError(
										"Client Request IP is required pre-approval",
										401,
										"INVALID_REQUEST"
									);
								}
									
								ctx.meta.appInfo = appInfo || {};
								ctx.meta.serverHost = serverHost || "";

								ctx.meta.serverIP = serverIP;
								ctx.meta.serverHost = serverHost;
								ctx.meta.remoteIP = remoteIP;

								// 	ctx.meta.$req = req;
								// 	ctx.meta.$res = res;
							}
						},

						// WEBHOOK routes (auth not required, but can be secured inside action)
						{
							path: "/webhooks",
							rateLimit: ipRateLimit("webhooks"),
							authentication: false,
							authorization: false,
							opts: {
								authRequired: false
							},
							whitelist: [
								"webhooks.*"
							],
							bodyParsers:{
								json: {
									strict: false,
									limit: WEBHOOK_BODY_LIMIT
								},
								urlencoded: {
									extended: true,
									limit: WEBHOOK_BODY_LIMIT
								}
							},
							// Attach Express-compatible middlewares
							use: [
								// Attach IP/UA on every request
								(req, res, next) => {
									req.clientIp = MISC.getClientIP(req);
									req.clientUa = req.headers["user-agent"] || "unknown";
									next();
								}
							],
							// Enable GZIP/Brotli compression
							compression: {
								enabled: true,
								options: {
									threshold: 1024 // only compress files > 1KB
								}
							},
							mappingPolicy: "restrict",
							autoAliases: true,
							// aliases: {
							//	"POST /webhook/:webhookid": "webhook.runWebhook",
							// },

							onAfterCall(ctx, route, req, res, data) {
								try {
									const start = ctx.meta.__start || Date.now();
									const duration = Date.now() - start;

									ctx.broker.emit("system.request_completed", {
										method: req.method,
										path: redactUrl(req.url),
										status: res?.statusCode,
										bytesIn: Number(req.headers?.["content-length"]) || 0,
										bytesOut: Number(res?.getHeader?.("content-length")) || 0,
										duration
									});
								} catch (err) {
									this.logger.error("onAfterCall error:", err);
								}

								return data;
							},

							onBeforeCall: async function (ctx, route, req, res) {
								logIncomingRequest(req, route);
								ctx.meta.$http = {
									headers: req.headers,
									query: req.query,
									ip: req.socket.remoteAddress
								};
								
								ctx.meta.headers = req.headers; 
								ctx.meta.method = req.method; 
								ctx.meta.__start = Date.now();

								const serverIP = req.socket.localAddress || req.connection.localAddress;
								const serverHost = req.headers.host;
								const remoteIP = MISC.getClientIP(req);
								ctx.meta.remoteIP = remoteIP;
								await this.applyDistributedRateLimit(ctx, route, req, res);

								// console.log("REQUEST_WEBHOOK", { url: req.url, method: req.method, headers: req.headers, query: req.query, body: req.body, params: req.params, meta: ctx.meta });
								
								//res.setHeader("Expires", new Date(Date.now() + 7 * 86400 * 1000).toUTCString());
								// if (req.url === "/index.html") {
								// 	res.setHeader("Cache-Control", "no-cache");
								// } else {
								// 	res.setHeader("Cache-Control", "public, max-age=604800");
								// }

								// Security headers
								res.setHeader("X-Content-Type-Options", "nosniff");
								res.setHeader("X-Frame-Options", "DENY");
								res.setHeader("X-XSS-Protection", "0");
								// res.setHeader("Expires", new Date(Date.now() + 7 * 86400 * 1000).toUTCString());

								// IP
								const domainApp = await BASEAPP.getAppForDomain(serverHost);
								if(!domainApp) {
									throw new LogiksError(
										"The no application found for current domain/url",
										401,
										"INVALID_REQUEST"
									);
								}
								
								const appInfo = await BASEAPP.getAppInfo(domainApp.appid);
								if(!appInfo) {
									throw new LogiksError(
										"Application not defined or not found on server",
										401,
										"INVALID_REQUEST"
									);
								}

								const ipAllowed = await AUTHKEY.checkClientIP(remoteIP, appInfo.appid, true);
								if(!ipAllowed) {
									throw new LogiksError(
										"Client Request IP is required pre-approval",
										401,
										"INVALID_REQUEST"
									);
								}
								
								ctx.meta.appInfo = appInfo || {};
								ctx.meta.serverHost = serverHost || "";

								ctx.meta.serverIP = serverIP;
								ctx.meta.serverHost = serverHost;
								ctx.meta.remoteIP = remoteIP;
							}
						},

						// Public Pages and webpages with support for multiple renderers and SEO friendly
						{
							path: "/pages",
							rateLimit: ipRateLimit("pages"),
							authentication: false,
							authorization: false,
							opts: {
								authRequired: false
							},
							whitelist: [
								"pages.*"
							],
							bodyParsers:{
								json: {
									strict: false,
									limit: PUBLIC_BODY_LIMIT
								},
								urlencoded: {
									extended: true,
									limit: PUBLIC_BODY_LIMIT
								}
							},
							// Attach Express-compatible middlewares
							use: [
								// Attach IP/UA on every request
								(req, res, next) => {
									req.clientIp = MISC.getClientIP(req);
									req.clientUa = req.headers["user-agent"] || "unknown";
									next();
								}
							],
							// Enable GZIP/Brotli compression
							compression: {
								enabled: true,
								options: {
									threshold: 1024 // only compress files > 1KB
								}
							},
							mappingPolicy: "restrict",
							// autoAliases: true,
							aliases: {
								// "GET /:file1?/:file2?/:file3?/:file4?/:file5?/:file6?/:file7?/:file8?/:file9?/:file10?/:file11?/:file12?": "pages.render",
								"GET /*path": "pages.render",
							},

							onAfterCall(ctx, route, req, res, data) {
								try {
									const start = ctx.meta.__start || Date.now();
									const duration = Date.now() - start;

									ctx.broker.emit("system.request_completed", {
										method: req.method,
										path: redactUrl(req.url),
										status: res?.statusCode,
										bytesIn: Number(req.headers?.["content-length"]) || 0,
										bytesOut: Number(res?.getHeader?.("content-length")) || 0,
										duration
									});
								} catch (err) {
									this.logger.error("onAfterCall error:", err);
								}

								return data;
							},

							onBeforeCall: async function (ctx, route, req, res) {
								logIncomingRequest(req, route);
								ctx.meta.$http = {
									headers: req.headers,
									query: req.query,
									ip: req.socket.remoteAddress
								};
								
								ctx.meta.headers = req.headers; 
								ctx.meta.method = req.method; 
								ctx.meta.__start = Date.now();
								// ctx.meta.$req = req;
								// ctx.meta.$res = res;
								ctx.meta.url = req.url.replace(/^\/+/, "");

								const serverIP = req.socket.localAddress || req.connection.localAddress;
								const serverHost = req.headers.host;
								const remoteIP = MISC.getClientIP(req);
								ctx.meta.remoteIP = remoteIP;
								await this.applyDistributedRateLimit(ctx, route, req, res);

								// console.log("REQUEST_PAGE", { url: req.url, method: req.method, headers: req.headers, query: req.query, body: req.body, params: req.params, meta: ctx.meta });
								
								//res.setHeader("Expires", new Date(Date.now() + 7 * 86400 * 1000).toUTCString());
								// if (req.url === "/index.html") {
								// 	res.setHeader("Cache-Control", "no-cache");
								// } else {
								// 	res.setHeader("Cache-Control", "public, max-age=604800");
								// }

								// Security headers
								res.setHeader("X-Content-Type-Options", "nosniff");
								res.setHeader("X-Frame-Options", "DENY");
								res.setHeader("X-XSS-Protection", "0");
								// res.setHeader("Expires", new Date(Date.now() + 7 * 86400 * 1000).toUTCString());

								// IP
								const domainApp = await BASEAPP.getAppForDomain(serverHost);
								if(!domainApp) {
									throw new LogiksError(
										"The no application found for current domain/url",
										401,
										"INVALID_REQUEST"
									);
								}
								
								const appInfo = await BASEAPP.getAppInfo(domainApp.appid);
								if(!appInfo) {
									throw new LogiksError(
										"Application not defined or not found on server",
										401,
										"INVALID_REQUEST"
									);
								}

								const ipAllowed = await AUTHKEY.checkClientIP(remoteIP, appInfo.appid, true);
								if(!ipAllowed) {
									throw new LogiksError(
										"Client Request IP is required pre-approval",
										401,
										"INVALID_REQUEST"
									);
								}
								
								ctx.meta.appInfo = appInfo || {};
								ctx.meta.serverHost = serverHost || "";

								ctx.meta.serverIP = serverIP;
								ctx.meta.serverHost = serverHost;
								ctx.meta.remoteIP = remoteIP;
							}
						},

						// PUBLIC routes (no auth required)
						{
							path: "/api/public",
							authentication: false,
							authorization: false,
							opts: {
								authRequired: false
							},
							whitelist: CONFIG.noauth,
							bodyParsers:{
								json: {
									strict: false,
									limit: PUBLIC_BODY_LIMIT
								},
								urlencoded: {
									extended: true,
									limit: PUBLIC_BODY_LIMIT
								}
							},
							rateLimit: ipRateLimit("public"),
							// Attach Express-compatible middlewares
							use: [
								session({
									store: new RedisStore({ client: _CACHE.getRedisInstance(), prefix: "sess:" }),
									name: "sid",
									secret: sessionSecret(),
									resave: false,
									saveUninitialized: false,
									rolling: true, // refresh cookie on activity
									cookie: {
										httpOnly: true,
										secure: true,           // set false only for local HTTP dev
										sameSite: "lax",
										maxAge: 1000 * 60 * 60, // 1 hour
									}
								}),
								// Attach IP/UA on every request
								(req, res, next) => {
									req.clientIp = MISC.getClientIP(req);
									req.clientUa = req.headers["user-agent"] || "unknown";
									next();
								}
							],
							// Enable GZIP/Brotli compression
							compression: {
								enabled: true,
								options: {
									threshold: 1024 // only compress files > 1KB
								}
							},
							mappingPolicy: "restrict",
							autoAliases: true,
							// cors: true,
							// cors: {
							// 	methods: ["DELETE", "GET", "HEAD", "OPTIONS", "PATCH", "POST", "PUT"],
							// 	origin: "*",
							// },
							
							// aliases: {
							// 	"POST /auth/login": "auth.login",
							// 	"POST /auth/request-otp": "auth.requestOtp",
							// 	"POST /auth/verify-otp": "auth.verifyOtp",
							// 	"POST /auth/refresh": "auth.refresh",
								// "POST upload"(req, res) {
								// 	this.parseUploadedFile(req, res);
								// },
								// "GET custom"(req, res) {
								// 	res.end('hello from custom handler')
								// }
							// },

							onAfterCall(ctx, route, req, res, data) {
								try {
									const start = ctx.meta.__start || Date.now();
									const duration = Date.now() - start;

									ctx.broker.emit("system.request_completed", {
										method: req.method,
										path: redactUrl(req.url),
										status: res?.statusCode,
										bytesIn: Number(req.headers?.["content-length"]) || 0,
										bytesOut: Number(res?.getHeader?.("content-length")) || 0,
										duration
									});
								} catch (err) {
									this.logger.error("onAfterCall error:", err);
								}

								return data;
							},

							onBeforeCall: async function (ctx, route, req, res) {
								logIncomingRequest(req, route);
								ctx.meta.$http = {
									headers: req.headers,
									query: req.query,
									ip: req.socket.remoteAddress
								};
								
								ctx.meta.headers = req.headers; 
								ctx.meta.method = req.method; 
								ctx.meta.__start = Date.now();

								const serverIP = req.socket.localAddress || req.connection.localAddress;
								const serverHost = req.headers.host;
								const remoteIP = MISC.getClientIP(req);

								//console.log("REQUEST_PUBLIC", { url: req.url, method: req.method, headers: req.headers, query: req.query, body: req.body, params: req.params, meta: ctx.meta });
								
								//res.setHeader("Expires", new Date(Date.now() + 7 * 86400 * 1000).toUTCString());
								// if (req.url === "/index.html") {
								// 	res.setHeader("Cache-Control", "no-cache");
								// } else {
								// 	res.setHeader("Cache-Control", "public, max-age=604800");
								// }

								if (req.method === "GET" && req.body && Object.keys(req.body).length > 0) {
									res.writeHead(400, { "Content-Type": "application/json" });
									res.end(JSON.stringify({
										error: "GET requests cannot contain a request body"
									}));
									// throw new Error("INVALID_GET_BODY");
									return;
								}

								// Security headers
								res.setHeader("X-Content-Type-Options", "nosniff");
								res.setHeader("X-Frame-Options", "DENY");
								res.setHeader("X-XSS-Protection", "0");
								// res.setHeader("Expires", new Date(Date.now() + 7 * 86400 * 1000).toUTCString());

								// IP
								const domainApp = await BASEAPP.getAppForDomain(serverHost);
								if(!domainApp) {
									throw new LogiksError(
										"The no application found for current domain/url",
										401,
										"INVALID_REQUEST"
									);
								}
								
								const appInfo = await BASEAPP.getAppInfo(domainApp.appid);
								if(!appInfo) {
									throw new LogiksError(
										"Application not defined or not found on server",
										401,
										"INVALID_REQUEST"
									);
								}

								const ipAllowed = await AUTHKEY.checkClientIP(remoteIP, appInfo.appid, true);
								if(!ipAllowed) {
									throw new LogiksError(
										"Client Request IP is required pre-approval",
										401,
										"INVALID_REQUEST"
									);
								}
								
								ctx.meta.appInfo = appInfo || {};
								ctx.meta.serverHost = serverHost || "";

								ctx.meta.serverIP = serverIP;
								ctx.meta.serverHost = serverHost;
								ctx.meta.remoteIP = remoteIP;
							}
						},

						// PRIVATE routes (auth + scopes required)
						{
							path: "/api",
							authentication: true,
							authorization: true,
							opts: {
								authRequired: true
							},
							whitelist: [
								"**",
							],
							bodyParsers:{
								json: {
									strict: false,
									limit: "20MB"
								},
								urlencoded: {
									extended: true,
									limit: "20MB"
								}
							},
							// aliases: {
							// 	"POST files/upload": upload.single("file"),
							// },
							// Attach Express-compatible middlewares
							use: [
								session({
									store: new RedisStore({ client: _CACHE.getRedisInstance(), prefix: "sess:" }),
									name: "sid",
									secret: sessionSecret(),
									resave: false,
									saveUninitialized: false,
									rolling: true, // refresh cookie on activity
									cookie: {
										httpOnly: true,
										secure: true,           // set false only for local HTTP dev
										sameSite: "lax",
										maxAge: 1000 * 60 * 60, // 1 hour
									}
								}),
								// Attach IP/UA on every request
								(req, res, next) => {
									req.clientIp = MISC.getClientIP(req);
									req.clientUa = req.headers["user-agent"] || "unknown";
									next();
								},
								(req, res, next) => {
									// Multipart bodies are written to disk while they are parsed, so the caller is verified first (Bearer token or API key).
									// TL / S2S tokens cannot upload.
									const isMultipart = req.method=="POST" && /^multipart\/form-data/i.test(req.headers["content-type"] || "");
									if(!isMultipart) return next();

									verifyUploadCaller(req).then((ok) => {
										if(!ok) return next(new LogiksError("Authentication required", 401, "NO_AUTH"));
										parseUpload(req, res, next);
									}).catch(() => next(new LogiksError("Authentication required", 401, "NO_AUTH")));
								},
							],
							// Enable GZIP/Brotli compression
							compression: {
								enabled: true,
								options: {
									threshold: 1024 // only compress files > 1KB
								}
							},
							// mappingPolicy: "all",
							mappingPolicy: "restrict",
							autoAliases: true,
							// cors: true,
							// cors: {
							// 	methods: ["DELETE", "GET", "HEAD", "OPTIONS", "PATCH", "POST", "PUT"],
							// 	origin: "*",
							// 	credentials: true
							// },

							onAfterCall(ctx, route, req, res, data) {
								try {
									const start = ctx.meta.__start || Date.now();
									const duration = Date.now() - start;

									ctx.broker.emit("system.request_completed", {
										method: req.method,
										path: redactUrl(req.url),
										status: res?.statusCode,
										bytesIn: Number(req.headers?.["content-length"]) || 0,
										bytesOut: Number(res?.getHeader?.("content-length")) || 0,
										duration
									});
								} catch (err) {
									this.logger.error("onAfterCall error:", err);
								}

								return data;
							},
							
							onBeforeCall: async function (ctx, route, req, res) {
								logIncomingRequest(req, route);
								ctx.meta.$http = {
									headers: req.headers,
									query: req.query,
									ip: req.socket.remoteAddress
								};
								
								ctx.meta.headers = req.headers; 
								ctx.meta.method = req.method; 
								ctx.meta.__start = Date.now();

								// console.log("REQUEST_PRIVATE", { url: req.url, method: req.method, headers: req.headers, query: req.query, body: req.body, params: req.params, meta: ctx.meta });
								
								if (req.method === "GET" && req.body && Object.keys(req.body).length > 0) {
									res.writeHead(400, { "Content-Type": "application/json" });
									res.end(JSON.stringify({
										error: "GET requests cannot contain a request body"
									}));
									// throw new Error("INVALID_GET_BODY");
									return;
								}
								
								// Security headers
								res.setHeader("X-Content-Type-Options", "nosniff");
								res.setHeader("X-Frame-Options", "DENY");
								res.setHeader("X-XSS-Protection", "0");
								// res.setHeader("Expires", new Date(Date.now() + 7 * 86400 * 1000).toUTCString());
								// res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, private');
								// res.setHeader('Pragma', 'no-cache');
								// res.setHeader('Expires', '0');

								// IP
								const ip = MISC.getClientIP(req);
								ctx.meta.remoteIP = ip;

								const serverHost = req.headers.host;
								const domainApp = await BASEAPP.getAppForDomain(serverHost);
								if(!domainApp) {
									throw new LogiksError(
										"The no application found for current domain/url",
										401,
										"INVALID_REQUEST"
									);
								}
								
								const appInfo = await BASEAPP.getAppInfo(domainApp.appid);
								if(!appInfo) {
									throw new LogiksError(
										"Application not defined or not found on server",
										401,
										"INVALID_REQUEST"
									);
								}

								ctx.meta.appInfo = appInfo || {};
								ctx.meta.serverHost = serverHost || "";

								const ipAllowed = await AUTHKEY.checkClientIP(ip, appInfo.appid, true);
								if(!ipAllowed) {
									throw new LogiksError(
										"Client Request IP is required pre-approval",
										401,
										"INVALID_REQUEST"
									);
								}

								// Distributed rate limiting
								await this.applyDistributedRateLimit(ctx, route, req, res);
							}
						}
					]
				},

				actions: {
					// list: {
					// 	// Expose as "/api/v2/posts/"
					// 	rest: "GET /",
					// 	handler(ctx) {}
					// },
				},

				methods: {
					// Idempotency-Key header: a re-sent request is not run a second time (see lib/idempotency.js)
					...idempotency(ApiService, () => rateRedis, (err) => LOGGER.get("server").error("Idempotency Redis error", { error: err })),

					/**
					 * Authentication: API key OR JWT (delegated to auth service).
					 */
					async authenticate(ctx, route, req, res) {
						const authHeader = req.headers["authorization"];
						const apiKey = req.headers["x-api-key"] ||
							req.headers["x-api_key"] ||
							req.query.api_key;
						// Headers are preferred (a URL ends up in logs and proxies); the query forms still work
						const tlkey = req.headers["x-tl-token"] || req.query.tkn;
						const s2skey = req.headers["x-s2s-token"] || req.query.s2stkn;
						const serverIP = req.socket.localAddress || req.connection.localAddress;
						const serverHost = req.headers.host;
						const remoteIP = MISC.getClientIP(req);
						ctx.meta.remoteIP = remoteIP;//token verification below compares against it

						const appInfo = ctx.meta.appInfo;
						
						//console.log("AUTH_HEADERS", { authHeader, apiKey, s2skey, serverIP, serverHost, appInfo });

						let user = {};

						// One credential type per request: merging several would let a weaker one mix into a stronger identity
						const bearerPresent = !!(authHeader && authHeader.startsWith("Bearer "));
						if([!!tlkey, !!s2skey, !!apiKey, bearerPresent].filter(Boolean).length > 1) {
							throw new LogiksError(
								"Send only one credential type per request",
								400,
								"MULTIPLE_CREDENTIALS"
							);
						}

						//If Time and Use Limted token matches, auto-authenticate as app service user, 
						if(tlkey) {
							const payload = await ctx.call("auth.verifyTLToken", { token: tlkey });
							if(!payload) {
								throw new LogiksError(
									"Timelimited Token can be used only for server-to-server communication for limited API access",
									401,
									"INVALID_TL_TOKEN"
								);
							}
							
							if(payload.ip!=remoteIP) {
								throw new LogiksError(
									"TimeLimited Token can not be used from changing IP address",
									401,
									"INVALID_TL_TOKEN"
								);
							}

							user = {
								...(user || {}),
								id: appInfo.appid,
								tokenType: "tl",
								userId: "TL_"+crypto.createHash("sha256").update(tlkey).digest("hex").substring(0, 16),
								username: "TL Service User",
								tenantId: appInfo.appid,
								roles: ["service"],
								scopes: payload.scopes || ["/api/tenant:*"],
							};
						}

						//If S2S token matches, auto-authenticate as app service user, 
						//This is for limited access and only for server-to-server calls and limited by count
						if(s2skey) {
							// && appInfo && appInfo.s2stoken && s2skey === appInfo.s2stoken
							const payload = await ctx.call("auth.verifyS2SToken", { token: s2skey });
							if(!payload) {
								throw new LogiksError(
									"S2S Token can be used only for server-to-server communication for limited API access",
									401,
									"INVALID_S2S_TOKEN"
								);
							}
							
							if(payload.ip!=remoteIP) {
								throw new LogiksError(
									"S2S Token can not be used from changing IP address",
									401,
									"INVALID_S2S_TOKEN"
								);
							}

							user = {
								...(user || {}),
								id: appInfo.appid,
								tokenType: "s2s",
								userId: "S2S_"+crypto.createHash("sha256").update(s2skey).digest("hex").substring(0, 16),
								username: "S2S Service User",
								tenantId: appInfo.appid,
								roles: ["service"],
								scopes: payload.scopes || ["/api/tenant:*"],
							};
						}

						// --- API KEY AUTH ---
						if (apiKey) {
							const apiInfo = await AUTHKEY.getAPIKeyInfo(apiKey, "api");

							if(!apiInfo) {
								throw new LogiksError(
									"Invalid API key",
									401,
									"INVALID_API_KEY"
								);
							}

							// API keys can have global (wildcard) scopes if you want
							user = {
								...(user || {}),
								// apiKey,
								id: apiInfo.guid,
								userId: apiInfo.userId,
								username: apiInfo.userId,
								tenantId: apiInfo.guid,
								roles: apiInfo.roles,
								scopes: apiInfo.scopes,
							};
						}

						// --- JWT AUTH ---
						if (authHeader && authHeader.startsWith("Bearer ")) {
							const token = authHeader.slice(7);
							// Store raw token for logout usage
							ctx.meta.accessTokenRaw = token;

							try {
								const payload = await ctx.call("auth.verifyAccessToken", { token });
								user = {
									...(user || {}),
									id: payload.id,
									userId: payload.userId,
									sessionId: payload.sessionId,
									username: payload.username,
									privilege: payload.privilege,
									tenantId: payload.tenantId ? payload.tenantId : payload.guid,
									roles: payload.roles || [],
									scopes: payload.scopes || [],
									secure_hash: await ENCRYPTER.generateHash(token),
									deviceId: payload?.deviceId || "-",
									deviceType: payload?.deviceType || "web"
								};
							} catch (err) {
								console.error(err);
								throw new LogiksError(
									"Invalid or expired token",
									401,
									"INVALID_TOKEN"
								);
							}
						}
						if(Object.keys(user).length<=0) {
							user = null;
						}

						const isPublic = route?.opts?.authRequired === false;

						if (!user && !isPublic) {
							throw new LogiksError(
								"Authentication required",
								401,
								"NO_AUTH"
							);
						}
						
						if (user) {
							if(!user.guid) user.guid = user.tenantId;
							ctx.meta.user = user;
							ctx.meta.sessionId = user.sessionId;
							ctx.meta.tenantInfo = await TENANT.getTenantInfo(user.tenantId);
						}

						ctx.meta.serverIP = serverIP;
						ctx.meta.serverHost = serverHost;
						ctx.meta.remoteIP = remoteIP;

						return user || null;
					},

					/**
					 * Authorization with roles + tenant-aware scopes.
					 * After authentication.
					 */
					async authorize(ctx, route, req, res) {
						//Session Handling done here
						const sess = req.session;
						
						const ctxAction = ctx.params.req.$action;//OLD - ctx.action

						const user = ctx.meta.user;
						const actionName = ctxAction?.name;
						const requiredScopes = ctxAction?.meta?.scopes || [];

						// console.log("DUE_AUTHORIZATION", req.url, sess, ctx.meta, actionName, user.privilege, user.roles, user.scopes, requiredScopes);
						
						// Admin namespace requires a tenant admin or a platform admin. Which of the two an action needs
						// is decided inside the action, by admin.verifyAdmin.
						if (actionName && actionName.startsWith("admin.")) {
							const isTenantAdmin = !!user && ((Array.isArray(user.roles) && user.roles.includes("admin")) || ["root", "devroot", "admin"].includes(user.privilege));
							if (!isTenantAdmin && !_isPlatformAdmin(user)) {
								throw new LogiksError(
									"Forbidden",
									403,
									"FORBIDDEN_ADMIN_ONLY"
								);
							}
						}

						// TL and S2S tokens are limited to the actions CONFIG.token_access.tl / .s2s list; nothing is allowed when unlisted
						if (user && user.tokenType) {
							if (!_matchWhitelist(CONFIG.token_access?.[user.tokenType], actionName)) {
								throw new LogiksError(
									"This token type cannot call this API",
									403,
									"TOKEN_ACTION_NOT_ALLOWED"
								);
							}
						}

						// Per verified identity, in addition to the per-IP limit applied before authentication
						if (user && user.userId) {
							await this.applyDistributedRateLimit(ctx, route, req, res, `user:${user.tenantId}:${user.userId}`);
						}

						if (!this.hasTenantScope(user, requiredScopes)) {
							throw new LogiksError(
								"Missing required scopes",
								403,
								"INSUFFICIENT_SCOPE"
							);
						}

						return ctx;
					},

					// Tenant-aware scope matcher
					hasTenantScope(user, requiredScopes) {
						if (!requiredScopes || requiredScopes.length === 0) return true;
						if (!user) return false;

						const userScopes = Array.isArray(user.scopes) ? user.scopes : [];
						const tenantId = user.tenantId || "*";

						return requiredScopes.every((required) => {
							// required: "orders:read"
							const tenantScoped = `${tenantId}:${required}`;
							const tenantScopedMore = `${tenantId}:${required}:*`;
							const wildcardScoped = `*:${required}`;
							const wildcardScopedMore = `*:${required}:*`;

							return (
								userScopes.includes(tenantScoped) ||
								userScopes.includes(wildcardScoped) ||
								userScopes.includes(tenantScopedMore) ||
								userScopes.includes(wildcardScopedMore) ||
								userScopes.includes(required)
							);
						});
					},

					/**
					 * Redis-based distributed rate limit (per identifier).
					 */
					async applyDistributedRateLimit(ctx, route, req, res, identifier) {
						// Before authentication the only trustworthy identifier is the client IP: a header such as
						// x-api-key is attacker controlled and would give every fake key its own fresh bucket.
						const who = identifier || `ip:${ctx.meta.remoteIP || "unknown"}`;

						const key = `ratelimit:${who}`;
						const ttl = RATE_LIMIT_WINDOW_MS;

						let current;
						try {
							// One round trip: create the window key if absent, then count
							const results = await rateRedis.multi().set(key, 0, "PX", ttl, "NX").incr(key).exec();
							current = results[1][1];
						} catch (err) {
							LOGGER.get("server").error("Rate limit Redis error", { error: err });

							// Sessions and tokens live in the same Redis, so an outage already breaks login; fail closed unless told otherwise
							if(CONFIG.rate_limit_fail_closed === false) return;
							throw new LogiksError("Service temporarily unavailable", 503, "RATE_LIMIT_UNAVAILABLE");
						}

						if (current > RATE_LIMIT_MAX) {
							const retryAfterSec = Math.ceil(ttl / 1000);
							res.setHeader("Retry-After", retryAfterSec.toString());

							throw new LogiksError(
								"Too many requests",
								429,
								"TOO_MANY_REQUESTS"
							);
						}
					}
				}
			});

			setInterval(() => {
				//MAINBROKER.metrics && MAINBROKER.metrics.clean();
				MAINBROKER.ping().then(res => MAINBROKER.logger.info(res));
			}, 5 * 60 * 1000);

			// -------------------------
			// AUTO-LOAD SERVICES
			// -------------------------
			const servicesPath = path.resolve("./api/services");

			if (fs.existsSync(servicesPath)) {
				MAINBROKER.loadServices(servicesPath, "**/*.service.js");
				// fs.readdirSync(servicesPath).forEach((file) => {
				// 	if (file.endsWith(".js")) {
				// 		const filePath = path.join(servicesPath, file);
				// 		try {
				// 			MAINBROKER.loadService(filePath);
				// 			LOGGER.get("server").info(`Loaded service ${file}`);
				// 		} catch (err) {
				// 			LOGGER.get("server").error(`Failed loading service ${file}`, { error: err });
				// 			process.exit(1);
				// 		}
				// 	}
				// });
			} else {
				LOGGER.get("server").warn("No services directory found at ./api/services");
			}

			// -------------------------
			// GRACEFUL SHUTDOWN
			// -------------------------
			let shuttingDown = false;
			// exitCode is a number when called by us; signal handlers pass the signal name, which means a normal stop
			const shutdown = async (exitCode) => {
				const code = typeof exitCode === "number" ? exitCode : 0;
				if (shuttingDown) return;
				shuttingDown = true;

				LOGGER.get("server").info("Graceful shutdown initiated...");

				// MAINBROKER.stop() can hang on a dead transporter; never let that keep a broken process alive
				setTimeout(() => process.exit(code || 1), 10000).unref();

				try {
					//Before the broker stops, as data model hooks of a last write may need it
					await _DB.db_stopWriteBuffer();
					await MAINBROKER.stop();
					LOGGER.get("server").info("Broker stopped cleanly");
					process.exit(code);
				} catch (err) {
					LOGGER.get("server").error("Shutdown error", { error: err });
					process.exit(1);
				}
			};

			process.on("SIGINT", shutdown);
			process.on("SIGTERM", shutdown);

			// A rejected promise nobody awaited (a fire-and-forget log write whose database hiccuped, say) is a
			// failed operation, not a corrupted process. Node would otherwise turn it into an uncaught exception and
			// stop the whole server for every tenant, so it is logged and the server keeps running.
			process.on("unhandledRejection", (reason) => {
				console.error("UNHANDLED_REJECTION", reason);
				LOGGER.get("server").error("Unhandled promise rejection", { error: reason });
			});

			// A synchronous exception that nothing caught leaves the process in an unknown state, so it stops cleanly
			// with a failure code and the process manager starts a fresh one.
			process.on("uncaughtException", (err) => {
				console.error("UNCAUGHT_EXCEPTION", err);
				LOGGER.get("server").error("Uncaught Exception", { error: err });
				shutdown(1);
			});

			// -------------------------
			// START BROKER
			// -------------------------
			await MAINBROKER.start();
			LOGGER.get("server").info("AppServer server startup complete", {
				port: process.env.PORT || 3000
			});

			// console.log({
			// 	serializer: MAINBROKER.options.serializer,
			// 	transporter: MAINBROKER.options.transporter,
			// 	transporter_default: process.env.TRANSPORTER_SERIALIZER,
			// 	services: MAINBROKER.registry.getServiceList({ withActions: true })
			// });

		} catch (err) {
			console.error("❌ Fatal startup error:", err);
			process.exit(1);
		}
	}
};
