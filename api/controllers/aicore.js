//AICore provides the AI Layer used across the platform by core and plugins
//This layer itself forms the 4th Layer for T4 archicture of Logiks
//It is an agentic AI Layer that with help of connected LLM can fully operate with the AppServer
//It is controlled by policy controls of the AICore

const { createEngines } = require("./aicore/index.js");
const AGENT_LOOP = require("./aicore/agentLoop.js");
const KNOWLEDGE = require("./knowledge.js");
//Not named TOOLING: that is the global for api/controllers/tooling.js (the tooling server client)
const MCP_TOOLING = require("./aicore/tooling.js");
const PERSONAS = require("./aicore/personas.js");
const AGENTS = require("./aicore/agents.js");
const TASKS = require("./aicore/tasks.js");
const CONVERSATIONS = require("./aicore/conversations.js");
const BASICS = require("./aicore/basics.js");
const detectIntent = require("./aicore/intentDetector.js");
const { classifyIntent } = detectIntent;
const LOCAL_WORKER = require("./aicore/localWorker.js");

const QUEUE_TASK_KEY = "aicore.agent.run";

var ENGINES = [];
var RESILIENCE_CONFIG = {};
var INTENT_AGENT_MAP = {};
var DEFAULT_AGENT = null;

module.exports = {

    initialize: function() {
        if(!(CONFIG.aicore && CONFIG.aicore.enabled)) {
            console.warn("\x1b[31m%s\x1b[0m","AICore Disabled");
            return true;
        }

        const engineConfigs = normalizeEngineConfig(CONFIG.aicore);
        ENGINES = createEngines(engineConfigs);

        RESILIENCE_CONFIG = {
            retry: CONFIG.aicore.retry || {},
            breaker: CONFIG.aicore.breaker || {}
        };

        INTENT_AGENT_MAP = CONFIG.aicore.intentAgentMap || {};
        DEFAULT_AGENT = CONFIG.aicore.defaultAgent || null;

        BASICS.configure(ENGINES, RESILIENCE_CONFIG);

        if(ENGINES.length === 0) {
            console.warn("\x1b[31m%s\x1b[0m","AICore Enabled but no supported engines configured");
        } else {
            log_boot("\x1b[36m%s\x1b[0m", `AICore Initialized - engines: ${ENGINES.map(e => e.key).join(", ")}`);
        }

        return true;
    },

    //Registers this node as a consumer of queued agent runs (execution_mode
    //"queue"). Called from baseapp.js's postInitalization(), after every
    //controller - including QUEUE - has had a chance to finish connecting.
    //When the run was dispatched from a task (payload.taskId set - see
    //AICORE.queueAgentRun and aicore/tasks.js), reports the outcome back
    //onto that task row so its status/result reflect what actually happened.
    startQueueConsumer: async function() {
        if(!(CONFIG.aicore && CONFIG.aicore.enabled)) return;

        QUEUE.registerQueue(QUEUE_TASK_KEY);
        await QUEUE.setupConsumer(QUEUE_TASK_KEY, async function(payload) {
            const ctx = { meta: { user: payload.user || {} } };
            const guid = payload.user?.guid;

            try {
                const result = await AGENT_LOOP.runTurn(ENGINES, RESILIENCE_CONFIG, payload.sessId, payload.agentCode, payload.message, ctx);

                if (payload.taskId) {
                    if (result.status === "success") {
                        await TASKS.complete(guid, payload.taskId, result.message, ctx);
                    } else {
                        await TASKS.fail(guid, payload.taskId, result.message || result.status, ctx);
                    }
                }

                return result;
            } catch (err) {
                if (payload.taskId) {
                    await TASKS.fail(guid, payload.taskId, err.message || String(err), ctx);
                }
                throw err;
            }
        });
    },

    getTools: MCP_TOOLING,
    personas: PERSONAS,
    knowledge: KNOWLEDGE,
    agents: AGENTS,
    tasks: TASKS,

    //Entry point for a normal, synchronous chat turn. Resolves an agent
    //either explicitly (moduleId) or via intentDetector against the
    //configured intent->agent map, falling back to CONFIG.aicore.defaultAgent.
    sendMessage: async function(message, sessId, moduleId, params, ctx) {
        if(!sessId) sessId = UNIQUEID.generate(10);

        const agentCode = moduleId || await resolveAgent(message, ctx) || DEFAULT_AGENT;
        if(!agentCode) {
            return { sessId, status: "error", response: null, message: "No agent resolved for this request" };
        }

        try {
            return await runInLane(agentCode, message, sessId, ctx);
        } catch(err) {
            console.error("AICore.sendMessage failed", err);
            return { sessId, status: "error", response: null, message: err.message || String(err) };
        }
    },

    //Runs an agent turn and waits for it. Where it runs follows the agent's execution_mode: in this process
    //("inline", the default, and "queue", which is chosen per call by queueAgentRun / ?async=true), or in a
    //worker thread of this machine ("local_worker", see aicore/localWorker.js). The result is the same either way.
    runAgent: async function(agentCode, message, sessId, ctx) {
        if(!sessId) sessId = UNIQUEID.generate(10);
        return await runInLane(agentCode, message, sessId, ctx);
    },

    //Always in this process, whatever the agent's execution_mode. This is what the local worker itself calls.
    runAgentInline: async function(agentCode, message, sessId, ctx) {
        if(!sessId) sessId = UNIQUEID.generate(10);
        return await AGENT_LOOP.runTurn(ENGINES, RESILIENCE_CONFIG, sessId, agentCode, message, ctx);
    },

    //Publishes an agent run to the cross-node queue for async/distributed
    //execution - picked up by whichever node's startQueueConsumer() is
    //listening, with the existing QUEUE implementation's retry + dead-letter.
    //taskId is optional - set when this run is a task's execution (see
    //aicore/tasks.js), so startQueueConsumer can report the outcome back
    //onto that task row once the run finishes.
    queueAgentRun: async function(agentCode, message, sessId, ctx, taskId) {
        if(!sessId) sessId = UNIQUEID.generate(10);
        const guid = ctx?.meta?.user?.guid;

        // Only identity travels through the queue, never tokens or session internals
        const user = _.pick(ctx?.meta?.user || {}, ["guid", "userId", "username", "tenantId", "roles", "scopes", "privilege"]);

        const published = await QUEUE.publish(guid, QUEUE_TASK_KEY, {
            sessId, agentCode, message, user, taskId: taskId || null
        });
        //QUEUE.publish answers false (rather than throwing) when the queue is off or cannot sign; nothing will ever run it then
        if(published === false) throw new LogiksError("The queue is not available, so this run was not scheduled", 503, "QUEUE_UNAVAILABLE");

        return { sessId, status: "queued", taskId: taskId || null };
    },

    sessionHistory: async function(guid, sessId, userId = null) {
        return await CONVERSATIONS.history(guid, sessId, userId);
    },

    // -----------------------------------------------------------------
    // Knowledge ingestion - extracts a file's text via KNOWLEDGE.extract(),
    // then hands it to the knowledge base's Vector-Gateway, which chunks and
    // embeds it itself (so no embed() call here). Extraction goes through the
    // tooling server and throws if that isn't configured; a file with no text
    // comes back as { ingested: false }.
    //
    // A stored image (a files_tbl id whose type is image/*) is not extracted: a vision model describes it and
    // transcribes the text in it (BASICS.imageToText), and that text is what the base indexes. The payload then
    // carries kind: "image" and the mimeType. This needs an engine that takes images (Claude, OpenAI).
    //
    // opts: { docId (default: filePath), payload, replace, chunkSize, chunkOverlap }
    // -----------------------------------------------------------------

    ingestKnowledge: async function(knowledgeCode, filePath, ctx, opts = {}) {
        const guid = ctx?.meta?.user?.guid;

        const image = await storedImage(guid, filePath);
        const content = image
            ? (await BASICS.imageToText({ fileId: filePath }, ctx)).text
            : await KNOWLEDGE.extract(guid, filePath, ctx);
        if (!content || !content.trim()) return { ingested: false, docId: null, content: null };

        const docId = opts.docId || String(filePath);
        const payload = _.extend({ source: String(filePath) }, image ? { kind: "image", mimeType: image.mimeType } : {}, opts.payload);
        const result = await KNOWLEDGE.ingest(guid, knowledgeCode, docId, content, payload, opts);
        return { ingested: true, docId, content, result, kind: image ? "image" : "text" };
    },

    // -----------------------------------------------------------------
    // Basic utilities - single-shot, no persona/agent setup required.
    // See api/controllers/aicore/basics.js.
    // -----------------------------------------------------------------

    //summerize(input, ctx) - input: a content item, or an array of them
    //(string | {fileId} | {attachment} | {text} | {mimeType, data}).
    summerize: async function(attachment = [], ctx) {
        return await BASICS.summerize(attachment, ctx);
    },

    //extract(content, payload, ctx) - payload is a template object; every
    //key in it is a field to extract, returned with matched values filled in.
    extract: async function(content, payload = {}, ctx) {
        return await BASICS.extract(content, payload, ctx);
    },

    //extractFromSource(source, payload, ctx, opts) - source: a files_tbl id, a
    //path_uri under the upload root, or an http(s) URL. The text is pulled out
    //via the tooling server, then run through extract(content, payload).
    //Returns { content, data }; data is null when payload is empty/omitted
    //(raw extraction only), and both are null/empty when the file has no text.
    //opts.rawOnly = true skips the AI step. Throws if tooling isn't configured
    //or the extraction fails.
    extractFromSource: async function(source, payload = {}, ctx, opts = {}) {
        const guid = ctx?.meta?.user?.guid;

        const content = await KNOWLEDGE.extract(guid, source, ctx);
        if (!content) return { content: null, data: null };

        if (opts.rawOnly || !payload || !Object.keys(payload).length) return { content, data: null };

        const data = await BASICS.extract(content, payload, ctx);
        return { content, data };
    },

    //extractContent(source, ctx) -> raw text of a file id / path / URL (or null)
    extractContent: async function(source, ctx) {
        return await KNOWLEDGE.extract(ctx?.meta?.user?.guid, source, ctx);
    },

    //classify(input, categories, ctx) -> { category, reason }
    classify: async function(input, categories = [], ctx) {
        return await BASICS.classify(input, categories, ctx);
    },

    //translate(input, targetLang, ctx) -> { text }
    translate: async function(input, targetLang, ctx) {
        return await BASICS.translate(input, targetLang, ctx);
    },

    //generate(prompt, params, ctx) -> { text } - raw single-shot completion.
    generate: async function(prompt, params = {}, ctx) {
        return await BASICS.generate(prompt, params, ctx);
    },

    //moderate(input, ctx) -> { flagged, categories, reason }
    moderate: async function(input, ctx) {
        return await BASICS.moderate(input, ctx);
    },

    //describe(attachment, ctx) -> { description } - vision, image input only.
    describe: async function(attachment, ctx) {
        return await BASICS.describe(attachment, ctx);
    },

    //ocr(attachment, ctx) -> { text } - vision, image input only.
    ocr: async function(attachment, ctx) {
        return await BASICS.ocr(attachment, ctx);
    },

    //queryNL(question, dbkey, ctx) -> { answer, data, status } - natural
    //language over the Logiks JSON query DSL (query_schema/query_results/...).
    queryNL: async function(question, dbkey = "appdb", ctx) {
        return await BASICS.queryNL(question, dbkey, ctx);
    },

    //embed(input, ctx) -> { vectors, engineKey } - first configured engine
    //that implements embeddings (today: openai only).
    embed: async function(input, ctx, params = {}) {
        return await BASICS.embed(input, ctx, params);
    },
}

//Accepts both the legacy {enabled, engine, config} shape (what the
//committed config.json actually has) and the new {enabled, engines: [...]}
//multi-engine shape, so existing deployments keep working unchanged.
function normalizeEngineConfig(aicoreConfig) {
    if(Array.isArray(aicoreConfig.engines)) return aicoreConfig.engines;

    if(aicoreConfig.engine) {
        return [{ key: aicoreConfig.engine, driver: aicoreConfig.engine, priority: 1, config: aicoreConfig.config || {} }];
    }

    return [];
}

//{ mimeType } when filePath is a stored file (files_tbl id) of an image type, else null. Only the row is read here,
//not the file, so a large document costs nothing extra on its way to the text extraction.
async function storedImage(guid, filePath) {
    if (!guid || !/^\d+$/.test(String(filePath))) return null;
    const result = await _DB.db_selectQ("appdb", "files_tbl", "file_mime", { guid, id: filePath, blocked: "false" }, {});
    const mime = result?.results?.[0]?.file_mime || "";
    return mime.startsWith("image/") ? { mimeType: mime } : null;
}

//The lane an agent runs in, by its execution_mode. A local worker that cannot be started falls back to running
//inline (with a warning) rather than failing the turn; an error from the worker's own run is the turn's error.
async function runInLane(agentCode, message, sessId, ctx) {
    const guid = ctx?.meta?.user?.guid;
    const agent = guid ? await AGENTS.get(guid, agentCode) : null;

    if(agent?.execution_mode === "local_worker" && typeof WORKERS !== "undefined") {
        try {
            WORKERS.loadWorker(LOCAL_WORKER.WORKER_NAME);
        } catch(err) {
            console.warn(`AICore: local worker unavailable (${err.message}), running '${agentCode}' inline`);
            return await AGENT_LOOP.runTurn(ENGINES, RESILIENCE_CONFIG, sessId, agentCode, message, ctx);
        }

        return await LOCAL_WORKER.run(agentCode, message, sessId, ctx, {
            tools: MCP_TOOLING.list(ctx, (await personaToolsOf(guid, agent))),
            runTool: MCP_TOOLING.run,
            timeoutMs: agent.timeout_ms ? Number(agent.timeout_ms) * 4 + 30000 : undefined
        });
    }

    return await AGENT_LOOP.runTurn(ENGINES, RESILIENCE_CONFIG, sessId, agentCode, message, ctx);
}

//The tools a persona allows (empty = all the caller can use), so a job carries no more than the run may call
async function personaToolsOf(guid, agent) {
    const persona = await PERSONAS.get(guid, agent.persona_code);
    return persona?.allowed_tools || null;
}

//Rules first (no model call), then the model chooses among the intents that have an agent - see aicore/intentDetector.js
async function resolveAgent(message, ctx) {
    const byRule = resolveAgentFromIntent(message);
    if(byRule) return byRule;

    if(CONFIG.aicore?.intent?.llm === false || ENGINES.length === 0) return null;

    const found = await classifyIntent(message, INTENT_AGENT_MAP, CONFIG.aicore?.intentDescriptions, BASICS.classify, ctx);
    return found ? found.agent : null;
}

function resolveAgentFromIntent(message) {
    const detected = detectIntent(message, CONFIG.aicore?.intentRules);
    if(detected.intent === "unknown") return null;
    return INTENT_AGENT_MAP[detected.intent] || null;
}
