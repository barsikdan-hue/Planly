# Destructive integration test admission

`pnpm test` exercises real database/queue state. Never run it using application,
accept, stage, production or forwarded deployment credentials. The launcher
and every Node integration suite independently refuse unmarked targets before
setup, test registration or destructive cleanup. Compiled HTTP/browser
fixtures check before starting or using their real child backend.

The ordinary CI workflow provisions a fresh PostgreSQL service, creates
`planly_test_runner` (non-superuser, database owner, no role memberships;
CREATEDB is required only by the disposable child-database migration rehearsal)
and a dedicated Redis service using logical DB **15**, not DB 0. Before tests
or migrations it independently sets a random 64-hex fixture identity as the
`planly_test` database comment and the Redis key `planly:qa:disposable-fixture`.
The same expected identity is provided in `PLANLY_TEST_FIXTURE_ID`.

An ordinary local run requires an independently provisioned, empty disposable
PostgreSQL and Redis pair, not a database whose existing rows are unknown:

- `NODE_ENV=test`, `PLANLY_TEST_ALLOW_DESTRUCTIVE=disposable-fixture-v1`
- `DATABASE_URL`: literal loopback address `127.0.0.1`, explicit port,
  PostgreSQL role `planly_test_runner`, database `planly_test`, password,
  no query-string overrides.
- `REDIS_URL`: literal loopback address and explicit port, path `/15`,
  no options.
- Fresh random fixture identity installed independently on the intended
  disposable pair and supplied to the test process. **Never add or repair
  a marker on an existing service to make the check pass.**

The guard only reads catalog metadata and Redis selected-DB/marker; it never
creates the identity, changes passwords, migrates, deletes or flushes a service.
It emits a stage-only `DISPOSABLE_FIXTURE_REQUIRED:...` error, not connection
strings or credentials. A flag, URL suffix, loopback tunnel or role name alone
is insufficient. Wrong or unreachable targets are not retried destructively.

The existing self-host CI is separate: uniquely named fresh Compose project,
production-mode application with its original `planly` database/role and
Redis DB 0 in a dedicated Redis instance. Its independently provisioned marker
is in the same instance's DB 15 so the intentional DB 0 loss/recovery test
does not destroy the marker. It receives an explicit self-host test profile,
and checks the actual container before any test operations and again after
recreation. This profile is not available to the ordinary Node integration launcher.

Safe focused local check (synthetic identities, no database or Redis writes):
```
node --experimental-strip-types --test tests/disposable-fixture.test.mjs
```

Pure unit/UI tests that do not access either real service remain individually
runnable without admission. Provider LIVE scripts retain separate, pre-existing owner-controlled gates
and must not be used as substitute integration tests. The legacy one-shot MAX
Planly E2E additionally requires the explicit `max-live` fixture profile,
both original owner live flags, independently marked `planly_live` owned by
`planly_live_runner` (non-superuser, no CREATEDB) and dedicated Redis DB 15.
Its own one-shot workflow provisions these identities for that E2E case only,
checks them before migration and the entrypoint checks again before provider
IO or queue reset. This does not authorize or trigger any LIVE publication.
