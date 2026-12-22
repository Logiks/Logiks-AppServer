# 16. Queues, Jobs and Webhooks

> Audience: **app developers** adding background work or inbound integrations, and **platform engineers** operating them.

This chapter covers the AppServer's three ways of doing work outside a normal request, and one inbound door:

| Block | Global | What for |
|---|---|---|
| Queue | `QUEUE` | Durable, retried, cross-node messages |
| Webhooks | `WEBHOOKS` | Inbound HTTP endpoints, optionally run through the queue |
| Auto jobs | `AUTOJOBS` | Cron scheduling on one elected node |
| Local worker threads | `WORKERS` | CPU or long work in a thread / child process of the same node |

Long jobs and scheduled tasks that run **on a Worker** are in [§17](17-nodejs-worker.md). [§15.2](15-system-blocks.md#152-how-the-blocks-connect) compares all of them.

---

## 16.1 The Queue

`QUEUE` ([api/helpers/queue.js](../api/helpers/queue.js)) is loaded as a helper. It does nothing until the config enables it:

```json
"queue": { "enable": true, "driver": "nats", "host": "nats://127.0.0.1:4222" }
```

With `queue` missing or `enable: false`, `QUEUE.publish` logs `QUEUE Not Initiated` and returns `false`. Every caller must treat `false` as "not queued".

### Drivers

| `queue.driver` | Broker | Notes |
|---|---|---|
| `nats` (default) | NATS JetStream | One stream per queue (prefix `LOGIKS`), durable consumers |
| `rabbitmq` / `rabbit` | RabbitMQ | Quorum queues by default, `prefetch` 10 |
| `bullmq` / `bull` | Redis (BullMQ) | Uses `queue.redis`, else the system Redis (`cache`). Keys start with `queue.prefix` (default `lgksq`). Run Redis with `maxmemory-policy noeviction` |

Config keys (`queue.host`, `token`, `user`/`pass`, `redis`, `prefix`, `attempts`, `backoff_ms`, `prefetch`, `max_age_sec`) are listed in [§3](03-framework-fundamentals.md). The drivers live in [api/helpers/queue/drivers/](../api/helpers/queue/drivers/) and share one interface through `QueueManager`, so a new broker is one file.

### Using it

```javascript
// consumer, once at startup (each node that should process the work)
QUEUE.registerQueue("email.send");
await QUEUE.setupConsumer("email.send", async (payload) => {
    await MESSAGING.sendMessageByEvent("email", payload);   // throw to retry
    return { status: "sent" };
});

// producer, anywhere
const ok = await QUEUE.publish(guid, "email.send", { to: "a@b.c" });
if (ok === false) { /* queue off, unsigned, or broker refused */ }

const stats = await QUEUE.stats("email.send");
```

- `setupConsumer(taskKey, handler)`: `handler` is a function, the name of a global function, or an action name (called with `_call`).
- `publish(guid, taskKey, payload)` sets `payload.guid`, signs, publishes and emits `queue.created` so other nodes list the queue (`QUEUE.listQueues()`).
- Internal name: `lgksQueue.guid.<taskKey>`. Dead letters go to `lgksQueue.<taskKey>.failed`.

### Retries and dead letters

A handler that **throws** is a failed attempt. After 5 attempts (`maxAttempts`) the message is copied to the `.failed` queue with `x-error`, `x-original-queue` and `x-attempts` headers, then dropped from the main queue. BullMQ retries with exponential backoff (`queue.backoff_ms`, default 1000 ms doubling); NATS and RabbitMQ redeliver the message.

So **a handler can run more than once for one message**. Make it safe to repeat.

### Signing

Brokers accept anything published to them, and payloads carry identity (`user`, `guid`). So every message is signed:

- HMAC-SHA256 over `queueKey | timestamp | canonical(payload)`, with `CLUSTER_TOKEN` (or `authjwt.secret`). Without a key, `publish` refuses (returns `false`).
- The consumer verifies the signature and the age before running the handler. A missing, wrong or expired (`queue.max_age_sec`, default 86400) signature is **acknowledged and dropped**, not retried, since a retry cannot make a forged message valid. It logs `QUEUE message … rejected`.
- Producers and consumers must share the same `CLUSTER_TOKEN`.
- Send plain JSON. Values that do not survive a JSON round trip (dates, `undefined`, class instances) are altered by the broker and fail verification.

### Result log

After a handler returns, one row goes to `logdb.log_queue` (`guid`, `queueKey`, `payload`, `response`, `processId`). Failed attempts write nothing, so a message that never succeeds shows up only in the `.failed` queue and the console. Return small results: they are stored.

### Who uses it today

| Producer | Queue | Consumer started from |
|---|---|---|
| Queued webhooks ([§16.3](#163-queued-webhooks)) | `webhooks` | `WEBHOOKS.startQueueConsumer()` |
| AICore agent runs with `execution_mode: "queue"` ([§9](09-ai-layer.md)) | `aicore.agent.run` | `AICORE.startQueueConsumer()` |

Both consumers are started from `BASEAPP.postInitalization` ([api/baseapp.js](../api/baseapp.js)) once the queue has connected. A consumer that cannot start (broker still connecting) retries every 10 seconds for webhooks.

---

## 16.2 Queue or something else?

| Need | Use |
|---|---|
| Must survive a restart, retried on error, any node may run it | `QUEUE` |
| Notify other services, loss is acceptable | broker event ([§8](08-event-system.md)) |
| Many small DB writes, batch them | `_DB.db_insertQueue` / `db_updateQueue` ([§7.2](07-helpers-and-controllers.md)) |
| Run at a time or interval | AUTOJOBS ([§16.4](#164-auto-jobs-cron)) or worker tasks ([§17.4](17-nodejs-worker.md)) |
| One huge resumable loop | worker long job ([§17.3](17-nodejs-worker.md)) |
| Protect a client retry from running twice | `Idempotency-Key` ([§6.2](06-core-services-and-apis.md)) |

The queue is at-least-once. For exactly-once effects, use an idempotency key in the payload and check it in the handler.

---

## 16.3 Webhooks

Inbound endpoints for external systems: `POST` and `GET /webhooks/:webhookid`, served by the `webhooks` service ([webhooks.service.js](../api/services/webhooks.service.js)) and handled by `WEBHOOKS.receiveRequest` ([webhooks.js](../api/controllers/webhooks.js)). No login is needed. The route group is rate limited per IP (`limits.rate.webhooks`, default 120 a minute) and its body limit is `limits.webhook_body`.

A webhook is a row of `appdb.sys_webhooks`:

| Column | Meaning |
|---|---|
| `endpointid` | The `:webhookid` in the URL |
| `method` | `GET` or `POST`; both must match |
| `site` | `appid` the hook belongs to, or `*` for all |
| `authkey` | Secret the caller must send |
| `func_name` | What to run, for example `MYPLUGIN.handleOrder` or a global function name |
| `validations` | JSON rules checked against the params |
| `ip_whitelist` | Optional. JSON array or comma separated exact IPs and CIDR ranges (`["203.0.113.5","10.0.0.0/8"]`). When set, only those addresses are answered. Empty means no restriction |
| `keep_log` | `"true"` stores the function's response in `log_webhooks`, else it is hidden |
| `use_queue` | `"true"` runs `func_name` through the queue |
| `blocked` | `"true"` disables it |

### The pipeline

1. Look up the row by endpoint, method, app and `blocked = false`. Not found: `Webhook Not Found or Blocked`, and **nothing is logged**, so random URLs cannot grow the table.
2. Insert a `log_webhooks` row (headers with `authorization`, `cookie`, `x-api-key` and `x-webhook-auth` redacted; request capped at 64 KB).
3. **IP whitelist.** If `ip_whitelist` is set and the caller's address (`remoteIP`, which honours `trust_proxy`) is not in it: 403 `Forbidden: IP address not allowed`, logged as `403` in `log_webhooks`. This runs before the key check.
4. **Auth key.** The caller sends it as header `x-webhook-auth`, or `?auth=` / `auth` param. It is compared in constant time. A hook with no `authkey` is refused (401) unless `webhooks.allow_unauthenticated` is `true`.
5. **Validation.** `validations` is run through `VALIDATIONS.validateRule`. Failure: 400 with the errors.
6. **Run.** Inline (below) or queued.
7. The log row is updated with status, latency and response.

Inline: the response of `func_name` is returned to the caller (status `success` is added when missing); an exception logs 500 and returns `Webhook Function Execution Failed`.

The whitelist and the key are independent: use both for partners with fixed addresses. Behind a proxy, make sure `trust_proxy` is set correctly ([§3](03-framework-fundamentals.md)), otherwise `remoteIP` is the proxy's address.

### Queued webhooks

Set `use_queue = 'true'` to answer fast and run the function later. Needs the queue enabled; existing databases need the column (start once with `MIGRATION_MODE=IMPORT`).

| Step | What happens |
|---|---|
| Accept | Auth and validation run first. The log row is set to `202 Queued`, then the message is published on the shared `webhooks` queue |
| Answer | `202 {"status":"accepted"}`. The function's response is not returned |
| Queue down | `503`. A broker that does not answer in 5 s counts as down. The function is **not** run inline. The message may still arrive later, so a retried request can run twice |
| Consumer | `WEBHOOKS.runQueued` runs `func_name` with a context carrying `params`, `meta` (appid, method, remoteIP, headers) and `call` / `emit` / `broadcast`. The `auth` param and credential headers are left out of the message |
| Result | `log_webhooks` becomes `200` or `500` (with `keep_log` honoured). A throw is retried up to 5 times, then dead-lettered ([§16.1](#retries-and-dead-letters)) |

Tell senders to treat `202` as success and retry on `503` (and on timeouts). Keep handlers safe to repeat.

---

## 16.4 Auto jobs (cron)

`AUTOJOBS` ([api/controllers/autojobs.js](../api/controllers/autojobs.js)) schedules platform cron on **one node only**. At startup `AUTOJOBS.startJobs()` asks `SINGLETONMANAGER` to elect a leader (Redis lock `singleton:AUTOJOBS`); the winner loads and schedules all jobs with `node-cron`. If the leader dies, another node wins and reloads. See [§7.3](07-helpers-and-controllers.md).

### Defining a job

A row in `appdb.lgks_autojobs`, with `blocked = false` and `retired = false`:

| Column | Meaning |
|---|---|
| `name`, `plugin`, `description` | Labels. The runtime id is `<name>_<id>` |
| `schedule` | A `node-cron` expression (5 or 6 fields). Rows without one are skipped |
| `job_type` | `method`, `message`, `plugin`, `rest` or `script` |
| `job_script` | What to run, by type (below) |
| `params` | JSON passed to the job |
| `run_only_once` | `"true"`: after one run the job is deactivated and `retired` is set |
| `last_ran` | Updated after every run |

| `job_type` | `job_script` is | Result counts as success when |
|---|---|---|
| `method` | An action or function name, called with `_call(job_script, params)` | The call returns something truthy |
| `message` | A message event passed to `MESSAGING.sendMessage` | It returns something truthy |
| `plugin` | A file in `misc/automators/<name>.js` (matched by upper-cased file name) exporting `runJob(params, userId)` | `runJob` returns truthy |
| `rest` | Unused. `params` is an axios request config (`url`, `method`, `headers`, `data`) | The request returns |
| `script` | JavaScript text run with `eval` | It evaluates to something truthy |

Automator files are loaded when jobs load; an `initialize()` export is called once. A job returning a falsy value is logged `FAILED`, an exception `ERROR`.

Because `script` runs `eval`, only platform administrators should be able to write `lgks_autojobs` rows (which is why `misc/automators` files are editable only at platform level in `admin.files`).

Every job type catches exceptions: a throw is logged as `ERROR` (with the message) in `log_autojobs` and the job is rescheduled normally at its next tick. A `rest` job stores only the response `status` and `data`.

### Logging and control

Every run writes `logdb.log_autojobs` (status `SUCCESS` / `FAILED` / `ERROR`, payload, response, error message) and updates `last_ran`.

| Call | Does |
|---|---|
| `AUTOJOBS.reloadAllJobs()` | Stop everything, reload from the table |
| `AUTOJOBS.activateJob(id)` / `deactivateJob(id)` | Start or stop one loaded job |
| `AUTOJOBS.registerNewJob(row)` | Schedule a row created at runtime. A no-op on non-leaders, which pick the row up when they next become leader |
| `AUTOJOBS.runJobNow(row, userId)` | Run immediately (needs `guid`) |
| `AUTOJOBS.getActiveJobs()` / `getLoadedJobs()` | List ids |

AICore recurring tasks use this same scheduler ([§9.3](09-ai-layer.md)). There is no second cron.

---

## 16.5 Choosing where a schedule lives

| Schedule belongs to | Put it in |
|---|---|
| The platform (cleanup, sync, reports, AICore) | `lgks_autojobs` |
| A plugin and must run next to its code or data | the plugin's `logiks.json` `tasks` ([§17.4](17-nodejs-worker.md)) |
| A one-off, large, restartable batch | a worker long job, optionally started by a task |

---

## 16.6 Local worker threads (`WORKERS`)

`WORKERS` ([api/helpers/workers.js](../api/helpers/workers.js)) runs files named `api/workers/<name>.worker.js` in a thread or child process of the **same node**. It is separate from the cluster Workers of [§5](05-workers.md) and from the queue. Today the only user is the AICore agent lane `aiagent.worker.js` ([§9](09-ai-layer.md)).

| Setting | Default | Meaning |
|---|---|---|
| `WORKER_MODE` | `threads` | `threads` (`worker_threads`) or `process` (`child_process.fork`) |
| `MAX_CONCURRENCY` | `5` | Jobs in flight per worker; the rest wait in an in-memory FIFO |
| `AUTO_RESPAWN` | on | Respawn after a non-zero exit (`false` to disable) |

`loadWorker`, `unloadWorker`, `restartWorker`, `enqueueJob(name, payload)`, `broadcast(payload)`, `listWorkers()` and `autoload()` are described in [§7.2](07-helpers-and-controllers.md). The job queue is **in memory**: a restart loses waiting jobs. Use `QUEUE` when that matters. Workers have no globals; they log through `workerLog`, which forwards `log_system` lines to the main console tagged with the worker name. On `SIGINT` / `SIGTERM` all workers are stopped and the server's own shutdown handler exits the process.

---

## 16.7 Troubleshooting

| Symptom | Check |
|---|---|
| `QUEUE Not Initiated` | `queue.enable` is not `true`, or the driver failed to connect (see boot log) |
| Queued webhook answers `503` | Broker down or slow (5 s). The row in `log_webhooks` says `Queue Unavailable` |
| Log stays `202` | No node is consuming: check `WEBHOOKS.startQueueConsumer` ran, and that all nodes share `CLUSTER_TOKEN` |
| `QUEUE message … rejected` | Signature missing or invalid, or older than `queue.max_age_sec`. Different `CLUSTER_TOKEN` between nodes is the usual cause |
| Message in `lgksQueue.<key>.failed` | The handler threw 5 times. Read `x-error`, fix, republish |
| A cron job never runs | It is not the leader node: search the boot log for `AutoJobs Activation Started`. Also check `blocked`, `retired` and that `schedule` is set |
| A job runs on two nodes | Redis unreachable during election. Check [§12.1](12-troubleshooting.md) |
| Webhook returns 403 | The caller's IP is not in `ip_whitelist`. Check the `remoteIP` in `log_webhooks` and `trust_proxy` |
| Webhook returns 401 | No `authkey` on the row (and `webhooks.allow_unauthenticated` not set), or the wrong `x-webhook-auth` |

---

## 16.8 The plugin blacklist

Switches a plugin off for requests, on every gateway at once, with no restart and no change on the Workers. Use it for an incident ("stop `billing` now"), a bad release, or maintenance. Code: [api/lib/pluginblacklist.js](../api/lib/pluginblacklist.js), service [admin.plugins.blacklist](../api/services/admin/pluginblacklist.service.js).

```
GET  /api/admin/plugins/blacklist/list
GET  /api/admin/plugins/blacklist/check?plugin=billing
POST /api/admin/plugins/blacklist/add     { "plugin": "billing", "reason": "incident 42", "ttlSec": 3600 }
POST /api/admin/plugins/blacklist/remove  { "plugin": "billing" }
```

All calls need `Authorization: Bearer <platform admin token>`, and the paths are under the authenticated `/api` route group. `plugin` is the plugin folder name (its service name). `ttlSec` is optional: the entry ends by itself after that many seconds (without it, it stays until removed). `add` and `remove` are written to the audit log.

Example:

```bash
curl -X POST https://HOST/api/admin/plugins/blacklist/add \
  -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" \
  -d '{"plugin":"billing","reason":"incident 42","ttlSec":3600}'
# {"status":"success","entry":{"plugin":"billing","reason":"incident 42","by":"root","at":"...","expires_at":"..."}}
```

Errors: 400 `INVALID_PLUGIN`, 400 `PLUGIN_RESERVED`, 404 `PLUGIN_NOT_BLACKLISTED` (on `remove`), 403 `FORBIDDEN_PLATFORM_ADMIN_ONLY`.

**How it works**

- The list is one Redis hash, `pluginblock:list` (plugin id → reason, who, when, end). Every gateway reads the same list. Without Redis each gateway keeps its own list in memory, so run Redis in production.
- A gateway keeps a copy for 3 seconds. Every change broadcasts `pluginblock.changed`, so other gateways drop their copy at once.
- The check is a Moleculer middleware on the gateway broker. Any call a gateway makes to `<plugin>.<action>` is refused with `503 PLUGIN_BLOCKED` (and the reason): HTTP requests, `source` and `www` endpoints, queued and inline webhooks, AUTOJOBS `method` jobs, queue consumers.
- Platform services (`admin`, `auth`, `system`, `webhooks`, `worker`, `agents`, `mcp`, and so on) cannot be listed (`PLUGIN_RESERVED`), so an admin cannot lock themselves out.

**What it does not do**

- The plugin keeps running on its Workers: its own long jobs and scheduled tasks continue, and calls between two Workers do not pass a gateway, so they are not stopped. To stop it fully, also disable it on the Workers ([§4.8](04-microapps.md#enabling-and-disabling-plugins-at-runtime)).
- If Redis cannot be read, the last copy is used; with none, calls are allowed, so a Redis outage never takes the platform down. Set `plugin_blacklist.fail_closed: true` in `config.json` to refuse every plugin call instead (it then fails closed for all plugins, not just listed ones, since the list is unknown).

| Symptom | Check |
|---|---|
| A plugin answers 503 `PLUGIN_BLOCKED` | `GET /api/admin/plugins/blacklist/check?plugin=<id>`; remove it or wait for `expires_at` |
| A removed plugin is still refused on one gateway | A copy lives at most 3 s; longer means that gateway lost the `pluginblock.changed` event or is not on the same Redis |
| `admin.cache.flush` refuses `pluginblock:` | Protected on purpose; use `remove` |
