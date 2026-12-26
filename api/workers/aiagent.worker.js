/*
 * Optional local-worker lane for AICore agents (execution_mode: "local_worker").
 * Loaded by api/helpers/workers.js, either as a worker_thread or a forked
 * process depending on WORKER_MODE.
 *
 * IMPORTANT SCOPE NOTE: worker_threads/child_process each start a fresh
 * Node context - none of the main process's globals (CONFIG, _DB, AICORE,
 * ...) exist here automatically. Re-running the FULL app bootstrap
 * (api/baseapp.js's initializeApplication(), which also starts the
 * Moleculer broker and HTTP listeners) would be wrong inside a worker, so
 * this file does a deliberately PARTIAL bootstrap: just the helpers and
 * config AICore's agent loop actually needs (CONFIG, lodash, _DB, _CACHE,
 * MISC, UNIQUEID), then requires the aicore controller tree directly.
 *
 * Consequence: there is no Moleculer broker here, so tools are not run in
 * this worker. A job carries the tool list the caller may use, and every tool
 * call is sent to the main process, which runs it with the caller's own
 * context and sends the result back (see aicore/localWorker.js). "queue" (the
 * NATS lane, which runs inside a full app process) remains the distributed
 * lane; this one is for a turn that should not run on the request loop.
 */

const { parentPort } = require("worker_threads");
const path = require("path");

bootstrap();

function bootstrap() {
    //log_system / log_boot / log_throttled in this worker print on the main console (api/helpers/workerLog.js)
    require(path.resolve(__dirname, "../helpers/workerLog")).install(send, "aiagent");

    global._ENV = { SERVICES: [], HELPERS: [], CONTROLLERS: [], CONTROLLERS_PUBLIC: [] };
    global._ = require("lodash");
    global.fs = require("fs");
    global.path = path;
    global.axios = require("axios");
    global.moment = require("moment");
    global.crypto = require("crypto");
    global.ROOT_PATH = path.resolve(__dirname, "../../");

    require("dotenv").config({ quiet: true });

    const packageConfig = require(path.join(global.ROOT_PATH, "package.json"));
    //CONFIG_FILE is relative to the project root (as in index.js), not to this folder
    const tempConfig = process.env.CONFIG_TYPE === "LOCAL" ? require(path.resolve(global.ROOT_PATH, process.env.CONFIG_FILE)) : {};
    const systemConfig = require(path.join(global.ROOT_PATH, "system.json"));
    global.CONFIG = _.extend({}, tempConfig, systemConfig, packageConfig, {
        SERVER_ID: process.env.SERVER_ID,
        ROOT_PATH: global.ROOT_PATH
    });

    require(path.join(global.ROOT_PATH, "api/commons"));

    //Only the helpers AICore's agent loop actually touches - not the full
    //api/helpers/ autoload, to keep this worker's footprint small.
    global.MISC = require(path.join(global.ROOT_PATH, "api/helpers/misc.js"));
    global.UNIQUEID = require(path.join(global.ROOT_PATH, "api/helpers/uniqueid.js"));
    global._DB = require(path.join(global.ROOT_PATH, "api/helpers/_db.js"));
    if (typeof global._DB.initialize === "function") global._DB.initialize();

    global._CACHE = require(path.join(global.ROOT_PATH, "api/cache.js"));

    global.AICORE = require(path.join(global.ROOT_PATH, "api/controllers/aicore.js"));
    global.LOCAL_WORKER = require(path.join(global.ROOT_PATH, "api/controllers/aicore/localWorker.js"));

    //What knowledge search needs: the knowledge controller (its sources use AICORE for embeddings) and the tooling client
    global.KNOWLEDGE = require(path.join(global.ROOT_PATH, "api/controllers/knowledge.js"));
    global.TOOLING = require(path.join(global.ROOT_PATH, "api/controllers/tooling.js"));
    global.LogiksError = global.LogiksError || class LogiksError extends Error {};

    ready();
}

async function ready() {
    await _CACHE.initialize();
    AICORE.initialize();

    //The job protocol (run the turn, forward tool calls to the main process) is in aicore/localWorker.js
    onMessage(LOCAL_WORKER.createHandler(send, (sessId, agentCode, message, ctx) => AICORE.runAgentInline(agentCode, message, sessId, ctx), require(path.join(global.ROOT_PATH, "api/controllers/aicore/tooling.js"))));
}

function send(msg) {
    if (parentPort) parentPort.postMessage(msg);
    else process.send(msg);
}

function onMessage(handler) {
    if (parentPort) parentPort.on("message", handler);
    else process.on("message", handler);
}
