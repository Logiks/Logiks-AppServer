# AICore and AICore.extract: Setup Guide

This guide covers turning on **AICore** (the AI layer) and using **`AICORE.extract`** (structured field extraction). It also covers the optional **tooling server**, which is needed to read PDFs and Office files. Background and architecture are in [§9 AI Layer](09-ai-layer.md).

---

## 1. What you are setting up

| Piece | What it does | Needed for `AICORE.extract`? |
|---|---|---|
| **AICore** (`CONFIG.aicore`) | Loads LLM engines (LogiksAI, OpenAI, Claude) with retry, timeout and fallback | Yes |
| **`AICORE.extract`** | Single-shot call: you give content and a template object, and it returns the template with fields filled in | n/a |
| **Tooling server** (`CONFIG.aicore.tooling`) | A separate service that turns PDFs and Office files into text (`TOOLING.extract`) | Only for non-text, non-image files |
| **Vector gateway / Qdrant** | Knowledge base and RAG | No |

`AICORE.extract` needs no persona, agent, or database table. It only needs at least one working engine.

> **Two things are called "extract".**
> - `AICORE.extract(content, payload, ctx)` asks the LLM to pull **structured fields** out of content. It lives in [basics.js](../api/controllers/aicore/basics.js).
> - `TOOLING.extract(guid, source)` returns the **plain text of a file** from the tooling server. It lives in [tooling.js](../api/controllers/tooling.js). Knowledge ingestion uses it.
>
> Section 5 covers the first. Section 6 covers the second.

---

## 2. Prerequisites

- The AppServer runs (see [§2 Getting Started](02-getting-started.md)), with `config.json` copied from [config_sample.json](../config_sample.json).
- An API key for at least one engine:
  - **Claude**: an Anthropic API key
  - **OpenAI**: an OpenAI API key (the only engine that supports `embed()`)
  - **LogiksAI**: your LogiksAI `url`, `apikey` and `appid`
- Redis (cache) reachable, as for the rest of the AppServer.
- Only for knowledge/RAG: a Vector-Gateway, and optionally Qdrant via `docker compose --profile ai up -d`.

---

## 3. Enable AICore

Edit the `aicore` block in `config.json`. AICore is **off by default** (`"enabled": false`).

```json
"aicore": {
    "enabled": true,
    "engines": [
        { "key": "claude", "driver": "claude", "priority": 1,
          "config": { "apikey": "sk-ant-...", "model": "claude-sonnet-5" } },
        { "key": "openai", "driver": "openai", "priority": 2,
          "config": { "apikey": "sk-...", "model": "gpt-4.1" } }
    ],
    "defaultAgent": "",
    "intentAgentMap": {},
    "retry":   { "maxAttempts": 2, "baseDelayMs": 200, "timeoutMs": 30000 },
    "breaker": { "failureThreshold": 3, "cooldownMs": 30000 }
}
```

### Field reference

| Field | Meaning |
|---|---|
| `enabled` | Master switch. When `false`, `AICORE.initialize()` logs `AICore Disabled`. |
| `engines[]` | One entry per provider. `key` is the name personas refer to. `driver` is one of `logiksai`, `openai`, `claude`. |
| `engines[].priority` | Lower runs first. If an engine fails or its breaker is open, the next one is tried. |
| `engines[].config` | Driver settings. Claude and OpenAI take `apikey` and `model`. LogiksAI takes `url`, `apikey`, and optionally `appid`, `guid`, `persona` and `channel`. |
| `retry` | Per-engine retry count, backoff and timeout. |
| `breaker` | Circuit breaker. After `failureThreshold` failures the engine is skipped for `cooldownMs`. |
| `defaultAgent`, `intentAgentMap` | Used only by `AICORE.sendMessage`, not by `extract`. An intent mapped to an agent can be picked by rules or by the model; see §9. |
| `intentRules`, `intentDescriptions`, `intent.llm` | Your own intent patterns (`{ "billing": ["invoice"] }`), a sentence per intent that helps the model choose, and `false` to turn the model step off. |
| `embeddings.sources` | Order (or limit) of embedding sources, from engine keys and `"tooling"`. Empty: engines in priority order, then the tooling server. |
| `knowledge.sql` | Tables a SQL knowledge base may search, per database, each with a `tenantColumn` or `shared: true`. Empty: SQL knowledge bases are refused. |
| `tooling.embeddingModel` | The tooling server's embedding model alias, for embeddings and local knowledge bases. |

### Notes

- Keep API keys out of git. Use a private `config.json` and do not commit real keys. Do not paste them into `config_sample.json`.
- The sample file ships LogiksAI as priority 1 with empty credentials, so you must fill it in or remove it. LogiksAI is a fully supported engine (see §9.2); its persona needs `tools_forwarding` switched on for agent tool calls. Use whichever engine you have credentials for.
- An unknown `driver` is logged and skipped. A missing `apikey` surfaces when the first call is made.
- Restart the AppServer after editing the config.

### Verify the boot

The startup log should show:

```
AICore Initialized - engines: claude, openai
```

If it shows `AICore Disabled`, `enabled` is not `true` in the config being loaded. Check `CONFIG_FILE` in `.env`. If it shows `AICore Enabled but no supported engines configured`, `engines` is empty or has an unknown driver.

---

## 4. Optional: database tables (personas, agents, tasks, knowledge)

`AICORE.extract` does **not** need these. They are needed once you use agents, tasks or knowledge bases. They live in `appdb` and are defined in [schema_appdb_100.json](../misc/dbschema/schema_appdb_100.json):

- `sys_ai_personas`
- `sys_ai_agents`
- `sys_ai_tasks`
- `sys_ai_knowledge`

Conversation history is written to `log_ai_conversations` and `log_ai_messages` in `logdb`. Enable `appdb` and `logdb` in `config.json` and apply the schema as you do for the rest of the platform.

---

## 5. Using `AICORE.extract`

### Signature

```js
const filled = await AICORE.extract(content, payload, ctx);
```

- **`content`** is what to read. It can be any of:

  | Shape | Meaning |
  |---|---|
  | `"some text"` | Plain text |
  | `{ text: "..." }` | Plain text, passed through |
  | `{ fileId }` or `{ attachment }` (or a bare number) | A stored file, resolved through `FILES.getFileById`. This needs `ctx.meta.user.guid`. |
  | `{ mimeType, data }` | A buffer or base64 string, classified by its mime type |

- **`payload`** is the template. Every key in it is a field to extract. The values are defaults and also hint at the type or shape.
- **`ctx`** is the Moleculer context. `ctx.meta.user.guid` is needed when `content` is a file.
- **Returns** a clone of `payload` with matched keys filled in. A key the model could not find returns `null`. Keys that are missing from the model's reply keep their original value. Extra keys the model invents are discarded.

### Example: text

```js
const result = await AICORE.extract(
    "Invoice INV-1042 from Acme Ltd, dated 2026-11-03, total $1,250.00 due in 30 days.",
    { invoiceNo: "", vendor: "", date: "", total: 0, dueDays: 0 },
    ctx
);
// { invoiceNo: "INV-1042", vendor: "Acme Ltd", date: "2026-11-03", total: 1250, dueDays: 30 }
```

### Example: uploaded file

```js
const result = await AICORE.extract({ fileId: 4821 }, { name: "", email: "", skills: [] }, ctx);
```

### Supported content types

`resolveContent` ([content.js](../api/controllers/aicore/content.js)) accepts **plain text** (`text/*`, JSON, XML, CSV) and **images**. Images are read by the model's vision input. Anything else, including **PDF, DOCX and XLSX, throws**:

```
AICore: unsupported content type 'application/pdf' - only plain text and images are supported today
```

To extract fields from a PDF or Office file, get its text first with the tooling server (section 6), then pass that text in:

```js
const text = await TOOLING.extract(guid, fileId, ctx);
const result = await AICORE.extract(text, { invoiceNo: "", total: 0 }, ctx);
```

### How it behaves

- It runs through the same retry, timeout, circuit-breaker and fallback chain as every AICore call.
- It is a single model call with no tools. The model is told to reply with strict JSON only. If the reply is not valid JSON, the result is the unchanged template.
- Quality depends on the model. For critical fields, validate the output in your own code.
- Content is sent to the configured third-party LLM provider. Do not extract from data you may not send to that provider.

### Over REST

There is no dedicated `/ai/extract` route today. `extract` is exposed on the `AICORE` controller, so call it from a service or microapp `api.js`. On a Worker, `AICORE` is mirrored as a proxy, so the call forwards to the AppServer ([§2 Getting Started](02-getting-started.md)). If you need an HTTP endpoint, wrap it in a small service action.

---

## 6. Optional: tooling server (`TOOLING.extract`)

Set this up only if you need text from PDFs and Office files, or file ingestion into a knowledge base.

### Config

Add to `CONFIG.aicore.tooling`. `aicore.enabled` must also be `true`.

```json
"tooling": {
    "enabled": true,
    "url": "http://127.0.0.1:10005",
    "token": "",
    "publicBaseUrl": "http://appserver.lan:9999/",
    "timeoutMs": 60000,
    "extractTimeoutMs": 300000,
    "extractTool": "unstructured_tool",
    "linkTtlSeconds": 1800
}
```

| Field | Meaning |
|---|---|
| `url` | Base URL of the tooling server (a FastAPI service). Required. |
| `token` | Sent as a Bearer header if set. |
| `publicBaseUrl` | The address the tooling server can reach this AppServer on. **Set this when `base_url` is `localhost` or otherwise not reachable from the tooling server.** |
| `extractTool` | Server tool that does extraction. Default `unstructured_tool`. |
| `extractTimeoutMs` | Extraction timeout. Default 5 minutes. Extraction is synchronous and is not retried. |
| `linkTtlSeconds` | Lifetime of the temporary public download link. |
| `allowPrivateUrls` | Off by default. Lets `extract()` fetch URLs on private addresses. Turn it on only if you accept the risk. |

### How `TOOLING.extract` works

`TOOLING.extract(guid, source)` accepts a `files_tbl` id, a `path_uri`, or an `http(s)` URL. For a stored file, the AppServer publishes it as a temporary `/api/public/files/...` link. The tooling server downloads the file from that link, and the link is retired as soon as the call returns. The tooling server therefore **must be able to reach the AppServer at `publicBaseUrl`**. A file with no text returns an empty string. A failing tool throws.

### Verify

- `GET /ai/tooling/health` (admin) reports whether the server answers and how many tools it lists.
- Or from code: `await TOOLING.health(guid)` returns `{ ok, ms, tools }`.

---

## 7. Troubleshooting

| Symptom | Cause and fix |
|---|---|
| `AICore Disabled` at boot | `aicore.enabled` is not `true` in the loaded config. |
| `AICORE` or `extract` is undefined | AICore failed to load. Check the boot log, then confirm the engine entries are valid. |
| Auth or 401 errors from a provider | Wrong or empty `apikey` for that engine. The call falls through to the next priority engine if there is one. |
| Every engine skipped | Circuit breakers are open after repeated failures. Wait `cooldownMs`, fix the key or network, or raise `failureThreshold`. |
| `unsupported content type 'application/pdf'` | `AICORE.extract` handles text and images only. Convert with `TOOLING.extract` first (section 6). |
| `requires ctx.meta.user.guid` | You passed a `fileId` without a user context. Pass the real `ctx`. |
| Result equals the template | The model returned non-JSON or none of your keys. Use clearer key names and a more specific template. |
| `TOOLING.extract` throws "not configured" | `aicore.enabled`, `tooling.enabled` and `tooling.url` must all be set. Restart after changing them. |
| Tooling server cannot download the file | `publicBaseUrl` is wrong or unreachable from the tooling server. |

---

## 8. Setup checklist

- [ ] `aicore.enabled: true` in the config the server actually loads
- [ ] At least one engine with a valid `apikey` (and `model`)
- [ ] Engine priorities set the way you want fallback to run
- [ ] Server restarted, and the log shows `AICore Initialized - engines: ...`
- [ ] `AICORE.extract("text", { field: "" }, ctx)` returns the field filled in
- [ ] If PDFs or Office files are needed: tooling server running, `tooling.enabled`, `url`, `publicBaseUrl` set, and `/ai/tooling/health` returns `ok`
- [ ] If using agents, tasks or knowledge: the `sys_ai_*` tables exist in `appdb`

Sample code for agents and tasks is in [misc/examples/aicore-usage.js](../misc/examples/aicore-usage.js). Tests are in [tests/unit/aicore-basics.test.js](../tests/unit/aicore-basics.test.js) and [tests/unit/tooling.test.js](../tests/unit/tooling.test.js).
