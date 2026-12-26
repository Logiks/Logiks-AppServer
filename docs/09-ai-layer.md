# 9. AI Layer

> Audience: **app developers** building AI-powered microapps, **platform engineers** configuring AI engines, **architects** evaluating Logiks' AI posture.

The AI Layer is named **AICore** — the 4th tier of Logiks' T4 architecture, implemented in this repo at [api/controllers/aicore.js](../api/controllers/aicore.js) plus the module tree under [api/controllers/aicore/](../api/controllers/aicore/). AICore is *the* agentic platform of Logiks: it owns persona/agent definitions, the tool-calling agent loop, conversation history, background task scheduling, and the engine layer that talks to LLM providers. Microapps consume those capabilities through AICore's interfaces and the REST surface it exposes, and extend it by registering their own personas, agents and tasks — they do not reinvent the agentic stack.

Custom, proprietary — not built on LangChain, LlamaIndex, or the Anthropic Agent SDK — because the agentic primitives need to be first-class consumers of Logiks' tenancy, RBAC, audit, and event surfaces. The agent loop is a real multi-turn tool-use loop built directly against each provider's native tool-calling protocol.

---

## 9.1 AI Architecture

### Where AICore Fits

```
┌──────────────────────────────────────────────────────────────────┐
│  Microapps (use-case-specific solutions: support, sales, …)      │
│   · define personas (system prompt, model, tool/knowledge scope) │
│   · define agents (which persona, how it executes, limits)       │
│   · contribute tools via tools.json (reported by the Worker)     │
│   · call AICORE.sendMessage / runAgent / queueAgentRun           │
└────────────────────────────┬─────────────────────────────────────┘
                             │
                             ▼
┌──────────────────────────────────────────────────────────────────┐
│  AICore  (api/controllers/aicore.js + aicore/*.js) — Tier 4       │
│   ┌──────────────────────────────────────────────────────────┐   │
│   │  Personas & Agents (sys_ai_personas / sys_ai_agents)      │   │
│   │  Agent loop (agentLoop.js)  ·  Tool dispatch (tooling.js) │   │
│   │  RAG delivery (rag.js)      ·  Tasks (tasks.js + cron)    │   │
│   │  Conversations (conversations.js)  ·  Basics (basics.js) │   │
│   │  Resilience: retry, timeout, circuit breaker              │   │
│   └──────────────────────────────────────────────────────────┘   │
└────────────────────────────┬─────────────────────────────────────┘
                             │  engine.sendMessage(sessId, messages, tools, …)
                             ▼
┌──────────────────────────────────────────────────────────────────┐
│  Engine layer  (api/controllers/aicore/engines/<engine>.js)       │
│   AIEngine (abstract)                                             │
│       │                                                           │
│       ├── LogiksAI   ──►  LogiksAI hosted LLM platform            │
│       ├── Claude     ──►  Anthropic Messages API                  │
│       └── OpenAI     ──►  OpenAI Responses API                    │
└──────────────────────────────────────────────────────────────────┘
                             │  HTTP / SDK
                             ▼
                       Hosted or local LLM
```

The architecture cleanly separates three concerns:

1. **LLM I/O** — engines adapt a generic `{messages, tools}` shape to a specific provider's wire protocol; pure protocol translation (see [api/controllers/aicore/engines/aiengine.js](../api/controllers/aicore/engines/aiengine.js)).
2. **Agentics** — AICore owns persona/agent definitions, the tool-calling loop, conversation history, scheduling, and resilience.
3. **Domain** — microapps own their business logic: they define personas/agents for their use case. They contribute their own tools through a `tools.json` manifest next to `logiks.json` (see Tool Calling, below).

### AI Runtime Layer

AICore runs *inline* with the AppServer process. The controller is loaded as a global (`AICORE`) at boot; `AICore.initialize()` reads `CONFIG.aicore`, instantiates one adapter per configured engine (sorted by `priority`), and wires resilience (retry/timeout/circuit-breaker) config for the agent loop and the `basics.js` utilities to share.

Three execution lanes exist for running an agent turn. `inline` is the default; `queue` is chosen per call (`?async=true`, tasks); `local_worker` is chosen by the agent's `execution_mode`. If the local worker cannot be started the turn runs inline, with a warning in the log.

| Lane | How it runs | Entry point |
|---|---|---|
| **inline** | In the calling process, synchronously | `AICORE.runAgent(...)` / `AICORE.sendMessage(...)` |
| **queue** | Published to the cross-node NATS queue (`aicore.agent.run`); any node running `AICORE.startQueueConsumer()` picks it up | `AICORE.queueAgentRun(...)`, or `POST /ai/agents/:agentCode/run?async=true` |
| **local_worker** | In a worker thread (or forked process, per `WORKER_MODE`) of the same machine, so a long turn does not hold up the request loop. The result is the same as inline. Tool calls are forwarded to the main process, which runs them with the caller's own context | Chosen by the agent's `execution_mode: "local_worker"`: `AICORE.runAgent(...)` / `sendMessage(...)` route there. Protocol in [aicore/localWorker.js](../api/controllers/aicore/localWorker.js), worker in [api/workers/aiagent.worker.js](../api/workers/aiagent.worker.js) |

Recurring work (scheduled tasks) rides the platform's existing cron infrastructure ([api/controllers/autojobs.js](../api/controllers/autojobs.js)) rather than a bespoke scheduler — see §9.3 Tasks.

### Engine Plugin Pattern

To add a new LLM provider:

1. Create `api/controllers/aicore/engines/<provider>.js` extending `AIEngine` ([aiengine.js](../api/controllers/aicore/engines/aiengine.js)).
2. Implement `__name()` and `async sendMessage(sessId, messages, tools, userInfo, params)`, translating the generic message/tool shape into the provider's native protocol and translating the response back into `{ message, toolCalls, usage, raw }`.
3. Register the driver in [api/controllers/aicore/index.js](../api/controllers/aicore/index.js)'s `DRIVERS` map.
4. Add an entry under `CONFIG.aicore.engines` (`{ key, driver, priority, config }`).

Engines are provider-agnostic from the agent loop's point of view — `agentLoop.js` and `basics.js` only ever see `{message, toolCalls, usage, raw}`, never a provider-specific response shape.

---

## 9.2 LLM Integration

AICore supports multiple engines simultaneously, ordered by `priority`. `resilience.js`'s `callEngine()` tries them in order, applying per-engine retry/timeout and a circuit breaker (state kept in `_CACHE` so it's shared cluster-wide, not per-process) — if the highest-priority engine is failing or its breaker is open, the call falls through to the next one. This is real fallback behaviour, not a documented intention.

### Claude

[api/controllers/aicore/engines/claude.js](../api/controllers/aicore/engines/claude.js) — fully implemented against the Anthropic Messages API via `@anthropic-ai/sdk`. Tool calls round-trip as native `tool_use` / `tool_result` content blocks — the same protocol Claude Code itself is built on. Supports multimodal input (text + base64 images) for `describe`/`ocr`.

### OpenAI

[api/controllers/aicore/engines/openai.js](../api/controllers/aicore/engines/openai.js) — fully implemented against OpenAI's Responses API (`responses.create`), using `function_call` / `function_call_output` for tool calling. Also the only engine wired for `embed()` (`text-embedding-3-small` by default).

### LogiksAI

[api/controllers/aicore/engines/logiksai.js](../api/controllers/aicore/engines/logiksai.js) — Logiks' own hosted LLM platform, and the default/priority-1 engine in `config_sample.json`. Implemented against the LogiksAI server's own OpenAPI spec and in working use through providers. Config is `{url, apikey, appid?, guid?, persona, channel}`. Auth is a bearer key, plus a per-tenant/user JWT minted via `POST /generateToken` and cached until shortly before expiry. The server holds the conversation: `POST /msg` sends only the newest user message, with the session key in a `sesskey` header. Tools are caller-executed ("tools forwarding"): when the model calls one, the turn pauses with `tool_call_pending`, AICore runs the tool, and the turn resumes via `POST /msg/continue`. The LogiksAI persona in use must have `tools_forwarding` switched on. Unit tests: [tests/unit/logiksai.test.js](../tests/unit/logiksai.test.js).

### Other providers

Local and self-hosted models are reached through LogiksAI, which fronts them as providers, so AICore needs no separate adapter for them. A direct adapter for another provider is the four-step engine plugin pattern above.

### Multi-Model Routing

A persona pins to one `engine_key` + `model`, with priority-ordered fallback across engines (above). Routing a single call by cost, quality or latency is outside the platform's scope.

### Embeddings

`AICORE.embed(input, ctx, params)` → `{ vectors, engineKey }`, one vector per input text. Sources are tried in order and one that cannot embed is skipped:

1. the configured engines, in priority order. **OpenAI** (`text-embedding-3-small` by default, `embeddingModel` in its config) and **LogiksAI** (`POST /msg/embeding`, one call per text, with the caller's tenant token; `embeddingModel` in its config picks the server's model) implement it; Claude does not;
2. then the **tooling server's** embedding tool (key `tooling`), when `aicore.tooling` is enabled. `aicore.tooling.embeddingModel` picks its model alias (`bge-small`, `bge-large`, `nomic-embed-text`, ...).

`CONFIG.aicore.embeddings.sources` (for example `["logiksai", "tooling"]`) sets another order or limits the list, and `params.engine` picks one source for one call. `params.model` goes to the sources tried. The local knowledge source (§9.4) embeds through this.

---

## 9.3 AI Agents

### Personas and Agents — the two building blocks

AICore replaced the originally-planned single "Skill" abstraction with two simpler, DB-backed registries (`sys_ai_personas` / `sys_ai_agents` in `appdb`, cached in `_CACHE` with upsert-invalidation — same pattern as `api/controllers/providers.js`):

**Persona** — *what the AI is and what it's allowed to touch*: system prompt, engine/model, allowed MCP tools, allowed knowledge scopes (and knowledge delivery mode — see RAG below).

```javascript
await AICORE.personas.upsert(guid, "support-agent", {
    title: "Support Agent",
    systemPrompt: "You are a support assistant… use tools to look up real data before answering.",
    engineKey: "claude",                 // must match a `key` in CONFIG.aicore.engines
    model: "claude-sonnet-5",
    allowedTools: ["query_schema", "query_index", "query_results"], // subset of REGISTRY.listTools()
    allowedKnowledge: ["kb.support"],    // optional — knowledge_codes from sys_ai_knowledge, see Knowledge Bases
    knowledgeMode: "on_demand",          // off | forced | on_demand | both
    params: { temperature: 0.2 }
}, ctx);
```

**Agent** — *when/how a persona actually runs*: which persona, execution mode, step/time limits, trigger.

```javascript
await AICORE.agents.upsert(guid, "support-bot", {
    title: "Support Bot",
    personaCode: "support-agent",
    executionMode: "inline",   // inline | queue | local_worker (see §9.1)
    maxSteps: 6,                // tool-calling steps before giving up
    timeoutMs: 30000,
    trigger: "manual"
}, ctx);
```

Both are exposed over REST by [api/services/ai/agents.service.js](../api/services/ai/agents.service.js): `GET/POST/DELETE /ai/personas(/:personaCode)` and `GET/POST/DELETE /ai/agents(/:agentCode)`. Like every AICore route, these are only auto-aliased under the private, authenticated `/api` route — `agents.*`/`tasks.*` aren't in `CONFIG.noauth`, so they're never reachable via `/api/public` without a Bearer JWT / API key / `tkn` / `s2stkn`.

### The Agent Loop

[api/controllers/aicore/agentLoop.js](../api/controllers/aicore/agentLoop.js) is the real, working multi-turn tool-use loop: load the agent + its persona → build the tool list → call the engine → if it asks for tool calls, execute them and feed results back → repeat until the model stops asking for tools or `max_steps` is hit → persist the turn.

```javascript
const result = await AICORE.runAgent("support-bot", "How many orders were placed last week?", null, ctx);
// result: { sessId, status: "success" | "max_steps_reached" | "error", message, steps, response, turnMessages }
```

Or over REST: `POST /ai/agents/:agentCode/run` with `{ message, sessId? }`; add `?async=true` to dispatch via the queue lane instead and get back `{ sessId, status: "queued" }`. Passing the same `sessId` back in continues the conversation — history is reassembled from `conversations.js` on every call.

`AICORE.sendMessage(message, sessId, moduleId, params, ctx)` is the no-explicit-agent entry point: it resolves an agent via `moduleId` if given, else by intent (below), else `CONFIG.aicore.defaultAgent`.

**Intent detection is hybrid** ([intentDetector.js](../api/controllers/aicore/intentDetector.js)). Rules go first and cost nothing: the built-in ones (`summarize`, `sql_report`) plus your own in `CONFIG.aicore.intentRules` (`{ "billing": ["invoice", "\\bbill(ing)?\\b"] }`). When no rule matches, the model classifies the message into one of the intents in `CONFIG.aicore.intentAgentMap` that has an agent (descriptions in `CONFIG.aicore.intentDescriptions` help it choose; "none" means no agent). That is one short extra call, made only when there is something to choose between; set `CONFIG.aicore.intent.llm` to `false` to turn it off. A failing model call just means no agent from intent, and the default agent applies.

### Tool Calling

AICore does not have its own separate tool system — [tooling.js](../api/controllers/aicore/tooling.js) wraps the existing **MCP tool registry** ([api/controllers/mcp/registry.js](../api/controllers/mcp/registry.js)) directly, in-process: any tool an MCP client would see via `tools/list`/`tools/call` is available to an agent, narrowed to a persona's `allowedTools` (empty/missing list = unrestricted). That dispatch path is genuinely built — not a roadmap item.

What's in the registry today is narrower than "any broker action", though. Two sources feed it:

- **System tools** ([api/controllers/mcp/tools/](../api/controllers/mcp/tools/)) — always registered. Today that's four: `query_schema`, `query_index`, `query_analyse`, `query_results` — natural-language-friendly access to the Logiks JSON query DSL. They can read schema and rows from any configured database, so they are listed and callable only for admin users (`admin` role, or privilege `root`/`devroot`/`admin`). To widen that, set `mcp.system_tool_privileges` in `config.json` to the privilege names you want to allow. The same rule applies to agents and `queryNL`, which run with the calling user's identity.
- **Plugin tools** — a plugin declares its tools in a `tools.json` manifest next to its `logiks.json` (schema: [mcp/schema/tools.schema.json](../api/controllers/mcp/schema/tools.schema.json), example: [docs/samples/plugins_tools.json](samples/plugins_tools.json)). The Worker reads it when it loads the plugin and sends it with `system.registerWorker` as `tools`; `system.plugins` hands every live worker's tools back as `TOOLS`; the registry validates each entry (names, the 64-character combined limit, an object `inputSchema`, a well-formed `action`), registers it as `<namespace>__<name>`, and runs it as a broker call with the caller's own context, gated by the tool's `policy` when it has one. The list is re-read whenever a worker registers or leaves (the `mcp.refreshTools` event) and every minute, so a plugin's tools appear and disappear with its worker. A bad entry is skipped with a log line and does not affect the others; a name already taken is never overwritten.

Two tools are injected by the agent loop itself rather than coming from the MCP registry:

- **`knowledge_search`** — added when a persona's knowledge mode is `on_demand`/`both` (see RAG, below).
- **`create_task`** — added for any persisted chat turn whose persona allows it; lets the model defer work to a background task (one-off or recurring) instead of answering inline. See §9.3 Tasks.

### Memory

Two tiers:

| Tier | Backed by | Lifetime | Module |
|---|---|---|---|
| **Episodic (conversation) memory** | `_CACHE` hot buffer (sliding TTL) + durable `log_ai_conversations`/`log_ai_messages` in `logdb` | Per session; durable log never expires | [conversations.js](../api/controllers/aicore/conversations.js) |
| **Semantic memory (vector)** | Vector-Gateway servers, one per knowledge base (`sys_ai_knowledge`) | Until deleted from the gateway | [knowledge.js](../api/controllers/knowledge.js) |

The RAG *delivery* pipeline (below) reads from semantic memory through `KNOWLEDGE.search()`; see Knowledge Bases below.

### Tasks — background, scheduled agent work

[api/controllers/aicore/tasks.js](../api/controllers/aicore/tasks.js) is a durable work-item registry (`sys_ai_tasks`, `appdb`) — a real, built feature, not a design sketch. A task always runs under its owner's own identity and permissions (no privilege escalation via deferred work). Two ways to create one:

- **Directly**, via `AICORE.tasks.create(guid, { title, message, agentCode, repeat? }, ctx)` or `POST /ai/tasks`.
- **From inside a chat turn**, via the `create_task` tool the agent loop offers automatically — the model decides something needs deferred/background handling and calls it itself.

One-off tasks are dispatched immediately through the queue lane (`AICORE.queueAgentRun`, tagged with the `taskId`); `startQueueConsumer()` reports the outcome back onto the task row (`completed`/`failed`) once the run finishes. A **recurring** task (`repeat: { every, unit, until? }`) registers a row in `lgks_autojobs` — the platform's existing cron system — whose `job_script` points back at `tasks.runScheduled`, so every cron firing just re-dispatches the same task under the same owner; the task's status cycles `scheduled → queued → scheduled` rather than reaching a terminal state. Cancelling a recurring task also retires its autojob row so it actually stops firing.

REST surface ([api/services/ai/tasks.service.js](../api/services/ai/tasks.service.js)): `GET /ai/tasks`, `GET /ai/tasks/:taskId`, `POST /ai/tasks`, `POST /ai/tasks/:taskId/cancel`. A task always runs against the caller's own tenant; an `ownerGuid` in the request body is ignored.

Conversation history is private to the user who created the session: the hot buffer is keyed by tenant and user, and `GET /ai/sessions/:sessId` only returns that user's messages. MCP sessions (`Mcp-Session-Id`) are likewise only usable by the user they were issued to.

### Multi-Agent Systems

Today's primitive for composing agents is the MCP tool surface: nothing stops one agent's allowed tools from including a broker action that itself calls `AICORE.runAgent(...)` for another agent/persona, giving a supervisor → sub-agent topology. There is no dedicated orchestration layer beyond that — composition is whatever a microapp wires up using tool calling + `ctx.call`.

---

## 9.4 AI Pipelines

### RAG

The delivery mechanism is fully built in [rag.js](../api/controllers/aicore/rag.js): a persona's `knowledgeMode` controls how retrieved context reaches the model —

- `off` (default, no `allowedKnowledge`) — no knowledge involved.
- `forced` — retrieved once per turn, injected into context before the first engine call; the model doesn't choose.
- `on_demand` — exposed as the `knowledge_search` tool; the model decides whether/what to search.
- `both` — forces an initial retrieval *and* still offers the tool for follow-up queries within the same turn.

`rag.js` calls `KNOWLEDGE.search(guid, query, false, { scopes }, {}, topN)` ([api/controllers/knowledge.js](../api/controllers/knowledge.js)), where `scopes` is the persona's `allowedKnowledge`. Hits come back as `{ text, score, docId, knowledge, payload }` and are shown to the model with their source (`[1] (support/faq-3) …`).

### Embedding Pipelines

`AICORE.embed(...)` is described in §9.2. A `vector-gateway` base chunks and embeds documents on the gateway itself and does not use it; a `local` base embeds through it. `AICORE.ingestKnowledge(knowledgeCode, filePath, ctx, opts)` extracts the file's text with `KNOWLEDGE.extract()` and ingests it into the base with `KNOWLEDGE.ingest()`. `extract()` goes through the tooling server (see Tooling Server below) and throws if that isn't configured; a file with no text returns `{ ingested: false }`. A stored **image** (a `files_tbl` id whose type is `image/*`) skips extraction: a vision model describes it and transcribes the text in it (`BASICS.imageToText`; needs an engine that takes images, such as Claude or OpenAI), and that text is indexed with `kind: "image"` in the payload. `KNOWLEDGE.ingest()` takes text directly and doesn't need the tooling server.

### Knowledge Bases and their sources

A knowledge base is one row of `sys_ai_knowledge` (`appdb`). Its **source**, `params.source`, says where the knowledge lives; everything else (personas, `allowedKnowledge`, ranking, `data_index`, REST) is the same for all of them, and one persona can list bases of different sources: search asks each in its own way and merges the hits best-first.

| `params.source` | Where the knowledge lives | Writes | Use it for |
|---|---|---|---|
| `vector-gateway` (default) | A Vector-Gateway server (`server_url` + bearer key, plus `db_id`, `tenant_id` and `namespace` on it). Hybrid BM25 + vector search with optional rerank, async ingest | yes | Large bases; the production path |
| `local` | `sys_ai_knowledge_chunks` in `appdb`. Documents are chunked, embedded through `AICORE.embed`, and ranked by cosine similarity in the process | yes | Small and medium bases (up to `params.maxChunks`, default 20000 chunks), no gateway to run |
| `sql` | A table of the platform's own databases, searched with MySQL full-text (`MATCH ... AGAINST`) or, on other engines or with `params.mode: "like"`, LIKE matching | no (read-only) | Knowledge that already lives in a table, such as articles or FAQs |

**Vector-Gateway** is the default and needs the server described above; tenants and collections are provisioned on the gateway itself. Several bases on several servers can back one persona.

**`local`** needs no server: `POST /ai/knowledge/kb.local {"source": "local"}` is enough. Optional `params`: `embedEngine` and `embedModel` (which embedding source and model to use, fixed when the first document is stored; chunks with another vector length are ignored by a search), `chunk_size` (default 1000 characters), `chunk_overlap` (100), `maxChunks`.

**`sql`** is limited by the platform, not by a tenant admin. A table is searchable only if it is listed in `CONFIG.aicore.knowledge.sql`:

```json
"knowledge": { "sql": { "appdb": {
    "kb_articles": { "tenantColumn": "guid" },
    "public_faq":  { "shared": true }
} } }
```

A base then names it: `{ "source": "sql", "dbId": "appdb", "namespace": "kb_articles", "params": { "columns": ["title", "body"], "idColumn": "id" } }`. Rows are limited to the caller's tenant through `tenantColumn` (a table with none must be marked `shared`), names are checked as plain identifiers, and the search words are always bound parameters. The allow-list is checked again at search time. A full-text search needs a `FULLTEXT` index on the columns.

```javascript
await AICORE.knowledge.upsert(guid, "kb.support", {
    title: "Support articles",
    serverUrl: "http://vdb1:6789", authorizationKey: "…",
    dbId: "main", namespace: "support",
    params: { chunk_size: 800, chunk_overlap: 100, rerank: true, timeoutMs: 8000 }
}, ctx);

await AICORE.knowledge.ingest(guid, "kb.support", "faq-3", "Refunds take 5 days…", { source: "faq" });
await AICORE.knowledge.sync(guid, "kb.support");   // refresh data_index from the gateway
```

Other calls: `ingestBatch`, `removeDocuments`, `listDocuments`, `getDocument`, `health`, `list`, `get`, `remove`. Reads never return the bearer key (`has_key` says whether one is set).

**Search** queries every base in the persona's list in parallel, each with its own retry and circuit breaker (keyed by server, so one dead gateway doesn't affect the others). A base that fails, is unknown, or is known to be empty is skipped; the turn continues with whatever the others return. A gateway validation failure arrives as HTTP 200 with `status:"error"`, and is treated as a failure.

**`data_index`** is a small JSON summary per base, never the documents. It holds `docCount` and `exact` (from the last `sync()`), `ingestedSince` / `removedSince` (moved by ingest and delete), `lastIngestAt`, `lastDeleteAt`, `lastSyncAt`, and `lastError` / `lastErrorAt`. Its size does not depend on how many documents the base holds. Search uses it to skip a base that a sync showed to be empty. The counters are advisory: the gateway doesn't say whether an ingested `docId` was new or a replacement, so `sync()` is what makes `docCount` exact again.

**REST** ([knowledge.service.js](../api/services/ai/knowledge.service.js)), admin role only and always scoped to the caller's tenant:

| Route | Does |
|---|---|
| `GET /ai/knowledge`, `GET /ai/knowledge/:code` | list / read bases (no bearer key in the response) |
| `POST /ai/knowledge/:code`, `DELETE /ai/knowledge/:code` | create or update / remove a base |
| `POST /ai/knowledge/:code/search` | debug search; a gateway failure comes back as an error |
| `POST /ai/knowledge/:code/documents` | ingest text `{ docId, text, payload?, replace? }` |
| `POST /ai/knowledge/:code/documents/batch` | ingest `{ documents: [{ docId, text, payload? }] }` |
| `POST /ai/knowledge/:code/documents/file` | ingest a file `{ file, docId?, payload? }` (a `files_tbl` id, a `path_uri`, or a URL), extracted by the tooling server |
| `GET /ai/knowledge/:code/documents[/:docId]` | browse documents / one document's chunks |
| `POST /ai/knowledge/:code/documents/delete` | delete `{ docIds }` |
| `POST /ai/knowledge/:code/sync`, `GET /ai/knowledge/:code/health` | refresh `data_index` / ping the gateway |

The `documents` routes work on `vector-gateway` and `local` bases; a `sql` base is read-only and refuses them. `POST /ai/knowledge/:code` takes `source` and `params` next to the fields shown above, and for `local` and `sql` bases the server URL and key are not needed.

### Tooling Server

[tooling.js](../api/controllers/tooling.js) (global `TOOLING`) is the client for the tooling server, a separate service that runs document and AI tools. It is configured in `CONFIG.aicore.tooling`:

```json
"tooling": { "enabled": true, "url": "http://192.168.0.31:10005", "token": "", "publicBaseUrl": "http://appserver.lan:9999/",
             "timeoutMs": 60000, "extractTimeoutMs": 300000, "extractTool": "unstructured_tool", "linkTtlSeconds": 1800 }
```

- `listTools(guid)`: the server's tool catalog (cached for five minutes).
- `execute(guid, tool, params)`: runs a tool through `POST /run` and returns the tool's own result. The tool's parameters go beside `tool` in the body, not under a wrapper. A failing tool still answers HTTP 200 with `status:"error"`; that is thrown as an error and does not count against the circuit breaker, while network failures and 5xx do.
- `extract(guid, source)`: the text of a file. `source` is a `files_tbl` id, a `path_uri`, or an `http(s)` URL. A stored file is published as a temporary `/api/public/files/...` link that lives for `linkTtlSeconds` and is retired as soon as the call returns, because the tooling server downloads the file itself and is usually on another machine. Set `publicBaseUrl` when `base_url` is not an address that server can reach. URLs that point at private or local addresses are refused unless `allowPrivateUrls` is set, so a tenant cannot aim the server at internal services.
- `embed(guid, input)`, `health(guid)`, and `start` / `result` for the server's `initiate_run` / `get_result` lane.

Extraction runs synchronously with a five-minute timeout and is not retried. The server's async lane (`initiate_run`, then polling `get_result`) was tested and its references stayed in `processing`, and its callback tool ignored a `callback` or `callback_url` field; neither is used by `extract()`. `GET /ai/tooling/health` (admin) reports whether the server answers.

### AI Orchestration — the actual end-to-end flow today

```
Caller: AICORE.runAgent(agentCode, message, sessId, ctx)   (or sendMessage / queueAgentRun)
        │
        ▼
Load agent (sys_ai_agents) + persona (sys_ai_personas)
        │
        ▼
Build tool list: MCP tools (scoped to persona.allowedTools)
   + knowledge_search (if knowledgeMode is on_demand/both)
   + create_task (if persisted turn and persona allows it)
        │
        ▼
If knowledgeMode is forced/both: retrieve once, inject as context
        │
        ▼
Loop (up to agent.max_steps):
   engine.sendMessage(messages, tools) via resilience.js
     (retry → timeout → circuit breaker → next-priority engine fallback)
        │
   tool calls? → dispatch via tooling.js (MCP) / rag.js / tasks.js → feed results back
        │
   no tool calls → done
        │
        ▼
Persist turn (conversations.js: hot cache + durable logdb)
        │
        ▼
Return { sessId, status, message, steps, response }
```

### Utility functions (no persona/agent needed)

[basics.js](../api/controllers/aicore/basics.js) implements a set of single-shot utilities, all built on the same `complete()` primitive (one engine call, no tools, with full resilience/fallback) and exposed directly on `AICORE`: `summerize`, `extract` (structured fields from content), `classify`, `translate`, `generate` (raw completion), `moderate`, `describe` (vision), `ocr` (vision), `queryNL` (natural language over the Logiks JSON query DSL), `embed`. These accept the same flexible content shape as the agent loop (`string | {fileId} | {attachment} | {text} | {mimeType, data}`), resolved by [content.js](../api/controllers/aicore/content.js). This replaces what an earlier design called `oneShot` — there is no `AICORE.oneShot`; `generate` is the raw one-shot entry point today.

---

## What Microapps Do, What AICore Does

| Concern | Owner |
|---|---|
| LLM model selection | AICore (per-persona `engineKey`/`model`, with cluster-wide priority fallback) |
| LLM I/O protocol | Engine adapter (`api/controllers/aicore/engines/*.js`) |
| Persona/agent definitions | Microapp (via `AICORE.personas`/`AICORE.agents` or `/ai/personas`, `/ai/agents`) |
| Agent loop control, retry/fallback | AICore |
| Tool registry | AppServer broker + MCP registry (not AICore-specific) |
| Tool execution | AICore's `tooling.js`, via `ctx.call(...)` under RBAC/audit |
| Conversation history | AICore (`conversations.js`) |
| Background/recurring task scheduling | AICore (`tasks.js` + the platform's existing cron/autojobs system) |
| Knowledge retrieval and ingestion | AICore (`knowledge.js`, against Vector-Gateway servers configured in `sys_ai_knowledge`) |
| Document text extraction | Tooling server (`tooling.js`, configured in `aicore.tooling`) |
| Domain logic | Microapp |
| Use-case-specific prompts (personas) | Microapp |
| Contributing new tools (`tools.json` → MCP registry) | Microapp (Worker reports it, AppServer registers it) |
| Use-case UI | Microapp |

The headline: **microapps define personas/agents and tasks run under them; AICore runs the loop, keeps history, schedules recurring work, and talks to the LLM.**

## What This Chapter Documents vs Current Code

| Capability | Code state |
|---|---|
| `AICORE.sendMessage` / `runAgent` / `queueAgentRun` | ✅ Implemented |
| Agent loop (multi-turn tool calling) | ✅ Implemented |
| Personas / Agents registries + REST | ✅ Implemented |
| Engine: Claude | ✅ Implemented |
| Engine: OpenAI | ✅ Implemented |
| Engine: LogiksAI | ✅ Implemented (tenant JWT, server-held sessions, tool forwarding) |
| Local / self-hosted models | ✅ Through LogiksAI providers |
| Resilience (retry, timeout, circuit breaker, fallback) | ✅ Implemented |
| Tool calling via MCP registry (dispatch + system tools) | ✅ Implemented |
| Plugin-contributed tools (`tools.json` → MCP registry) | ✅ Implemented: Worker reports, `system.plugins` aggregates, registry validates and refreshes |
| Tasks (one-off + recurring, via cron) | ✅ Implemented |
| `create_task` tool (model-initiated deferral) | ✅ Implemented |
| Conversation history (episodic memory) | ✅ Implemented |
| RAG delivery (forced / on_demand / both) | ✅ Implemented |
| Knowledge retrieval, ingest, sync (`knowledge.js`) | ✅ Implemented, against Vector-Gateway |
| Tooling server client (`tooling.js`: tools, extract, embed) | ✅ Implemented |
| Knowledge text extraction (`KNOWLEDGE.extract`) | ✅ Via the tooling server |
| Knowledge REST (`/ai/knowledge`) | ✅ Implemented, admin only |
| Knowledge sources: `local` and `sql` | ✅ Implemented next to the Vector-Gateway, same registry, REST and ranking |
| Image ingestion | ✅ Via a vision model (`BASICS.imageToText`) |
| Embeddings | ✅ OpenAI, LogiksAI and the tooling server |
| `local_worker` execution lane | ✅ Implemented: routed by the agent's `execution_mode`, tool calls forwarded to the main process |
| Intent detection | ✅ Hybrid: rules first, then a model among the intents that have an agent |

Compared to where this chapter stood before: personas, agents, the real agent loop, tool calling, tasks/scheduling, conversation history, and three LLM engines (Claude, OpenAI, LogiksAI) all moved from "roadmap" to "built." Knowledge retrieval and ingestion now run against Vector-Gateway; text extraction from files goes through the tooling server.

---

> Return to the [Documentation Index](00-index.md) or revisit [§4 MicroApp / Plugin](04-microapps.md) for the contract surface AI microapps build on.
