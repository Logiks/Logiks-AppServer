# 18. Troubleshooting Guide: Issues We Have Hit

> For developers and operators. Each entry is a question, the symptom you see, the cause, and the fix. The first sections are problems that were found and fixed in this codebase (the commit is named so you can read the change). The last section lists problems that can happen but have not been seen yet.
>
> For the general symptom list by area, see [12. Troubleshooting & FAQ](12-troubleshooting.md). This chapter is the history of real bugs.

---

## 18.1 Database & Transactions

**Q: A `trx` call inside `_DB.db_transaction` seems to run, but the whole block is rolled back with "A trx call was not awaited".**
You started a `trx.db_*` call and did not `await` it before the block returned. The transaction is one connection, so calls are queued and run one at a time. A call still pending at the end makes the block roll back on purpose. Await every `trx` call. `Promise.all([...])` is fine: the calls still run in order. (Fixed in `b482530`.)

**Q: A transaction fails with "This transaction has already ended" or rethrows an earlier error.**
Once one statement in the block fails, every later `trx` call throws that same failure instead of running. Fix the first error, which is the one in the log. A call made after the block ended gives "already ended", so check for a missing `await` or a callback that runs late.

**Q: The server crashed when a PostgreSQL connection dropped in the middle of a transaction.**
A client checked out of the `pg` pool had no `error` listener, and Node ends the process on an unhandled `error` event. The driver now attaches a listener for the life of the transaction, logs `PGSQL connection lost in a transaction`, and the next statement fails, which rolls the transaction back. Look for that log line to find the cause (network, DB restart, idle timeout). (Fixed in `b482530`.)

**Q: A deadlock was not retried, or a normal error was retried over and over.**
Retries (`options.retries`, default 2) are only for deadlocks. Two things were wrong before:
- On SQL Server the error code is just `EREQUEST`, so the message `was deadlocked on` is what identifies a deadlock.
- On other drivers the message quotes your data. A row containing the word "deadlock" must never decide whether to retry, so the message is only trusted for SQL Server.

The write buffer applies the same rule: it strips quoted values from the message before it decides if an error is temporary (connection lost, too many connections, lock wait) or permanent. A permanent error is moved out of the way. A temporary one stays in Redis for a later flush. (Fixed in `628fe47`.)

**Q: Buffered writes (`db_*` through the write buffer) updated rows of the wrong tenant.**
A `where` such as `{ id, guid: undefined }` loses the `guid` key when it is turned into JSON on the way through Redis. The update then matched every tenant's row. Undefined values are now stored as `null`, which is what a direct `db_updateQ` sends. If you build a `where` from a variable, check that the variable is set before you queue the write. (Fixed in `628fe47`.)

**Q: Buffered rows were written twice after a restart.**
The server used to exit while a flush was in the middle of a statement. Shutdown now calls `_DB.db_stopWriteBuffer()` before the broker stops. It lets the running statement finish and be removed from its list. Rows still waiting stay in Redis for the next node. If you see duplicates, check that your process manager waits for the shutdown (the hard exit timer is 10 seconds). (Fixed in `628fe47` and `49817e6`.)

**Q: A buffered write fails with `ACCESS_DENIED` or an authentication error and the table stops being written.**
Wrong or rotated database credentials are now treated as a temporary error, so the rows are kept and retried after you correct the password. Fix the credentials in `config.json` / `.env` and restart. The buffered rows are still in Redis. (Fixed in `628fe47`.)

**Q: `Error in query (1052): Column 'id' in group statement is ambiguous`.**
The JSON processor's grouped lookups always used `id` as the default key. When your column list has `... AS value`, the key is now `value`. If you still get 1052, qualify the column with its table (`t.id`) in `cols`. (Fixed in `4e6237e`.)

**Q: A raw SQL string in a query definition returns "Invalid JSON Query String".**
Query definitions were assumed to be JSON. A string that is not valid JSON is now treated as plain SQL by `QUERY.parseSQLQuery`. The placeholders `${key}`, `{{key}}`, `#key#` and `%key%` are filled with escaped values, and request filters are added as `WHERE` or `AND`. If the result is empty, check that the string is not half JSON (a missing quote makes it fall into the SQL path). (Fixed in `536b672`.)

**Q: SQL knowledge search fails on PostgreSQL, SQL Server or DuckDB.**
It used MySQL back-ticks and `LIMIT` for every engine. Each dialect now has its own quoting, `LIKE ... ESCAPE` clause and row limit (`TOP n` on SQL Server). MySQL still tries full-text first and falls back to `LIKE` when there is no `FULLTEXT` index on exactly those columns (the log shows `full-text search of '<code>' failed ... using LIKE`). Other engines are not supported and throw `does not support the <name> database`. (Fixed in `336edf8`.)

---

## 18.2 Startup, Shutdown & Logs

**Q: The server exits at once on SIGTERM, and the last writes or events are lost.**
Moleculer registers its own signal handler, which exits as soon as the broker stops. That cut off the shutdown steps in `api/server.js`. The gateway broker is now created with `skipProcessEventRegistration: true`, so our own shutdown (flush buffers, stop the broker, then exit) runs to the end. If you add a new broker, set the same option. (Fixed in `49817e6`.)

**Q: The console is too noisy, or hides what I need.**
Console output is filtered by `SERVER_CONSOLE_LOG_LEVEL`. The default is `warn` when `NODE_ENV=production` and `info` otherwise. The old name `CONSOLE_LOG_LEVEL` is no longer read, so a setting with the old name does nothing. Migration and boot messages are at `info`. (Renamed in `2f8551d`; boot logs cleaned in the "Boot Log Fixes" and "Log fix" commits.)

**Q: Tables are missing, or the migrator says nothing happened.**
See [12.4](12-troubleshooting.md#124-data--migrations). The shipped `env_sample` has `MIGRATION_MODE=EXPORT`. To create tables, run once with `MIGRATION_MODE=IMPORT` and wait for `Post Initalization Completed`.

---

## 18.3 Auth, Users & Login Locks

**Q: A user is locked out after failed logins. How do I unlock them?**
The auth service counts failures in Redis under `loginfail:<appid>:<username>` (username in lower case). At `security.login_max_attempts` failures (default 5) the account is locked until the key expires (`security.login_lock_seconds`, default 15 minutes). An admin can now clear it:
- `GET /admin/loginLocks` (action `admin.loginLocks`) lists locked accounts. Add `onlyLocked=false` to also see accounts that have some failures. A tenant admin sees their own app. A platform admin sees all apps, or one with `appid=`.
- `POST /admin/loginLocks/unlock` with `{ "username": "..." }` (action `admin.unlockLogin`) clears the counter. It is written to the audit log as `ADMIN_LOGIN_UNLOCKED`.

Errors: `CACHE_DOWN` (503) means Redis is not ready, as the counters live there. `NOT_LOCKED` (404) means the username has no failures on record. This also happens when the username is spelled differently or the app id is wrong. (Added in `3969d30`; see [06](06-core-services-and-apis.md).)

**Q: A provider call returns 401 although the key is set.**
The provider row's `authorization` value is compared in lower case, and the header is built from it: `apikey` and `bearer` send `Bearer <key>`, `basic` sends `Basic <key>`. Previously only the exact text `apikey` worked, so `Bearer`, `API_KEY` or `Basic` rows sent no `Authorization` header. Check the type in the provider row. For `basic`, the stored key must already be the base64 `user:password` value. (Fixed in `1595a59`.)

---

## 18.4 API & Services

**Q: `developers.*` route listing returns a validation error for `allAPI` or `allServices`.**
These parameters were declared as strings, but the value `false` or `true` from a query string was compared as a string. They are now booleans with conversion, so `?allAPI=true` works. Note that the developer services exist only when `NODE_ENV=development`. (Fixed in `fc81bdd`.)

**Q: Application info shows no feature flags, or the flags look like `{}` plus a Promise.**
`CTRLCENTER.getAppFeatureFlags` is async. Without `await`, `_.extend` merged a Promise, not the flags. Always `await` it. The same applies to other controller helpers that return a Promise. (Fixed in `41e1d26`.)

**Q: `dbops` actions fail with `crypto is not defined`.**
The service used `crypto` without requiring it. It is now required at the top of `dbops.service.js`. If another service reports a missing built-in, check its `require` lines first. (Fixed in `c6f9f40`.)

**Q: The same request is run twice when the client retries.**
Send an idempotency key with write requests. The key is remembered for `IDEMPOTENCY_TTL_SECONDS` (default 86400). A second request with the same key gets the first answer. Without a key, the server cannot tell a retry from a new call.

**Q: A provider call times out after 30 seconds.**
That is the default for a single call (`timeout_ms` or `timeout` in the call options). A server-wide provider cap is `PROVIDER_TIMEOUT_MS` (shipped as 300000). Set `timeout_ms` on the call when one provider is slow.

---

## 18.5 Tests

**Q: Unit tests print a lot of log noise, or fail on `LogiksError is not defined`.**
The test setup provides global stubs (`LogiksError` among them) and silences the logging helpers. Load your test through the existing setup in `jest.config.js` and `tests/`, and add any new global your code needs to the stub file. Redis-based features (login locks, write buffer, admin cache) use the in-memory Redis stand-in in the tests. It supports key scanning, TTL and the basic commands. If your code needs another command, add it there.

---

## 18.6 Things That Can Go Wrong (not yet seen)

These are known risks from reading the code, with no incident behind them. Treat them as a checklist.

**Q: What happens if Redis goes down?**
Sessions, rate-limit counters, login-lock counters and the write buffer all depend on it. Expect 503 `CACHE_DOWN` on the admin lock actions, and login or rate-limit behaviour that differs by replica. Buffered rows already in Redis are lost if Redis loses its data, so run it with persistence.

**Q: What if two nodes flush the same buffer?**
A Redis lock (30 seconds, renewed during a flush) allows one flusher. If a single statement runs longer than the lock and the renewal fails, the flusher stops. Rows that were in progress are retried first on the next flush. Keep write statements short.

**Q: What if I change `ENC_SALT` after users exist?**
Every stored password hash includes it. Existing users will no longer be able to log in. Set it once.

**Q: What if `NODE_ENV` is `test`, or mistyped?**
Only the exact value `development` turns on developer tools. Any other value is treated as production, with stricter checks.

**Q: What if a SQL knowledge base points at a table without a tenant column?**
The search adds the tenant filter unless the rule marks the table `shared`. A shared table returns the same rows to every tenant. Check the rule before you point a base at a table with private data.

**Q: What if a username contains `*`, `?` or `[`?**
The login-lock actions escape these before they use them in a Redis `MATCH` pattern, and the unlock keeps only exact name matches. Other code that scans Redis keys with user input must do the same.

---

## 18.7 How to Debug: A Short Routine

1. Set `SERVER_CONSOLE_LOG_LEVEL=debug` on the one node you are looking at, and restart it.
2. Find the first error in the log, not the last. Later errors in a transaction repeat the first.
3. Check Redis and the database with a direct client, since many symptoms (locks, rate limits, buffered writes) come from one of them.
4. Look for the matching test in `tests/unit/` (for example `db-write-buffer.test.js`, `db-transaction.test.js`, `knowledge-sources.test.js`, `admin-loginlocks.test.js`). Each fix above has one, and it shows the exact behaviour expected.
5. Read the change itself with `git show <commit>`. The comments in the code state the reason for each rule.
