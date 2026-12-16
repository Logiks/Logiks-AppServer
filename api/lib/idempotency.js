"use strict";

/**
 * Idempotency keys for the HTTP gateway.
 *
 * A client sends "Idempotency-Key: <unique id per user action>" on a POST/PUT/PATCH/DELETE and repeats
 * the same id when it re-sends that action. The action runs at most once per key:
 *   finished            -> the stored response is returned, with "Idempotent-Replayed: true"
 *   still running       -> 409 IDEMPOTENCY_IN_PROGRESS
 *   timed out / failed  -> 409 IDEMPOTENCY_OUTCOME_UNKNOWN, it may have written something
 *   different payload   -> 422 IDEMPOTENCY_KEY_REUSED
 * A request which was rejected before it could do anything (4xx, no node, queue full) frees its key.
 * Requests without the header are not touched.
 */

const crypto = require("crypto");
const { MoleculerError } = require("moleculer").Errors;

const METHODS = ["POST", "PUT", "PATCH", "DELETE"];
const NEVER_RAN = ["SERVICE_NOT_FOUND", "SERVICE_NOT_AVAILABLE", "QUEUE_FULL"];
const MAX_KEY_LENGTH = 255;
const MAX_STORED_BYTES = 1024 * 1024;

const num = (v, d) => Number(v) > 0 ? Number(v) : d;
//How long a key is remembered
const keepSeconds = () => num(process.env.IDEMPOTENCY_TTL_SECONDS, 24 * 3600);
//A lock left by a gateway which died mid request. Longer than any node waits for a call
const PENDING_SECONDS = 15 * 60;

const sha256 = (v) => crypto.createHash("sha256").update(v).digest("hex");

//JSON with sorted keys, so the same payload always hashes the same
function stableStringify(value) {
	if(value && typeof value.toJSON === "function") value = value.toJSON();
	if(value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
	if(Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`;
	return `{${Object.keys(value).sort().filter(k => value[k] !== undefined)
		.map(k => `${JSON.stringify(k)}:${stableStringify(value[k])}`).join(",")}}`;
}

function fingerprint(req, params) {
	const { $req, $res, ...rest } = params || {};
	const meta = req.$ctx.meta;
	//Uploaded files are not in params, their name and size stand in for them
	const files = [].concat(meta.file || [], meta.files || []).map(f => [f.fieldname, f.originalname, f.size]);
	return sha256(stableStringify({ params: rest, files, fields: meta.fields }));
}

function storageKey(req, actionName, clientKey) {
	const { user, appInfo } = req.$ctx.meta;
	const path = String(req.originalUrl || req.url).split("?")[0];
	return "idempotency:" + sha256(stableStringify([appInfo?.appid, user.tenantId, user.userId, req.method, actionName, path, clientKey]));
}

const reject = (message, code, type) => new MoleculerError(message, code, type);

/**
 * Methods which override those of moleculer-web. getRedis returns an ioredis client.
 */
module.exports = function(ApiService, getRedis, onError = () => {}) {
	const base = ApiService.methods;

	async function claim(redis, key, record) {
		try {
			//The record can expire between the two commands, so try the claim again once
			for(let i = 0; i < 2; i++) {
				if(await redis.set(key, JSON.stringify(record), "EX", PENDING_SECONDS, "NX")) return null;
				const found = await redis.get(key);
				if(found) return JSON.parse(found);
			}
		} catch (err) {
			onError(err);
		}
		//The caller asked for protection against running twice, so do not run without it
		throw reject("Service temporarily unavailable", 503, "IDEMPOTENCY_UNAVAILABLE");
	}

	//After the action ran a Redis problem must not turn its response into an error
	async function settle(redis, key, record) {
		try {
			if(record) await redis.set(key, JSON.stringify(record), "EX", keepSeconds());
			else await redis.del(key);
		} catch (err) {
			onError(err);
		}
	}

	function replay(service, req, res, saved) {
		const meta = req.$ctx.meta;
		if(saved.statusCode) meta.$statusCode = saved.statusCode;
		if(saved.responseType) meta.$responseType = saved.responseType;
		if(saved.responseHeaders) meta.$responseHeaders = saved.responseHeaders;
		if(saved.location) meta.$location = saved.location;
		res.setHeader("Idempotent-Replayed", "true");
		base.sendResponse.call(service, req, res, saved.data, req.$endpoint.action);
		return true;
	}

	return {
		sendResponse(req, res, data, action) {
			if(req.$idempotency) req.$idempotency.response = { data };
			return base.sendResponse.call(this, req, res, data, action);
		},

		async callAction(route, actionName, req, res, params, isStream) {
			const run = () => base.callAction.call(this, route, actionName, req, res, params, isStream);
			const clientKey = req.headers["idempotency-key"];

			//Only for signed in callers: a stored response must never reach somebody else
			if(clientKey === undefined || !METHODS.includes(req.method) || !req.$ctx.meta.user?.userId || isStream) return run();

			if(!clientKey || clientKey.length > MAX_KEY_LENGTH) {
				throw reject(`Idempotency-Key must be 1 to ${MAX_KEY_LENGTH} characters`, 400, "IDEMPOTENCY_KEY_INVALID");
			}

			const redis = getRedis();
			const key = storageKey(req, actionName, clientKey);
			const hash = fingerprint(req, params);

			const found = await claim(redis, key, { state: "pending", hash });
			if(found) {
				if(found.hash !== hash) throw reject("This Idempotency-Key was already used for a different request", 422, "IDEMPOTENCY_KEY_REUSED");
				if(found.state === "pending") {
					res.setHeader("Retry-After", "5");
					throw reject("This request is still being processed", 409, "IDEMPOTENCY_IN_PROGRESS");
				}
				if(found.state === "unknown") throw reject("An earlier attempt timed out or failed and may have been applied. Check before sending it again with a new key", 409, "IDEMPOTENCY_OUTCOME_UNKNOWN");
				if(!found.response) throw reject("This request was already completed, its response was not kept", 409, "IDEMPOTENCY_COMPLETED");
				return replay(this, req, res, found.response);
			}

			req.$idempotency = {};
			let result;
			try {
				result = await run();
			} catch (err) {
				const rejected = NEVER_RAN.includes(err?.type) || (err?.code >= 400 && err.code < 500 && err.code !== 408);
				await settle(redis, key, rejected ? null : { state: "unknown", hash });
				throw err;
			}

			const meta = req.$ctx.meta;
			const data = req.$idempotency.response?.data;
			let response = {
				data,
				statusCode: meta.$statusCode,
				responseType: meta.$responseType,
				responseHeaders: meta.$responseHeaders,
				location: meta.$location
			};
			//Streams, buffers and very large responses are not kept, the key still blocks a second run
			if(!req.$idempotency.response || Buffer.isBuffer(data) || typeof data?.pipe === "function") response = null;
			else if(Buffer.byteLength(JSON.stringify(response)) > MAX_STORED_BYTES) response = null;

			await settle(redis, key, { state: "done", hash, response });
			return result;
		}
	};
};
