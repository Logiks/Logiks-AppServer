# 17. The Node.js Worker

> Audience: **plugin developers** and **platform engineers**. Source: the partner repo `Microapps-Worker-NodeJS`. Its own guides (`Readme.md`, `docs/Readme_plugins.md`, `docs/Readme_longjobs.md`, `docs/Readme_tasks.md`, `docs/Readme_express.md`) hold the full option tables; this chapter is the map and the AppServer-side view. Plugin anatomy and loading are in [§4](04-microapps.md), cluster behaviour in [§5](05-workers.md).

---

## 17.1 Boot and cluster membership

`index.js` loads `helpers/` and `controllers/` into globals, then:

1. `BOOSTRAP.start()` creates the broker (`nodeID = worker-<NODE_ID>-<host>-<pid>`, metadata `role: worker` and `color`).
2. Plugins are loaded, dependencies checked, plugins activated ([§4.3](04-microapps.md)).
3. `LONGJOBS.resume()`, then `TASKS.resume()`, so jobs left from the last run continue only after plugins have registered their handlers.
4. The worker registers with `system.registerWorker` (authenticated with `CLUSTER_TOKEN`), heartbeats every 10 s through `system.workerHeartbeat`, re-registers on transporter reconnect, and drains with `system.drainWorker` on `SIGINT` / `SIGTERM`.

Calls are retried only when they never ran (`SERVICE_NOT_FOUND`, `SERVICE_NOT_AVAILABLE`, `QUEUE_FULL`), so a timed-out request is never repeated. `CLUSTER_CALL_TIMEOUT_MS` sets the request timeout (default 10 minutes).

**Blue/green.** `WORKER_COLOR` (`blue` default) is sent in the metadata. The AppServer's `system.switchActiveColor` (`POST /system/switch-color`) sets the active colour; `ACTIVE_WORKER_COLOR` is its start value.

**Instance slots** (`helpers/instance.js`). Several processes may share one `NODE_ID` and one `data/` folder (PM2 `cluster` with more than one instance, or the overlap of a `pm2 reload`). Each claims the lowest free slot with a lock file in `data/instances/`: slot 0 is `NODE_ID`, then `NODE_ID-1` and so on. Long jobs, tasks and the event log store their files under the slot id, and a slot nobody holds any more is taken over within about 15 s. Do not share `data/` between machines.

---

## 17.2 Settings from the AppServer (remote config)

An admin can set a fixed list of worker settings from the AppServer without touching the worker's `.env`.

- Store: `appdb.lgks_workers`, one row per scope. `node_key = "*"` is global; any other key is the workers started with that `NODE_ID` and overrides the global row. Written through `admin.workerconfig` (`get`, `set`, `schema`, `running`, `effective`) ([§6.1](06-core-services-and-apis.md)).
- Allowed keys ([api/lib/workerconfig.js](../api/lib/workerconfig.js), identical copy in the worker): `ENABLE_FILE_EDIT`, `ENABLE_PLUGIN_INSTALL`, `ENABLE_PLUGINS_INSTALL_DEPS`, `ENABLE_DBMIGRATION`, `PLUGIN_INSTALL_HOSTS`, `PLUGIN_INSTALL_ALLOW_SSH`, `PLUGIN_INSTALL_ALLOW_PRIVATE`, `PLUGINS_WATCH`, `ENABLE_APP_UPDATE`, `LONGJOBS_*` (concurrency, keep days, timeout, health window, stall) and `EVENTLOG_MAX`. Folders, Redis URLs and secrets are never settable remotely.
- Both sides validate: the AppServer when saving, the worker again on receipt.
- Delivery: the heartbeat answer carries a revision; a different one makes the worker fetch `system.workerConfig` and put the values in `process.env`. Keys marked `restart` are read once at start and report `restartRequired`.
- The last settings are cached in `data/config/remote.json`, so a worker that starts while the AppServer is away still has them. A removed setting returns to its `.env` value. `WORKER_REMOTE_CONFIG=false` ignores the AppServer.

---

## 17.3 Long jobs (`LONGJOBS`)

For minutes-to-hours work such as looping 100000 records. Saved to disk, resumed from the last checkpoint after a restart, retried, with time limits, pause and priority.

```javascript
LONGJOBS.register("crm.recalculate", async (ctx) => {
    const ids = await loadIds(ctx.params.filter);              // same order every time
    await ctx.each(ids, async (id) => recalc(id), { batchSize: 200 });
}, { maxAttempts: 5, timeoutMs: 3600_000, remote: false });

await LONGJOBS.start("crm.recalculate", { filter: "active" }, { key: "recalc-active" });
```

Key rules: the list in `ctx.each` must be identical after a restart (checked; changed lists fail the job unless `onChange: "restart"`); work since the last checkpoint can run again, so make it repeatable; a handler that ignores `ctx.check()` / `ctx.signal` cannot be killed. Status: `queued`, `running`, `retrying`, `paused`, `completed`, `failed`, `cancelled`. Files: `data/longjobs/` (`LONGJOBS_DIR`).

From the AppServer, `worker.jobs` (`list`, `get`, `stats`, `types`, `start`, `cancel`, `pause`, `resume`, `retry`) is called with `{ nodeID }`. `start` works only for types registered with `remote: true` (else 403 `JOB_NOT_REMOTE`). Do not put secrets in job params: they are stored in the job file.

---

## 17.4 Scheduled tasks (`TASKS`)

Run at a time (`at`), on an interval (`every`) or by `cron` with an optional `tz`. Saved to `data/tasks/`, retried, one run recorded each time.

```json
"tasks": [
  { "name": "daily-report-sales", "handler": "reports.daily", "cron": "0 6 * * *", "tz": "Asia/Kolkata" }
]
```

Put it in the worker's or a plugin's `logiks.json` (plugin tasks are named `<plugin>:<name>`), or call `TASKS.schedule({...})`. Fields: `handler` or `longjob`, `params`, `maxAttempts` (3), `timeoutMs` (5 min), `catchup` (`once` / `skip`), `pauseAfter`, `singleton`, `enabled`.

**Every worker that holds a task runs it.** The same `logiks.json` on three workers runs it three times. Set `singleton: true` to let one win a Redis key (`TASKS_LOCK_REDIS`, else the `TRANSPORTER` if it is Redis). If Redis is unreachable the task runs anyway, since a double run is judged better than a missed one. Overlapping runs are skipped on one worker.

From the AppServer: `worker.tasks` (`list`, `get`, `handlers`, `schedule`, `unschedule`, `runNow`, `enable`, `disable`). The AppServer can schedule only handlers registered with `remote: true`, and change only tasks it created.

Compare with AUTOJOBS in [§15.2](15-system-blocks.md#152-how-the-blocks-connect).

---

## 17.5 Events and health

- `worker.events.list` (`type`, `level`, `afterId`, `since`, `limit` up to 1000) returns the saved event list, newest first; keep `lastId` and ask with `afterId` to follow. `EVENTLOG` keeps the last `EVENTLOG_MAX` (1000) events in `data/events/`. Types: `jobs.failed|completed|cancelled`, `tasks.failed|paused`, `worker.started`, `worker.config`.
- Failures are also broadcast on the cluster as `worker.jobs.failed`, `worker.tasks.failed` and so on, so the AppServer can alert.
- The worker's event tap (`helpers/eventtap.js`) forwards cluster events to the gateway as `logs.event`, which writes `log_sysevents` for the whole cluster (`ENABLE_EVENT_LOG=true`; see [§8](08-event-system.md)). Secrets and personal data are masked.
- `worker.node.healthCheck` reports `degraded` for failed long jobs, silent running jobs, jobs with no handler, failed or late tasks, missing handlers, failed plugins, a late AppServer heartbeat and event-loop lag. `admin.nodes.info` shows it.

---

## 17.6 Plugin runtime extras

**Express bridge** (`helpers/expressbridge.js`). A plugin whose `logiks.json` has `"express": { "entry": "app.js", "public": "public" }` runs an unmodified Express app: export it with `module.exports = app` instead of `listen()`. Requests arrive as actions and are replayed into the app (via `light-my-request`). `req.user` and `req.microapp` are provided. Static files in `public/` take a fast path (ETag, 2 MB cap by default). Multipart uploads, WebSockets and SSE are not supported. The gateway must pass `ctx.meta.$http` (headers, query, ip).

**JSX compiler** (`helpers/jitcompiler.js`). `.jsx` files are compiled with `@swc/core` to the `.js` next to them and cached until the file changes. Use it for dynamic UI components.

**Watch mode.** `PLUGINS_WATCH=true` reloads a plugin when `api.js`, `routes.json`, `logiks.json` or `menus/` change. Development only.

---

## 17.7 Installing and updating

Off by default; both need `ENABLE_FILE_EDIT=true`, and installs need `ENABLE_PLUGIN_INSTALL=true`.

| Flow | Admin service (AppServer) | Worker service | Notes |
|---|---|---|---|
| Install a plugin | `admin.plugins.install`, `chunk` (upload parts of 512 KB), `records`, `rollback`, `transfer` | `worker.install` | From git repo, URL (zip / tar.gz) or upload; several workers at once. Unpacked to `temp/plugin-staging/`, checked (has `logiks.json`, safe name, no links, size caps 50 MB packed / 300 MB unpacked), old copy backed up, dependencies installed, DB changes applied, loaded. On failure the old plugin is put back. DB changes are not undone |
| Update plugins from git | `admin.plugins.updates` `check`, `apply`, `rollback` | `worker.install.gitCheck` / `gitUpdate` / `gitRollback` | Fast-forward only; refused with uncommitted changes; rolled back automatically on failure |
| Update the worker itself | `admin.update` | `worker.update` (`info`, `check`, `apply`, `rollback`) | Needs `ENABLE_APP_UPDATE=true` and PM2 / Docker / Kubernetes to restart it. A version running 30 s is marked confirmed |

Installs are restricted by `PLUGIN_INSTALL_HOSTS`, and private-network and `ssh://` sources are refused unless `PLUGIN_INSTALL_ALLOW_PRIVATE` / `PLUGIN_INSTALL_ALLOW_SSH` are set. Git logic is the shared `lib/gitops.js` (one identical copy in each repo).

---

## 17.8 Control services

Every `worker.*` service is callable by gateways only (`COMMONS.assertAppServer`). Admin services reach them through `_WORKERS.callWorker` / `callWorkers` ([api/helpers/_workers.js](../api/helpers/_workers.js)): platform admin required, the worker must be online (else `WORKER_NOT_FOUND`), and each write is audited in `log_audit`.

| Service | Actions (summary) |
|---|---|
| `worker.node` | `info`, `stats`, `healthCheck`, `processInfo`, `jobs` (requests running now), `listPlugins`, `restart` |
| `worker.files` | `listFiles`, `getFile`, `putFile`, `deleteFile`, `getVers`, `revertFile` (versions in `temp/files/`) |
| `worker.plugins` | `info`, `dbTables`, `list`, `enable`, `disable`, `reload`, `copy`, `move`, `delete`, `listDeleted`, `restore` |
| `worker.dev` | `validatePlugin`, `validateAll`, `analyseQueries`, `logs` |
| `worker.install` / `worker.update` | [§17.7](#177-installing-and-updating) |
| `worker.jobs` / `worker.tasks` | [§17.3](#173-long-jobs-longjobs) / [§17.4](#174-scheduled-tasks-tasks) |
| `worker.events` | `list` |

`enable` / `disable` switch a plugin on or off at runtime without a restart ([§4.8](04-microapps.md#enabling-and-disabling-plugins-at-runtime)); to refuse requests cluster-wide without touching Workers use the [plugin blacklist](16-queues-jobs-and-webhooks.md#168-the-plugin-blacklist).

Restart sends the worker SIGTERM; without PM2, Docker or Kubernetes it answers `RESTART_NOT_AVAILABLE`.

---

## 17.9 Development and tests

- `npm run new-plugin -- <name>` makes a starter plugin (`scripts/new-plugin.js`); `examples/sample` and `examples/express_demo` are working references.
- `npm test` uses Node's built-in runner: bootstrap, cluster (a full worker next to a stand-in AppServer on one in-process transporter), event log and tap, instance slots, long jobs, tasks (including the singleton lock against a fake Redis), plugin install and remote config. `WORKER_ROOT` points tests at their own `plugins/` and `data/`.
- Production: PM2 with `ecosystem.config.js` (`npm run deploy`).

### Environment summary

| Variable | Purpose |
|---|---|
| `TRANSPORTER`, `TRANSPORTER_SERIALIZER`, `NAMESPACE` | Must match the AppServer |
| `NODE_ID`, `WORKER_COLOR`, `CLUSTER_TOKEN` | Identity, blue/green, shared secret |
| `ENABLE_FILE_EDIT`, `ENABLE_PLUGIN_INSTALL`, `ENABLE_PLUGINS_INSTALL_DEPS`, `ENABLE_DBMIGRATION`, `ENABLE_APP_UPDATE`, `PLUGINS_WATCH` | Capability switches (all off by default except dependency install) |
| `LONGJOBS_*`, `TASKS_*`, `EVENTLOG_*`, `INSTANCE_DIR` | Job, task, event and slot settings |
| `WORKER_REMOTE_CONFIG`, `WORKER_ROOT`, `PLUGIN_LOG_LEVEL` | Remote config switch, test root, log level |
