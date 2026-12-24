// Fixture-only instrumentation, loaded only in the isolated compiled Next child.
const fs = require('node:fs');
if (process.env.B11B_POOL_PROBE !== 'one-shot-e204' ||
    process.env.LENTARO_PUBLICATION_MODE !== 'blocked' ||
    process.env.B11B_PROBE_FILE !== '/measure/pool.ndjson') throw Error('B11B_POOL_PROBE_DENIED');
let samples = 0;
setInterval(() => {
  const pool = globalThis.__planlyPool;
  if (!pool) return;
  const value = { t: Date.now(), pid: process.pid, total: pool.totalCount, idle: pool.idleCount, waiting: pool.waitingCount };
  if (![value.total, value.idle, value.waiting].every(Number.isSafeInteger) || samples++ >= 2100) process.exit(71);
  fs.appendFileSync('/measure/pool.ndjson', JSON.stringify(value) + '\n', { mode: 0o600 });
}, 1000).unref();
