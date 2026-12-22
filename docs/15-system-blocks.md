# 15. System Blocks

> Audience: **architects**, **new maintainers** and anyone asking "where does X live, and which chapter explains it?"

The platform is two repositories that run as one cluster:

| Repo | Role |
|---|---|
| **Microapps-AppServer** (this repo) | The Gateway. HTTP entry, auth, platform services, admin, AI layer, queue and job controllers |
| **Microapps-Worker-NodeJS** | A hot-pluggable Worker that hosts plugins (microapps), long jobs and scheduled tasks. Joins the cluster over the shared transporter |

(A Python worker, `Microapps-Worker-Python`, also exists for specialised compute. It is not covered here.)

This chapter splits the system into blocks and says where each is documented. Anything marked **Gap closed** was missing or wrong before this chapter was written.

---

## 15.1 The Blocks

### AppServer

| # | Block | Where in code | What it does | Documented in |
|---|---|---|---|---|
| A1 | **Bootstrap & configuration** | [index.js](../index.js), [api/baseapp.js](../api/baseapp.js), [api/startupChecks.js](../api/startupChecks.js), `config.json`, `env_sample` | Loads helpers then controllers into globals, refuses weak secrets outside development, runs migrations, starts queue consumers and cron | [§2](02-getting-started.md), [§3](03-framework-fundamentals.md) |
| A2 | **API Gateway** | [api/server.js](../api/server.js) | Moleculer broker + `moleculer-web` route groups, CORS, rate limits, auth, bulkhead, circuit breaker, idempotency | [§5.1](05-workers.md), [§6.2](06-core-services-and-apis.md) |
| A3 | **Idempotency** | [api/lib/idempotency.js](../api/lib/idempotency.js) | `Idempotency-Key` replay protection on write requests | [§6.2](06-core-services-and-apis.md) |
| A4 | **AuthN / AuthZ** | `authlogin`, `authToken`, `authkey`, `authFederated`, `rbac`, `abac`, `tenant`, `users`, `keyManager` | JWT, API keys, federated SSO, roles, scopes, attribute policies, tenancy | [§3](03-framework-fundamentals.md), [§7.3](07-helpers-and-controllers.md) |
| A5 | **Platform services** | [api/services/](../api/services/) | `auth`, `application`, `data`, `dbops`, `query`, `files`, `logs`, `me`, `modules`, `pages`, `public`, `system`, `tenant`, `userstates`, `utils`, `sse`, `webhooks` | [§6](06-core-services-and-apis.md) |
| A6 | **Admin layer** | [api/services/admin/](../api/services/admin/) | Node, plugin, file, app, media, monitor, alerts, audit, sessions, pm2, update, worker-config, plugin install/update | [§6.1](06-core-services-and-apis.md), [§17](17-nodejs-worker.md) |
| A7 | **Data layer** | `_db`, `_docdb`, `db/` (drivers, transactions, write buffer), `dbOps`, `query`, `dbMigrator` | Multi-driver DB access, transactions, deferred writes, migrations | [§7.2](07-helpers-and-controllers.md) |
| A8 | **Cache & singleton election** | [api/cache.js](../api/cache.js), `singletonmanager` | Redis cache, locks, leader election | [§5.3](05-workers.md), [§7.3](07-helpers-and-controllers.md) |
| A9 | **Event system** | broker events, `eventtap`, `logs.*` events | Fan-out events, the `log_sysevents` tap | [§8](08-event-system.md) |
| A10 | **Queue** | [api/helpers/queue.js](../api/helpers/queue.js), [queue/](../api/helpers/queue/) | Signed, durable, cross-node message queue over NATS JetStream, RabbitMQ or BullMQ | **[§16](16-queues-jobs-and-webhooks.md)** (Gap closed) |
| A11 | **Webhooks** | [api/controllers/webhooks.js](../api/controllers/webhooks.js), [webhooks.service.js](../api/services/webhooks.service.js) | Inbound endpoints: auth key, validation, logging, inline or queued run | **[§16](16-queues-jobs-and-webhooks.md)** (Gap closed; per-webhook IP whitelist now enforced) |
| A12 | **AUTOJOBS (cron)** | [api/controllers/autojobs.js](../api/controllers/autojobs.js), `misc/automators/` | Leader-elected `node-cron` scheduler with five job types | **[§16](16-queues-jobs-and-webhooks.md)** (Gap closed) |
| A13 | **Local worker threads** | [api/helpers/workers.js](../api/helpers/workers.js), [api/workers/](../api/workers/), `workerLog` | In-process worker threads / forked processes (used by AICore) | [§7.2](07-helpers-and-controllers.md), **[§16.6](16-queues-jobs-and-webhooks.md)** |
| A20 | **Plugin blacklist** | [api/lib/pluginblacklist.js](../api/lib/pluginblacklist.js), [admin/pluginblacklist.service.js](../api/services/admin/pluginblacklist.service.js) | Redis-backed list of plugins whose requests every gateway refuses | **[§16.8](16-queues-jobs-and-webhooks.md#168-the-plugin-blacklist)** |
| A14 | **Remote worker control** | [api/helpers/_workers.js](../api/helpers/_workers.js), [api/lib/workerconfig*.js](../api/lib/) | Admin → `worker.*` calls with audit; settings pushed to workers | [§5.2](05-workers.md), **[§17](17-nodejs-worker.md)** (Gap closed) |
| A15 | **AI layer (AICore)** | [api/controllers/aicore/](../api/controllers/aicore/), `knowledge`, `tooling`, `mcp/` | Personas, agent loop, tasks, RAG, MCP server | [§9](09-ai-layer.md), [§14](14-aicore-setup.md) |
| A16 | **Providers & integrations** | `providers`, `provider_load_balancer`, `apibox`, `vendors`, `messaging`, `fabric` | Outbound calls, provider load balancing, dynamic proxy, mail/SMS | [§7.3](07-helpers-and-controllers.md), [§10](10-common-modules.md) |
| A17 | **Templates, i18n, UI JSON** | `templates`, `lingualizer`, `jsonProcessor`, `navigator`, `dataModels` | Templates, `.ling` language files, menus, JSON UI components | [§13](13-template-engine.md), [§7.2](07-helpers-and-controllers.md) |
| A18 | **Logging & audit** | `logger`, `_dbLogger`, `logs.service` | Winston files, `logdb` tables, audit integrity | [§11](11-audit-logs.md) |
| A19 | **Developer tooling** | `developers.swagger`, [public/docs](../public/docs), `public/openapi`, [tests/](../tests/) | OpenAPI, doc site, test suites | [§6.4](06-core-services-and-apis.md), [tests/README.md](../tests/README.md) |

### Worker (Microapps-Worker-NodeJS)

| # | Block | Where (in the worker repo) | What it does | Documented in |
|---|---|---|---|---|
| W1 | **Bootstrap & cluster membership** | `index.js`, `helpers/boostrap.js`, `helpers/instance.js` | Broker start, register/heartbeat/drain, instance slots when processes share a `NODE_ID`, blue/green colour | [§4.3](04-microapps.md), **[§17.1](17-nodejs-worker.md)** (Gap closed) |
| W2 | **Plugin loader** | `helpers/plugins.js`, `helpers/baseapp.js` | Discover, install dependencies, activate, hot reload (`PLUGINS_WATCH`) | [§4](04-microapps.md) |
| W3 | **Plugin runtime extras** | `helpers/expressbridge.js`, `helpers/jitcompiler.js` | Run an Express app as a plugin; compile `.jsx` on the fly | **[§17.6](17-nodejs-worker.md)** (Gap closed) |
| W4 | **Long jobs** | `helpers/longjobs.js` | Checkpointed, resumable, retried long loops | **[§17.3](17-nodejs-worker.md)** (Gap closed) |
| W5 | **Scheduled tasks** | `helpers/tasks.js` | Persisted at / every / cron tasks, optional cluster-wide singleton | **[§17.4](17-nodejs-worker.md)** (Gap closed) |
| W6 | **Event log & event tap** | `helpers/eventlog.js`, `helpers/eventtap.js`, `helpers/activity.js` | Saved worker events; cluster events forwarded to the gateway's `log_sysevents` | [§8](08-event-system.md), **[§17.5](17-nodejs-worker.md)** |
| W7 | **Remote config** | `lib/remoteconfig.js`, `lib/workerconfig.js` | Settings the AppServer sets, applied through the heartbeat | **[§17.2](17-nodejs-worker.md)** (Gap closed) |
| W8 | **Install & update** | `lib/plugininstall.js`, `lib/gitops.js`, `services/worker/install.service.js`, `update.service.js` | Install plugins from git / URL / zip, update from git, roll back; update the worker itself | **[§17.7](17-nodejs-worker.md)** (Gap closed) |
| W9 | **Control services** | `services/worker/*.service.js` | `worker.node`, `.files`, `.plugins`, `.dev`, `.install`, `.update`, `.jobs`, `.tasks`, `.events`; gateway-only | [§5.2](05-workers.md), **[§17.8](17-nodejs-worker.md)** |
| W10 | **Scaffolding & tests** | `scripts/new-plugin.js`, `test/` | Starter plugin generator, `npm test` suites | [§4.6](04-microapps.md), **[§17.9](17-nodejs-worker.md)** |

---

## 15.2 How the Blocks Connect

```
 client ──HTTP──▶ A2 Gateway ──▶ A4 auth ──▶ A5/A6 services ──▶ A7 data
                      │                              │
                      │ /webhooks ──▶ A11 ──publish──▶ A10 Queue ──▶ consumer (any gateway)
                      │                                   ▲
                      │                    A15 AICore ────┘ (aicore.agent.run)
                      │
   A12 AUTOJOBS (leader, A8) ──▶ method / message / plugin / rest / script
                      │
 broker (transporter) ┴──▶ W1 Worker ─▶ W2 plugins, W4 long jobs, W5 tasks
          ▲                           └▶ W9 worker.* control services ◀── A14 ◀── A6 admin
          └── heartbeat answer carries the settings revision (W7)
```

Three scheduling mechanisms exist and are easy to confuse:

| Mechanism | Runs where | Persisted in | Use for |
|---|---|---|---|
| **AUTOJOBS** (A12) | Gateway, on the elected leader only | `lgks_autojobs` table | Platform cron: call an action, send a message, hit a URL |
| **Worker tasks** (W5) | Each worker that holds the task (or one, with `singleton`) | `data/tasks/*.json` on the worker | Plugin-owned schedules that must run next to plugin code |
| **Worker long jobs** (W4) | One worker | `data/longjobs/*.json` on the worker | One big resumable loop, started by code, a task, or the AppServer |

And three queueing mechanisms:

| Mechanism | Durable | Crosses nodes | Use for |
|---|---|---|---|
| **QUEUE** (A10) | Yes (broker-held) | Yes | Work that must survive a restart and be retried (queued webhooks, AICore runs) |
| **Broker events** (A9) | No (default transporters) | Yes | Notifications and fan-out |
| **`_DB.db_insertQueue` / `db_updateQueue`** (A7) | Yes (Redis list) | Yes | Batching many small DB writes |

---

## 15.3 Coverage Check

Result of comparing every block above with the chapters: all blocks are now covered. The table lists what changed.

| Finding | Before | Now |
|---|---|---|
| The `QUEUE` helper, its three drivers, message signing, retries and dead letters had no documentation | Only config keys in §3 | [§16.1–16.2](16-queues-jobs-and-webhooks.md) |
| §8.3 said "Logiks does not bundle a job queue" and that the `queue` config block is not wired | Wrong | Corrected, points to §16 |
| `AUTOJOBS` had a one-line table row | Job types, tables, run-once, leader behaviour undocumented | [§16.4](16-queues-jobs-and-webhooks.md) |
| The webhook request pipeline was only described for queued webhooks | Auth, validation and logging undocumented | [§16.3](16-queues-jobs-and-webhooks.md) |
| §1 and §6 claimed webhooks are "IP whitelisted per webhook", but `sys_webhooks.ip_whitelist` was never read | Claim was false | Enforced in code (403); documented in [§16.3](16-queues-jobs-and-webhooks.md) |
| Worker long jobs, tasks, event log, instance slots, remote config, install/update, Express bridge, JIT compiler lived only in the worker repo's README | Not in this doc set | [§17](17-nodejs-worker.md) |
| `14-aicore-setup.md` was missing from the index | Unlisted | Added to [00-index](00-index.md) |
| `log_queue` was missing from the log catalogue | Unlisted | Added to [§11.6](11-audit-logs.md) |

Known remaining gaps: none found in this pass.
