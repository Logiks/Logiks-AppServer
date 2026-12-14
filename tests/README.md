# Test framework

Two independent suites, meant for periodically revalidating the system -
run the whole thing, or just the part you're touching.

- **`tests/unit/`** - pure logic and structural checks. No DB, cache,
  transporter, or HTTP server involved. Runs anywhere, in a few seconds.
  - `misc.test.js`, `uniqueid.test.js` - pure helper functions.
  - `services-schema.test.js` - requires every `api/services/**/*.service.js`
    file directly and checks it still exports a valid Moleculer schema
    (a `name`, and action defs with a real `handler`). Cheap full-repo
    regression check - catches a broken require or malformed action before
    it would otherwise only surface as a 500 at request time.
  - `public-service.broker.test.js` - boots a bare, DB-less
    `ServiceBroker` and calls a real service's actions with `broker.call()`
    directly, skipping the HTTP gateway entirely. The pattern (see
    `helpers/brokerHarness.js`) only works for services whose code paths
    under test don't touch DB/cache - most don't, so that's the ceiling
    of this tier; anything else belongs in `tests/http`.

  - The admin services (`api/services/admin/`) are tested on small in-process clusters (`helpers/adminCluster.js`: gateways and a fake worker on the "Fake" transporter, no Redis, files in a temporary folder):
    - `admin-access.test.js` - who may call what (platform admin, tenant admin, others), what is forwarded to the `worker.*` services, restart and rolling restart.
    - `admin-files.test.js` - `SAFEPATH`, and the file services (`admin.files`, `admin.apps`, `admin.media`): tenant limits, versions and revert, forwarding to another gateway, the `admin.files.changed` cache event.
    - `event-log.test.js` - `helpers/eventtap.js` (what is recorded from an event, secrets, exclusions, writing to `log_sysevents`) and `admin.events`.
    - `worker-registry.test.js` - the worker registry kept in Redis, shared by two gateways.
    - `service-events.test.js` - every event handler of every service takes the context (Moleculer 0.15 passes `ctx`, the payload is `ctx.params`).
    - `admin-config-alerts.test.js` - `admin.config` (secrets hidden, only the three safe settings, type checked, audited) and `admin.alerts` (rules forwarded to the monitor, percent over 100 refused).
    - `admin-audit-cache-sessions.test.js` - `admin.audit` (filters are SQL values, a tenant admin sees only their app, hash verify), `admin.cache` (status, prefix flush, protected prefixes need `force`), `admin.sessions` (tenant isolation, revoke). Uses `helpers/adminRedis.js`, a Redis stand-in with scan, TTL, hashes and INFO.
    - `admin-dashboard-updates.test.js` - `admin.dashboard` (averages, change over the hour, a failing part leaves `problems`) and `admin.plugins.updates` (forwarded to the worker, worker must be online).
    - `admin-thirdparty.test.js` - `admin.thirdparty`: private, link-local and IPv4-in-IPv6 addresses are refused (on add, on update, and again at connect time), status/uptime/degraded rules, against a local HTTP server.

  - The security- and data-integrity-sensitive logic has its own suites, all
    DB-free, using the in-memory fakes in `helpers/fakes.js` (a Redis stand-in,
    a `_CACHE` surface, `LogiksError`):
    - `db-where.test.js` - the MySQL where-builder and the shared column/operator
      validators every SQL driver uses.
    - `query-builder.test.js` - `QUERY` value escaping, dropping request-supplied
      `"RAW"` filters, and parameters substituted into RAW clauses.
    - `db-migrator.test.js` - schema diff and DDL generation (primary keys,
      auto-increment, defaults, indexes, legacy index-name inference), run
      against the shipped `misc/dbschema` files too.
    - `queue-signing.test.js` - queue messages are signed and verified;
      forged, unsigned, expired and replayed-on-another-queue ones are dropped.
    - `auth-sessions.test.js` - token verification, "log out everywhere",
      S2S/TL use limits (including a concurrency check).
    - `otp.test.js` - one-shot OTP/TOTP validation with attempt limiting.
    - `client-ip.test.js` - when `X-Forwarded-For` is believed.
    - `mcp-registry.test.js` - admin-only system tools.
    - `tasks-service.test.js`, `aicore.test.js` - tenant scoping of tasks,
      conversation privacy, engine failure handling, Claude request shaping.
    - `provider-load-balancer.test.js` - provider policies, state shared through
      Redis across nodes, crashed-node cleanup, one-time failover that never
      duplicates an action, breaker, Redis-outage fallback.
    - `uploads-path.test.js`, `sse-ownership.test.js`, `webhooks.test.js`,
      `datamodel-hooks.test.js` - path containment, stream ownership, webhook
      auth and log redaction, model hooks.

    When a change touches one of these areas, run `npm run test:unit` before
    anything else; it finishes in about two seconds.

- **`tests/http/`** - hits a *live* AppServer instance over HTTP, the same
  way a real client would: login, bearer token, real routes. This is the
  tier that actually revalidates "does the running system work" - DB,
  cache, auth, the gateway's own routing/whitelisting, all included.
  It's a client, not a bootstrapper: point it at whatever's running
  (your local dev server by default, or a staging box) via `TEST_BASE_URL`
  rather than having it spawn a new instance.
  - `health.test.js`, `auth.test.js`, `me.test.js`, `developers.test.js`,
    `static-assets.test.js` - hand-written, assert on actual response
    shape/business behavior for the paths that matter most.
  - `endpoint-coverage.test.js` - breadth, not depth. Pulls the *live*
    route list straight from the gateway (the same data the OpenAPI spec
    is generated from) and hits every single registered endpoint, so new
    routes get covered automatically without anyone updating a hand-kept
    list. GETs run with a real token and only check "didn't crash" (500).
    Mutating calls run with NO token - anything actually private 401s
    before its handler ever touches the DB, so this can never execute a
    real create/update/delete; the few genuinely-public mutating routes
    (`auth.*`, `webhooks.*`) are designed to tolerate arbitrary input by
    nature. SSE and the wildcard page renderer are the only two routes
    explicitly excluded (long-lived/not a request-response shape) - see
    the comment at the top of that file for why.

## Running it

```sh
npm test                          # everything
npm test -- --selectProjects unit # just the DB-less tier
npm test -- --selectProjects http # just the live-HTTP tier (needs a running server)

npx jest tests/unit/misc.test.js        # a single file
npx jest -t "slugify"                   # by test name, across files
```

## Configuring the HTTP tier

The `tests/http` project needs a reachable AppServer. By default it polls
`http://localhost:${PORT}/health` (from `.env`, so your local dev server via
`npm start`); if nothing answers within 30s it fails with a clear message
instead of hanging.

To point it at something else (staging, a different port, a non-default
test account), copy `.env.test.sample` to `.env.test` and load it before
running tests, eg:

```sh
env $(grep -v '^#' .env.test | xargs) npm test -- --selectProjects http
```

| Variable | Default | Purpose |
| --- | --- | --- |
| `TEST_BASE_URL` | `http://localhost:${PORT}` | Instance the HTTP suite targets |
| `TEST_USERNAME` | `admin` | Login used by `auth`/`me` suites |
| `TEST_PASSWORD` | `admin123` | " |

`.env.test` is gitignored - don't put real staging/prod credentials in
`.env.test.sample`.

## Writing data-touching HTTP tests

The target DB is whatever `TEST_BASE_URL` happens to be pointed at (by
default, your own dev DB) - not a disposable test schema. Any test that
creates data (a dbops row, an uploaded file, ...) must register its own
teardown with `tests/http/helpers/cleanup.js` right after creating the
resource, and call `runCleanup()` in an `afterAll`:

```js
const { registerCleanup, runCleanup } = require("./helpers/cleanup");

afterAll(runCleanup);

test("creates and cleans up a thing", async () => {
	const created = await client.post("/api/...", { ... });
	registerCleanup(() => client.post("/api/.../delete", { id: created.data.id }));
	// ...assertions...
});
```

Prefer read-only/idempotent checks (the existing suites are all read-only)
wherever a domain doesn't actually need to be exercised end-to-end.

## Adding a new domain suite

`endpoint-coverage.test.js` means every route gets *reachability* coverage
automatically, but `dbops`, `admin`, `files` (upload), `tasks`, `agents`
etc. don't have hand-written *business-logic* tests yet - their actions
need real module/table/workflow names that only you know for this
deployment, so fabricating example calls for them risked shipping tests
that silently assert the wrong thing. Follow the pattern in
`tests/http/me.test.js` (login once in `beforeAll`, assert on status +
shape) and add cleanup per the section above if the test creates anything.
