/*
 * Webhooks Controller
 * This controls all external API endpoint provider for automation, cron jobs and data extractors
 * Works with Header Keys and IP Whitelisting
 * No Authentication System is required to use webhooks
 * 
 * */

const crypto = require("crypto");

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

module.exports = {

    initialize : function() {
        log_boot("\x1b[36m%s\x1b[0m","Webhook System Initialized");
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

        if(webhookInfo.authkey && webhookInfo.authkey != "") {
            const reqAuthKey = ctx.meta.headers["x-webhook-auth"] || ctx.query.auth || ctx.params.auth || "";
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
