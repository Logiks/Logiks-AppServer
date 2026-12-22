/*
 * Webhooks Controller
 * This controls all external API endpoint provider for automation, cron jobs and data extractors
 * Works with Header Keys and IP Whitelisting
 * No Authentication System is required to use webhooks
 * 
 * */

const crypto = require("crypto");

//All queued webhooks share one queue
const QUEUE_TASK_KEY = "webhooks";

//Some brokers hold a publish until they are back, which would leave the sender waiting with no answer
const PUBLISH_TIMEOUT_MS = 5000;

function publishInTime(guid, message) {
    let timer;
    const timeout = new Promise((resolve, reject) => {
        timer = setTimeout(() => reject(new Error(`Queue did not answer in ${PUBLISH_TIMEOUT_MS}ms`)), PUBLISH_TIMEOUT_MS);
    });
    return Promise.race([QUEUE.publish(guid, QUEUE_TASK_KEY, message), timeout]).finally(() => clearTimeout(timer));
}

const SENSITIVE_HEADERS = ["authorization", "cookie", "set-cookie", "x-api-key", "x-webhook-auth"];

function redactHeaders(headers = {}) {
    const out = { ...headers };
    for (const k of Object.keys(out)) {
        if (SENSITIVE_HEADERS.includes(k.toLowerCase())) out[k] = "[REDACTED]";
    }
    return out;
}

//The log keeps at most 64 KB of the request, so a large body cannot bloat the table
function capPayload(obj) {
    const text = JSON.stringify(obj);
    return text.length > 65536 ? JSON.stringify({ truncated: true, preview: text.substring(0, 65000) }) : text;
}

function safeEqual(a, b) {
    if (a === null || a === undefined || b === null || b === undefined) return false;

    const x = Buffer.from(String(a)), y = Buffer.from(String(b));
    return x.length === y.length && crypto.timingSafeEqual(x, y);
}

//What a queued webhook carries to the consumer. Credentials stay behind: the request is already authenticated,
//and queue messages are stored by the broker and in log_queue.
function queueMessage(webhookInfo, ctx, logId) {
    const headers = _.omitBy(ctx.meta.headers || {}, (v, k) => SENSITIVE_HEADERS.includes(k.toLowerCase()));

    //Signed messages are verified after a JSON round trip, so send exactly what survives one
    return JSON.parse(JSON.stringify({
        func: webhookInfo.func_name,
        params: _.omit(ctx.params || {}, ["auth"]),
        meta: {
            appid: ctx.meta.appInfo?.appid,
            method: ctx.meta.method,
            remoteIP: ctx.meta.remoteIP,
            headers
        },
        keepLog: webhookInfo.keep_log,
        logId
    }));
}

//The queue consumer has no HTTP request, so handlers get a context with the same params and meta
async function queueContext(data) {
    const broker = SERVER.getBroker();
    const { appid, ...meta } = data.meta || {};
    if(appid) meta.appInfo = await BASEAPP.getAppInfo(appid);

    return {
        params: data.params,
        meta,
        broker,
        call: (action, params, opts = {}) => broker.call(action, params, { meta, ...opts }),
        emit: (...args) => broker.emit(...args),
        broadcast: (...args) => broker.broadcast(...args)
    };
}

module.exports = {

    initialize : function() {
        log_boot("\x1b[36m%s\x1b[0m","Webhook System Initialized");
    },

    //Runs the functions of webhooks that have use_queue set. Called from baseapp.js once QUEUE has connected.
    startQueueConsumer: async function() {
        if(!CONFIG.queue || CONFIG.queue.enable === false) return;

        QUEUE.registerQueue(QUEUE_TASK_KEY);
        try {
            await QUEUE.setupConsumer(QUEUE_TASK_KEY, WEBHOOKS.runQueued);
        } catch(e) {
            //The broker may still be connecting. An unhandled rejection here could take the server down.
            console.error("Webhook queue consumer not started, retrying in 10s:", e.message);
            setTimeout(() => WEBHOOKS.startQueueConsumer(), 10000).unref();
        }
    },

    //Throwing makes the queue retry the message
    runQueued: async function(data) {
        const time1 = process.hrtime.bigint();
        const updateLog = (fields) => _DB.db_updateQ("logdb", "log_webhooks", {
            latency_ms: Number(process.hrtime.bigint() - time1) / 1e6,
            ...fields
        }, {
            id: data.logId
        });

        try {
            const response = await MISC.executeFunctionByName(data.func, _.extend({}, data.params), await queueContext(data));

            await updateLog({
                status_code: "200",
                error_message: "",
                response_payload: (data.keepLog=="true"?JSON.stringify(response || {}):JSON.stringify({"msg": "Response hidden as per webhook settings"})),
            });

            //Only the status goes back, so log_queue does not keep a response that keep_log hides
            return { status: "success" };
        } catch(err) {
            console.warn("\x1b[31m%s\x1b[0m","QUEUED WEBHOOK FUNCTION EXECUTION FAILED", data.func, err);

            await updateLog({
                status_code: "500",
                error_message: "Webhook Function Execution Failed",
                response_payload: JSON.stringify({"error": "Webhook Function Execution Failed", "details": err.message}),
            });

            throw err;
        }
    },

    receiveRequest: async function(endpoint, ctx) {
        console.debug("\x1b[35m%s\x1b[0m","WEBHOOK RECIEVED", endpoint);
        const time1 = process.hrtime.bigint();

        const webhookData = await _DB.db_selectQ("appdb", "sys_webhooks", "*", { 
                endpointid: endpoint, 
                method: ctx.meta.method, 
                site: [[ctx.meta.appInfo.appid || "default", "*"], "IN"],
                blocked: "false" 
            });
        if(!webhookData || !webhookData.results || webhookData.results.length == 0) {
            // Nothing is stored for unknown endpoints, so random URLs cannot grow the log table
            console.warn("\x1b[31m%s\x1b[0m","WEBHOOK NOT FOUND OR BLOCKED", endpoint);

            return {
                "status": "error",
                "message": "Webhook Not Found or Blocked"
            }
        }

        const logRecord = await _DB.db_insertQ1("logdb", "log_webhooks", _.extend({
            appid: ctx.meta?.appInfo?.appid || "unknown", 
            webhook: endpoint, 
            method: ctx.meta.method, 
            ip_address: ctx.meta.remoteIP || "0.0.0.0", 
            user_agent: ctx.meta.headers["user-agent"] || "",
            latency_ms: 0, 
            status_code: 0, 
            request_payload: capPayload({
                query: _.omit(ctx.query || {}, ["auth"]), 
                params: _.omit(ctx.params || {}, ["auth"]), 
                headers: redactHeaders(ctx.headers), 
            }), 
            response_payload: JSON.stringify({}),
        }, MISC.generateDefaultDBRecord(ctx, false)));
        // console.log("LOG RECORD ID", logRecord.insertId);
        
        // params, 
        
        const webhookInfo = webhookData.results[0];
        var response  = {};

        // A webhook without an auth key would be open to the whole internet, so one is required unless the config allows it
        if(!webhookInfo.authkey || webhookInfo.authkey == "") {
            if(!(CONFIG.webhooks && CONFIG.webhooks.allow_unauthenticated === true)) {
                _DB.db_updateQ("logdb", "log_webhooks", {
                    guid: webhookInfo.guid,
                    latency_ms: Number(process.hrtime.bigint() - time1) / 1e6,
                    status_code: "401",
                    error_message: "Webhook has no auth key configured",
                    response_payload: JSON.stringify({"error": "Webhook has no auth key configured"}),
                }, {
                    id: logRecord.insertId
                });

                return {
                    "status": "error",
                    "message": "Unauthorized: this webhook has no auth key configured"
                }
            }
        }

        // A webhook with an ip_whitelist (JSON array or comma separated IPs / CIDR ranges) only answers those addresses
        if(AUTHKEY.parseWhitelist(webhookInfo.ip_whitelist).length > 0 && !AUTHKEY.ipInList(ctx.meta.remoteIP, webhookInfo.ip_whitelist)) {
            console.warn("\x1b[31m%s\x1b[0m","WEBHOOK IP NOT ALLOWED", endpoint, ctx.meta.remoteIP);

            _DB.db_updateQ("logdb", "log_webhooks", {
                guid: webhookInfo.guid,
                latency_ms: Number(process.hrtime.bigint() - time1) / 1e6,
                status_code: "403",
                error_message: "IP address not allowed",
                response_payload: JSON.stringify({"error": "IP address not allowed"}),
            }, {
                id: logRecord.insertId
            });

            return {
                "status": "error",
                "message": "Forbidden: IP address not allowed"
            }
        }

        if(webhookInfo.authkey && webhookInfo.authkey != "") {
            const reqAuthKey = ctx.meta.headers["x-webhook-auth"] || ctx.query?.auth || ctx.params.auth || "";
            if(!safeEqual(reqAuthKey, webhookInfo.authkey)) {
                console.warn("\x1b[31m%s\x1b[0m","WEBHOOK AUTH FAILED", endpoint);

                _DB.db_updateQ("logdb", "log_webhooks", {
                    guid: webhookInfo.guid,
                    latency_ms: Number(process.hrtime.bigint() - time1) / 1e6,
                    status_code: "401",
                    error_message: "Unauthorized: Invalid Auth Key",
                    response_payload: JSON.stringify({"error": "Unauthorized: Invalid Auth Key"}),
                }, {
                    id: logRecord.insertId
                });

                return {
                    "status": "error",
                    "message": "Unauthorized: Invalid Auth Key"
                }
            }
        }
        var webhookRules = webhookInfo.validations || {};
        if(typeof webhookRules == "string") {
            try { webhookRules = JSON.parse(webhookRules); } catch(e) { webhookRules = {}; }
        }
        var vStatus = VALIDATIONS.validateRule(ctx.params, webhookRules);
        if (!vStatus.status) {
            console.warn("\x1b[31m%s\x1b[0m","WEBHOOK VALIDATION FAILED", endpoint, vStatus.errors);

            _DB.db_updateQ("logdb", "log_webhooks", {
                guid: webhookInfo.guid,
                latency_ms: Number(process.hrtime.bigint() - time1) / 1e6,
                status_code: "400",
                error_message: "Input Validation Failed",
                response_payload: JSON.stringify({"error": "Input Validation Failed", "details": vStatus.errors}),
            }, {
                id: logRecord.insertId
            });

            return {
                "status": "error",
                "message": "Input Validation Failed",
                "errors": vStatus.errors
            }
        }
        //params
        
        if(webhookInfo.func_name && webhookInfo.func_name != "") {
            if(webhookInfo.use_queue === "true") {
                const updateLog = (fields) => _DB.db_updateQ("logdb", "log_webhooks", {
                    guid: webhookInfo.guid,
                    latency_ms: Number(process.hrtime.bigint() - time1) / 1e6,
                    ...fields
                }, {
                    id: logRecord.insertId
                });

                //Written before publishing, so it cannot overwrite the result of a quick consumer
                await updateLog({ status_code: "202", response_payload: JSON.stringify({"msg": "Queued"}) });

                let published = false;
                try {
                    published = await publishInTime(webhookInfo.guid, queueMessage(webhookInfo, ctx, logRecord.insertId));
                } catch(err) {
                    console.error("WEBHOOK QUEUE PUBLISH FAILED", endpoint, err);
                }

                //Not run inline instead: that would put the load back on this request. 503 tells the sender to retry.
                if(published === false) {
                    await updateLog({
                        status_code: "503",
                        error_message: "Queue Unavailable",
                        response_payload: JSON.stringify({"error": "Queue Unavailable"}),
                    });
                    ctx.meta.$statusCode = 503;

                    return {
                        "status": "error",
                        "message": "Queue Unavailable, retry later"
                    }
                }

                ctx.meta.$statusCode = 202;

                return {
                    "status": "accepted"
                }
            }

            try {
                const funcResponse = await MISC.executeFunctionByName(webhookInfo.func_name, _.extend({}, ctx.params || webhookInfo.params || {}), ctx);
                response = funcResponse;

                _DB.db_updateQ("logdb", "log_webhooks", {
                    guid: webhookInfo.guid,
                    latency_ms: Number(process.hrtime.bigint() - time1) / 1e6,
                    status_code: "200",
                    response_payload: (webhookInfo.keep_log=="true"?JSON.stringify(response):JSON.stringify({"msg": "Response hidden as per webhook settings"})),
                }, {
                    id: logRecord.insertId
                });
                
                if(!response) response = {"status": "failed", "data": response};

                if(!response.status) response.status = "success"
                
                return response;
            } catch(err) {
                console.warn("\x1b[31m%s\x1b[0m","WEBHOOK FUNCTION EXECUTION FAILED", endpoint, err);

                _DB.db_updateQ("logdb", "log_webhooks", {
                    guid: webhookInfo.guid,
                    latency_ms: Number(process.hrtime.bigint() - time1) / 1e6,
                    status_code: "500",
                    error_message: "Webhook Function Execution Failed",
                    response_payload: JSON.stringify({"error": "Webhook Function Execution Failed", "details": err.message}),
                }, {
                    id: logRecord.insertId
                });

                return {
                    "status": "error",
                    "message": "Webhook Function Execution Failed",
                    "errors": err.message
                }
            }
        } else {
            console.warn("\x1b[31m%s\x1b[0m","WEBHOOK FUNCTION NOT DEFINED", endpoint);

            _DB.db_updateQ("logdb", "log_webhooks", {
                guid: webhookInfo.guid,
                latency_ms: Number(process.hrtime.bigint() - time1) / 1e6,
                status_code: "500",
                error_message: "Webhook Function Not Defined",
                response_payload: JSON.stringify({"error": "Webhook Function Not Defined", "details": "No handler function registered for this webhook"}),
            }, {
                id: logRecord.insertId
            });

            return {
                "status": "error",
                "message": "Webhook Function Not Defined",
            }
        }
    }
}
