# 6. Core Services & APIs

> Audience: **app developers** primarily; **platform engineers** for §6.3.

This chapter documents the service layer (how code is organised), the API system (what's exposed to clients), and the API gateway (how HTTP becomes a service call). It also serves as the **API reference** — authentication, calling conventions, examples, and the live OpenAPI spec and explorer (§6.4).

Base URL in development is `http://localhost:9999`; replace it with your deployment host throughout.

---

## 6.1 Service Layer

### Internal Services

The AppServer ships a set of platform services in [api/services/](../api/services/). They form the backbone every microapp can call.

| Service | Purpose | Notable actions |
|---|---|---|
| `auth` | Login, logout, token issuance, verification | `login`, `logout`, `logout-all`, `refresh`, `tltoken`, `s2stoken`, `verifyAccessToken`, `verifyS2SToken`, `verifyTLToken` |
| `agents` | AICore persona/agent registries and runs ([§9.3](09-ai-layer.md#93-ai-agents)) | `listPersonas`, `upsertPersona`, `removePersona`, `listAgents`, `upsertAgent`, `removeAgent`, `runAgent`, `sessionHistory` |
| `tasks` | AICore background/recurring agent tasks ([§9.3](09-ai-layer.md#93-ai-agents)) | `listTasks`, `getTask`, `createTask`, `cancelTask` |
| `tenant` | Multi-tenant data | `fetch`, `list`, `create`, `update` |
| `application` | App metadata, theme, pages | `fetch`, `settings`, `pages`, `theme` |
| `data` | Generic list management (do_lists) | `listGroups`, `fetch`, `fetchFiltered`, `upsert` |
| `dbops` | Stored parameterized DB queries | `storeDBOpsQuery`, `fetchQuery`, `executeQuery` |
| `query` | Ad-hoc SQL builder/executor | `execute` |
| `files` | File CRUD | `upload`, `download`, `delete`, `list` |
| `logs` | Audit / activity / security logging | events: `logs.audit`, `logs.activity`, `logs.security` |
| `me` | Current user context | `info`, `update`, `devices` |
| `modules` | Core module catalog (forms, reports, dashboards) | `list`, `fetch` |
| `pages` | EJS/HTML page rendering | `render` |
| `public` | Unauthenticated utility endpoints | `ping`, `health` |
| `system` | Cluster metadata | `plugins`, `policyCatalog`, `config` |
| `userstates` | User preference persistence | `set`, `get` |
| `utils` | Validation / transformation helpers | `validate`, `transform` |
| `webhooks` | Inbound webhook execution | `runWebhook` (GET/POST) |
| `test` | Test/demo endpoints | varies |

Admin services under [api/services/admin/](../api/services/admin/). They serve two kinds of admin, depending on who is logged in:

- **Platform admin** — operates the whole cluster. Decided by `_isPlatformAdmin` ([api/commons.js](../api/commons.js)): privilege `root` / `devroot`, or a role listed in `CONFIG.platform_admin.roles`.
- **Tenant admin** — role `admin` or privilege `admin`. Limited to their own app.

A platform admin can do everything a tenant admin can. Every action starts with `admin.verifyAdmin({ level })`, which throws `403` (`FORBIDDEN_ADMIN_ONLY` / `FORBIDDEN_PLATFORM_ADMIN_ONLY`) when the caller is below that level.

| Service | Tenant admin | Platform admin | What it does |
|---|---|---|---|
| `admin` | `info`, `buildPolicy`, `loginLocks`, `unlockLogin` (own app) | + `overview`; `loginLocks` / `unlockLogin` for any app | Who am I and which sections can I use; cluster summary; build the RBAC policy rows of the app from the policies the workers declared. `loginLocks` lists the accounts locked by too many failed logins (`onlyLocked=false` adds those with some failures); `unlockLogin` clears one username's failed-login counter so it can log in at once (exact match, never a pattern, audited as `ADMIN_LOGIN_UNLOCKED`). A platform admin may pass `appid`, or leave it out to unlock the username in every app |
| `admin.nodes` | — | all | List and inspect gateways and workers, services of the cluster, restart one node or all (rolling), list all events of the cluster, and read and control the long jobs and scheduled tasks of the workers (start a job, schedule or remove a task) |
| `admin.plugins` | `list` (names only) | all | Plugins of all workers, their files (with versions kept by the worker), tables, copy / move / delete / restore |
| `admin.dev` | — | all | Validate plugins, find risky queries, read PM2 logs of a worker |
| `admin.events` | — | all | The event log (`log_sysevents`): `log` with filters, `summary` per event, `purge` old rows |
| `admin.apps` | own app (`list`, `info`, `domains`) | all, + `create`, `register`, `unregister`, `delete`, `restore`, `domains`, `addDomain`, `removeDomain` | App folders under `misc/apps/`, their entries in `applications.json`, and the domains (`lgks_domains`) that open them |
| `admin.files` | files of own app | + themes, webhelpers, automators | Files under `misc/`, with versions (see below) |
| `admin.media` | `list`, `preview` | + `upload`, `delete` | Files under `public/media/` |
| `admin.dashboard` | — | `get` | Everything the admin home page shows in one call: CPU and RAM (average of the nodes which answered, and the change since an hour ago), disk, processes, plugins, failed jobs, database size, uptime, recent errors. A part which fails is `null` and named under `problems`; the rest still comes |
| `admin.monitor` | — | internal | No HTTP actions. Takes a sample of every node (CPU, RAM, heap) on a timer, one gateway at a time (a Redis lock decides), keeps 24 hours of samples in Redis (in memory without Redis) and checks them against the alert rules. The interval is `SAMPLE_EVERY` in [monitor.service.js](../api/services/admin/monitor.service.js) |
| `admin.alerts` | — | `list`, `rules` | Alert rules (`cpu`, `ram`, `heap`, `errorRate`, `unreachable`), the active alerts and the recent ones. `rules` changes a threshold, severity or on/off; a percent above 100 is refused. A raised or cleared alert fires the event `admin.alert.raised` / `admin.alert.cleared`, and a raised one is audited |
| `admin.audit` | `list`, `verify` (own app) | all, can filter by `appid` | Reads `log_audit` (changes through the admin layer) or `log_activities` (data changes by dbops), newest first, at most 500 rows. `verify` recomputes the SHA-1 of the before/after state and lists rows which no longer match what was stored |
| `admin.sessions` | `list`, `revoke` (own tenant) | all, can filter by `tenantId` | Logged-in users: the refresh tokens still valid in Redis. `revoke` ends one session at once. A tenant admin asking for another tenant's session gets `SESSION_NOT_FOUND`, the same as for a missing one |
| `admin.cache` | — | `status`, `flush` | Redis: memory, hit rate, keys by prefix. `flush` deletes the keys of a prefix (text, not a pattern, at least 2 characters). Sessions and cluster data (`user:`, `refresh:`, `user_sessions:`, `revoked_before:`, `blacklist:`, `cluster:`, `admin:`) need `force: true` |
| `admin.config` | — | `get`, `update` | The configuration the gateways run with, secrets shown as `********`. `update` changes `debug`, `log_requests` or `log_sql` on all gateways at once, in memory only (`config.json` is not touched, a restart brings the old value back) |
| `admin.workerconfig` | — | `get`, `set`, `schema`, `running`, `effective` | Settings of the workers (plugin install, jobs, update, event list), kept in `lgks_workers`. Scope `global` is for all workers, scope `node` for the workers started with one `NODE_ID`, which override the global ones. A worker uses a new value within one heartbeat (10 s); settings marked `restart` are read at its next start |
| `admin.logs` | — | `files`, `read`, `errors` | The log files of this gateway (`logs/`): file list, last lines with a search, latest error lines of all files. Only files inside `logs/` can be read |
| `admin.system` | — | `info`, `packages`, `database` | What the gateway runs on: runtime, OS, build, disk, packages, database sizes. Secrets in environment variables and URLs are always hidden |
| `admin.network` | — | `overview`, `requests` | Traffic per second (from the monitor samples), open sockets per node, the links between nodes and their services, and the latest requests of all gateways |
| `admin.pm2` | — | `list`, `control` | PM2 processes on the host of every gateway; restart, reload, stop, start or scale one. Needs the `pm2` command. A gateway cannot stop its own process from here |
| `admin.thirdparty` | — | `list`, `add`, `update`, `remove`, `check`, `history` | Outside servers (payment, mail, SMS, partner APIs) checked with a GET every minute: status `up` / `degraded` / `down`, uptime, latency. See **Third-party checks** below |
| `admin.update` | — | `list`, `check`, `apply`, `rollback` | Updates the code of a gateway or worker from its git repository (fast-forward, `npm install` if `package.json` changed, restart). A failure before the restart puts the code back. Needs `ENABLE_APP_UPDATE=true` and PM2, Docker or Kubernetes |
| `admin.plugins.blacklist` | — | `list`, `check`, `add`, `remove` | Plugins that gateways refuse requests for (`503 PLUGIN_BLOCKED`), kept in Redis and shared by all gateways. Optional `ttlSec`. See [§16.8](16-queues-jobs-and-webhooks.md#168-the-plugin-blacklist) |
| `admin.plugins.install` | — | `install`, `chunk`, `records`, `rollback`, `transfer` | Installs plugins on workers from a git repository, a URL or an uploaded file (sent in parts of 512 KB with `chunk`), and copies or moves them between workers. The worker needs `ENABLE_PLUGIN_INSTALL=true` and `ENABLE_FILE_EDIT=true` |
| `admin.plugins.updates` | — | `check`, `apply`, `rollback` | Updates of plugins installed from git: which are behind, bring one up to date (back to its old commit if anything fails), put one back to a commit |

**Third-party checks.** `admin.thirdparty` makes the gateway fetch a URL an admin typed, so it refuses what could reach your own network: only `http` and `https`, no user or password in the URL, and no private address (`127.x`, `10.x`, `172.16-31.x`, `192.168.x`, `100.64-127.x`, link-local such as the cloud metadata address `169.254.169.254`, IPv6 loopback / private / link-local, and an IPv4 address written inside IPv6, e.g. `[::ffff:127.0.0.1]`). The address is checked when the server is added or changed, and again when the connection is made, so a name whose address changes later is caught too. Set `ALLOW_PRIVATE_PROBES=true` to check servers on your own network. Any answer under 500 counts as reachable; a timeout, no answer or a 5xx is a failed check. A server is `down` when the last check failed, `degraded` when less than 90% of the last 100 worked or the average latency is over 2 s. The registry and results are in Redis (in memory without it); at most 100 servers.

**Audit of admin changes.** Besides the writes listed under **Audit** below, changing an alert rule, flushing the cache, changing the config, ending a session and adding, changing or removing a third-party server are written to `log_audit` (`ADMIN_ALERT_RULE`, `ADMIN_CACHE_FLUSHED`, `ADMIN_CONFIG_CHANGED`, `ADMIN_SESSION_REVOKED`, `ADMIN_THIRDPARTY_*`). `admin.audit.verify` shows whether any of those rows were edited afterwards.

**Work on the workers.** Actions of `admin.nodes`, `admin.plugins` and `admin.dev` call the `worker.*` services of a worker, named in `nodeId`; actions which read can leave `nodeId` out to ask all online workers (an answer per worker, so one dead worker does not hide the rest). Only a gateway may call `worker.*`.

**Files of the gateway.** `admin.files`, `admin.apps` and `admin.media` work on files of the gateway they run on. Each gateway server has its own `misc/` and `public/` folders, so they accept `nodeId` (a gateway) to work on another one. `admin.files.syncFiles` copies one file, or a whole area or app (up to 10000 files), from one gateway to another in the background, one sync at a time in the cluster (`syncStatus` shows the progress, and `stalled` when the gateway which ran it stopped) (only files which differ; with `deleteMissing` the files only the target has are deleted there, and stay in its versions); git or shared storage works too.

**Versions.** Before `admin.files` changes or deletes a file, the old content goes to `temp/files/<area>/<app>/<file>/<time>`. The newest 20 are kept, `versions` lists them and `revertFile` restores one (a revert is itself kept, so it can be undone). A file deleted through `admin.apps` or `admin.media` is moved to `temp/apps/` or `temp/media/`.

**Caches.** After every change the event `admin.files.changed` is sent to all gateways. [application.service.js](../api/services/application.service.js) drops the cached theme and pages, and the navigator its menus, of what changed. Browsers may still hold copies they were sent earlier.

**Switching writes on.** All writing needs `ENABLE_FILE_EDIT=true` in the `.env` of the gateway (and of a worker, for plugin files). It is off by default. Files of webhelpers and automators are read when the server starts, so the response says `restartRequired: true`. File paths are checked by `SAFEPATH.resolve`: nothing outside the folder, no hidden files, no `node_modules`, no symbolic links.

Developer services under [api/services/developers/](../api/services/developers/):

| Service | Purpose |
|---|---|
| `developers` | API explorer, test console |
| `developers.swagger` | OpenAPI/Swagger spec derived from broker action catalog |

### Shared Services

There is no distinction at the framework level between "shared" and "private" services — every service registered with the broker is reachable from any node. The convention is:

- Services named with no prefix or with a platform-owned prefix (`auth`, `tenant`, `admin.*`, `developers.*`) are platform services.
- Services prefixed with a microapp's `appid` (e.g., `billing.*`) belong to that microapp.

Use this namespaces across microapps.

### Stateless vs Stateful Services

Most services in Logiks are **stateless** — every action reads its inputs and any persistent state from DB or cache, computes, and returns. Stateless services scale linearly: run more instances, the broker round-robins.

**Stateful services** keep in-process state. Examples in this repo include:

- Service classes that hold a long-lived DB pool or queue handle.
- The Singleton-pattern jobs (cron leader).

Stateful services must either:

1. Be deployed as a singleton (use `SINGLETONMANAGER`), or
2. Externalize their state to Redis / DB.

A stateful service that runs on multiple nodes without coordination is a correctness bug.

---

## 6.2 API System

### REST APIs

REST is the primary API style in Logiks. Actions become REST endpoints in two ways:

**Queued webhooks** (full pipeline in [§16.3](16-queues-jobs-and-webhooks.md#163-webhooks)). Set `use_queue = 'true'` on a `sys_webhooks` row to run its `func_name` through the queue instead of inside the request. It needs the queue enabled (`queue` in the config), and existing databases need the new column (start once with `MIGRATION_MODE=IMPORT`).

- The request is still authenticated and validated first. It is then answered `202 {"status": "accepted"}`; the function's response is not returned to the sender.
- If the queue is unavailable the answer is `503`, so the sender can retry. The function is not run inline. A broker that does not answer within 5 seconds counts as unavailable; the message may still arrive later, so a retried request can run twice.
- The function gets the same params and a context with `meta` and `call`, without the `auth` param or credential headers.
- A function that throws is retried, so it must be safe to run twice.
- `log_webhooks` shows `202` while waiting, then `200` or `500`.
- Messages older than `queue.max_age_sec` (default 24 hours) are dropped. The per-IP limit `limits.rate.webhooks` (default 120 a minute) still applies.

**1. Auto-aliasing.** Routes with `autoAliases: true` (the default on `/api`, `/api/public`, `/`, `/webhooks`) pick up `rest:` annotations from actions:

```javascript
actions: {
    listInvoices: {
        rest: "GET /invoices",
        meta: { scopes: ["billing:read"] },
        async handler(ctx) { /* … */ }
    }
}
```

Exposes `GET /api/billing/invoices` automatically.

**2. Explicit aliases.** Routes can map URLs to actions directly:

```javascript
aliases: {
    "POST /webhook/:webhookid": "webhooks.runWebhook"
}
```

The five route groups defined in [api/server.js:262-996](../api/server.js#L262-L996) and their auth posture:

| Path | Auth | Whitelist | Notes |
|---|---|---|---|
| `/` | No (auth.* only) | `auth.*` | Login surface; rate-limited 10/min |
| `/webhooks` | No | `webhooks.*` | Inbound webhooks; auth key and optional IP whitelist per webhook, see [§16.3](16-queues-jobs-and-webhooks.md#163-webhooks) |
| `/pages` | No | `pages.*` | Page rendering for SEO/public pages |
| `/api/public` | No | `CONFIG.noauth` | Public utility actions; rate-limited 10/min |
| `/api` | **Yes** | `**` | Authenticated, RBAC-checked surface |

The URL under a group follows `<group>/<service>/<action-path>` — e.g. the `public.ping` health check is reached at `GET /api/public/public/ping`.

**Plugin endpoints.** A plugin's own routes are exposed under `/api/services/<plugin>/<path>` (each route declared in its `routes.json`; results are wrapped as `{ "status": "okay", "results": … }`). Every plugin also gets two auto-generated endpoints — `source` (its UI definitions/components) and `www` (its static assets) — which are excluded from the OpenAPI spec. See [§4.4](../04-microapps.md#44-how-a-microapp-runtime-service-works).

REST conventions:

- `GET /resource` — list
- `GET /resource/:id` — fetch one
- `POST /resource` — create
- `PUT /resource/:id` — update
- `DELETE /resource/:id` — delete

Express-style routing parameters (`:id`) become `ctx.params.id` inside the action.

### GraphQL

Not implemented in this release. Action contracts are surfaced as OpenAPI; if you need a GraphQL surface, build a GraphQL microapp that introspects the broker and projects a schema.

### RPC

Internal communication between Workers *is* RPC — every `ctx.call("service.action", params)` is an RPC call routed through Shared transporter. There is no separate public RPC endpoint (no JSON-RPC, no gRPC). REST is the public surface.

### WebSockets

A roadmap item; not present today.

### Streaming APIs

A roadmap item; not present today.

File downloads do support streaming via the `files` service.

---

## 6.3 API Gateway

### Routing

All HTTP requests enter through the gateway service created in [api/server.js:194](../api/server.js#L194). The gateway:

1. Applies global middleware (cookie parser, helmet CSP).
2. Matches the request path against route group prefixes.
3. Runs the route's `onBeforeCall` hook for domain resolution, IP whitelist, headers.
4. Authenticates (if `authentication: true`).
5. Authorizes (if `authorization: true`).
6. Applies rate-limiting (on `/api`).
7. Dispatches to the action.
8. Runs `onAfterCall` to emit `system.request_completed`.

### Authentication

The `authenticate` method ([api/server.js:1011-1172](../api/server.js#L1011-L1172)) supports five credentials types, checked in this order:

1. **TL Token** (`?tkn=…`) — Time-Limited token; IP-pinned, scope-limited (typically `/api/tenant:*`). Used for short-lived delegated access.
2. **S2S Token** (`?s2stkn=…`) — Server-to-server; IP-pinned; identifies machine clients. Max 10 active per user.
3. **API Key** (`X-API-Key` header or `?api_key=…`) — Long-lived key from `lgks_apikeys` table. Carries roles and scopes.
4. **JWT Bearer** (`Authorization: Bearer <token>`) — Standard user session token. Verified via `auth.verifyAccessToken`; subject to blacklist check on logout.
5. **None** — only valid on routes with `authentication: false` or `route.opts.authRequired === false`.

A request can carry multiple credentials. Later credentials overlay earlier ones on the `user` object — useful for, e.g., an API key plus a JWT representing the acting user.

Authentication result is attached to `ctx.meta.user`:

```javascript
{
    id, userId, sessionId, username, privilege,
    tenantId, roles: [], scopes: [], secure_hash
}
```

**Getting a token.** Log in through the `auth` service to receive an access token (and a refresh token); `auth` also issues `tltoken` and `s2stoken`. Then present it on `/api`:

```bash
# log in — returns an access token
curl -X POST http://localhost:9999/auth/login -H "Content-Type: application/json" \
  -d '{ "username": "you@example.com", "password": "••••••" }'

# call an authenticated endpoint with it
curl http://localhost:9999/api/me/info -H "Authorization: Bearer <access_token>"
```

### Authorization

The `authorize` method ([api/server.js:1178-1209](../api/server.js#L1178-L1209)) does three checks:

1. **Admin namespace gate** — actions named `admin.*` require role `admin`, privilege `root` / `devroot` / `admin`, or a platform admin (`_isPlatformAdmin`). Each action then asks `admin.verifyAdmin` for the level it needs, see §6.1.
2. **Scope match** — every required scope on the action (`meta.scopes`) must match the user's scopes after tenant expansion.
3. **Tenant-aware matching** — the scope `billing:read` declared on an action matches user scopes `<tenantId>:billing:read`, `*:billing:read`, `<tenantId>:billing:read:*`, `*:billing:read:*`, or the bare `billing:read`.

Wildcards work in scopes. `*:billing:*` grants read+write on billing across all tenants — typically reserved for admin service accounts.

### Rate Limiting

Two layers:

1. **Per-route static limits** — set per route (e.g., 10/min on `/` and `/api/public` in [api/server.js:284-287](../api/server.js#L284-L287)). With built-in limiter, in-memory per node.
2. **Distributed limit** — the `applyDistributedRateLimit` method ([api/server.js:1242-1281](../api/server.js#L1242-L1281)) increments a Redis counter keyed by user / API key / IP. Window: `RATE_LIMIT_WINDOW_MS` env (default 60s). Cap: `RATE_LIMIT_MAX` (default 300). Sets `Retry-After` header on 429.

Distributed limiting is enabled on `/api` only — public/login routes use the static per-node limiter.

### Timeouts and Idempotency

A call may take `REQUEST_TIMEOUT_MS` (default 5.5 minutes, longer than the 5 minutes an outgoing `PROVIDERS` / `APIBOX` call gets from `PROVIDER_TIMEOUT_MS`). Set the proxy in front to wait longer than that (nginx: `proxy_read_timeout 360s;`, its default is 60s). A timeout only stops the caller waiting, the action keeps running.

To stop a re-sent request from running twice, a signed-in client sends an `Idempotency-Key` header on `POST`, `PUT`, `PATCH` or `DELETE` under `/api`. Make one key per user action (`crypto.randomUUID()`) and send the same key each time that action is re-sent. Keys are remembered for `IDEMPOTENCY_TTL_SECONDS` (default 24 hours), per user and endpoint.

```js
const key = crypto.randomUUID();   // once per action, not once per attempt
await fetch("/api/services/demo/create", { method: "POST", headers: { Authorization: `Bearer ${token}`, "Idempotency-Key": key, "Content-Type": "application/json" }, body });
```

| Response to a re-sent key | Meaning | What the client does |
|---|---|---|
| The original response, with `Idempotent-Replayed: true` | It already finished | Use it |
| `409 IDEMPOTENCY_IN_PROGRESS` | Still running | Wait, then send the same key again |
| `409 IDEMPOTENCY_OUTCOME_UNKNOWN` | It timed out or failed, and may have written data | Check the data, then use a new key if it must run again |
| `409 IDEMPOTENCY_COMPLETED` | It finished, but the response was too large to keep | Read the data |
| `422 IDEMPOTENCY_KEY_REUSED` | Same key, different payload | Use a new key |

A request rejected with a 4xx did not run, so its key is free to use again. Requests without the header behave as before.

### Service Discovery

Service discovery from outside the cluster is via `developers.swagger`, which serialises the broker action catalog as OpenAPI 3. AI agents and client SDKs can consume this to learn what's callable.

Inside the cluster, services discover each other through the Central registry. `ctx.call` resolves names; `$node.services` and `$node.actions` enumerate the catalogue programmatically.

### API Versioning

Three patterns are used in practice:

1. **Action namespace versioning** — `billing.v2.createInvoice` vs `billing.createInvoice`. Both are routed via auto-aliasing; clients pick the path that suits them.
2. **Application `vers` field** — `applications.json.vers` advertises the front-end application's version, surfaced in `/api/application/fetch` responses so clients can branch on it. (A plugin's own version lives in its `logiks.json`.)
3. **Cluster `CONFIG.VERSION`** — overall AppServer version, exposed in headers via `X-Powered-By: Logiks Microapps AppServer` and via `system.config`.

There is no automatic Accept-Version header negotiation today. If you need version coexistence, ship both action names from the same microapp and deprecate over time.

### Error Handling

Errors thrown from actions become HTTP responses through central error handler. The framework provides a `LogiksError` class ([api/server.js:56-62](../api/server.js#L56-L62)) for consistent shaping:

```javascript
throw new LogiksError("Insufficient stock", 409, "OUT_OF_STOCK", { sku: ctx.params.sku });
```

Becomes:

```http
HTTP/1.1 409 Conflict
Content-Type: application/json

{ "name": "LogiksError", "message": "Insufficient stock", "code": 409, "type": "OUT_OF_STOCK", "data": { "sku": "…" } }
```

Use stable `type` codes (`OUT_OF_STOCK`, `INVALID_INPUT`) — they are how clients distinguish error classes.

### Security Headers

Every response gets the following headers set in route `onBeforeCall` hooks:

- `X-Content-Type-Options: nosniff`
- `X-Frame-Options: DENY`
- `X-XSS-Protection: 1; mode=block`
- `X-Powered-By: Logiks Microapps AppServer`

Plus Helmet's CSP, HSTS, Referrer-Policy, and Cross-Origin policies applied globally ([api/server.js:201-225](../api/server.js#L201-L225)).

### CORS

CORS is configured per `CONFIG.cors` and applied globally to the gateway. The sample config allows any origin and any header — tighten it for production.

### File Uploads

The `/api` route includes a multer middleware ([api/server.js:840-903](../api/server.js#L840-L903)) that handles three upload modes:

| Path | Mode |
|---|---|
| `POST /api/files/upload` | Single file, field `file` |
| `POST /api/files/uploadbulk` | Array, field `files`, max 50 |
| Other `POST /api/*` | Any files, fields keyed dynamically |

Uploaded paths are exposed on `ctx.meta.file`, `ctx.meta.files`, or `ctx.meta[fieldname]`.

---

## 6.4 API Reference, Examples & Explorer

The endpoint reference is generated, not hand-written, so it never drifts out of date. The `developers.swagger` service ([api/services/developers/swagger.service.js](../api/services/developers/swagger.service.js)) builds an OpenAPI 3 document from the API Gateway's own resolved route aliases (`listAliases`, moleculer-web's built-in alias introspection) rather than re-deriving paths from each action's raw `rest:` definition — so the documented paths, including route-mount prefixes and optional-segment routes, match what's actually reachable. It includes a plugin's routes as soon as the Worker hosting them joins.

**Live spec** (development/staging — disabled in production):

```
GET /api/developers/swagger/openapi.json          (authenticated mount)
GET /api/public/developers/swagger/openapi.json   (public mount)
```

Load that JSON into Swagger UI, Postman, or an SDK generator for a browsable, always-current reference.

**Interactive explorer.** Open **[/explorer](/explorer)** — a same-origin tool that loads the spec, lets you paste a Bearer token or API key, and call endpoints with "Try it out". Being same-origin, there are no cross-origin issues. The spec is off in production (`isProd`/`isStaging`); point the explorer at a dev/staging host to use it.

**Examples**

```bash
# Unauthenticated health check
curl http://localhost:9999/api/public/public/ping

# Authenticated call with an API key
curl http://localhost:9999/api/me/info -H "X-API-Key: <your-key>"

# A plugin route
curl "http://localhost:9999/api/services/demo/" -H "Authorization: Bearer <token>"
```

To make your actions read well in the reference, give them a clear `name`, populated `params`, and a short `description`. Note this is a separate catalogue from AICore's agent tools ([§9.3](09-ai-layer.md#93-ai-agents)) — those come from the MCP tool registry (built-in system tools, plus plugin `tools.json` manifests), not from this OpenAPI spec.

---

> **Next:** [§7 Helpers and Controllers](07-helpers-and-controllers.md) — the helpers and controllers callable across the cluster, function by function.

**Audit.** Every change made through the admin services (files, apps, domains, media, node restarts, and the writes sent to workers: files, plugins, jobs, tasks) is written to `log_audit` through the `logs.audit` event, with the admin's name and what was sent. File content is not kept in the log; the versions hold it.


**Event log.** With `ENABLE_EVENT_LOG=true` every event fired in the cluster is recorded in `log_sysevents` (logdb): its name, `emit` or `broadcast`, the node, service and action that fired it, the plugin, the app, the user, the trace id and the payload. It is a Moleculer middleware (`api/helpers/eventtap.js` on the gateways, `helpers/eventtap.js` on the workers). The workers send their rows to a gateway in the event `logs.event`, and rows are written in the background every 2 seconds. Events starting with `$` (Moleculer's own) and `logs.event` are never recorded, and `EVENT_LOG_EXCLUDE` (default `logs.*,system.request_completed`, `*` is a wildcard) leaves out the busy ones. Passwords, tokens and keys, and personal data, are hidden in a payload: fields named like `password`, `firstName`, `token`, `apiKey`, `email`, `phone`, `address`, `card` become `***`, and inside any text emails, phone numbers, card numbers (Luhn-checked), JWTs, `Bearer` tokens, long keys (40 or more letters and digits in a row, with both), Indian mobile numbers and national ids become `[email]`, `[phone]`, `[card]`, `[token]`, `[id]`. A payload is cut at `EVENT_LOG_PAYLOAD_BYTES` (8000). Rows are written many to one `INSERT`, and events older than `EVENT_LOG_DAYS` (default 30, `0` keeps them) are deleted by each gateway every 6 hours. The table is created by the DB migration from `misc/dbschema/schema_logdb_100.json`; read it with `admin.events` and clean it with `admin.events.purge`. An event fired with `broker.emit` outside an action has no service, action or user, only the node. A `broadcastLocal` is not recorded.
