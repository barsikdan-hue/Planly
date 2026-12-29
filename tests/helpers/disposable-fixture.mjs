// Test-only admission. No provision/repair, migrations, deletes or queue writes.
import { Client } from 'pg';
import Redis from 'ioredis';

/**
 * @typedef {'local' | 'self-host' | 'max-live'} Profile
 * @typedef {{profile:Profile,databaseUrl:string,redisUrl:string,marker:string,database:string,role:string,redisDb:number}} Target
 * @typedef {{database:string,role:string,sessionRole:string,marker:string|null,owner:boolean,superuser:boolean,createDb:boolean,createRole:boolean,replication:boolean,bypassRls:boolean,noMembership:boolean}} DatabaseIdentity
 * @typedef {{db:number,marker:string|null}} RedisIdentity
 * @typedef {{database:(target:Target)=>Promise<DatabaseIdentity[]>,redis:(target:Target)=>Promise<RedisIdentity>}} FixtureProbes
 */

const markerKey = 'planly:qa:disposable-fixture';
/** @param {string} stage @returns {never} */
const reject = (stage) => { throw new Error('DISPOSABLE_FIXTURE_REQUIRED:' + stage); };

/** @param {string|undefined} value @param {string} protocol @param {string} host @param {string} path @param {string} stage @returns {URL} */
function parsedUrl(value, protocol, host, path, stage) {
  // Do not accept URL options that could redirect the driver's effective target.
  if (!value) return reject(stage);
  let url;
  try { url = new URL(value); } catch { return reject(stage); }
  if (url.protocol !== protocol || url.hostname !== host || url.pathname !== path ||
      !url.port || url.search || url.hash) return reject(stage);
  return url;
}

/** @param {NodeJS.ProcessEnv} env @param {Profile} profile @returns {Target} */
function readTarget(env, profile) {
  if (profile !== 'local' && profile !== 'self-host' && profile !== 'max-live') return reject('PROFILE');
  if (env.PLANLY_TEST_ALLOW_DESTRUCTIVE !== 'disposable-fixture-v1' ||
      !env.PLANLY_TEST_FIXTURE_ID || !/^[a-f0-9]{64}$/.test(env.PLANLY_TEST_FIXTURE_ID)) return reject('OPT_IN');
  const self = profile === 'self-host', maxLive = profile === 'max-live';
  if (self) {
    // Real self-host image uses a separate fresh Compose instance with its
    // normal role and Redis DB 0. Only its explicit smoke workflow may use it.
    if (env.PLANLY_SELF_HOST_TEST !== 'isolated-ci' ||
        env.PLANLY_MULTIUSER_BASE_URL !== 'http://localhost:3000' ||
        !['test', 'production'].includes(env.NODE_ENV ?? '')) return reject('PROFILE');
  } else if (env.NODE_ENV !== 'test') return reject('PROFILE');
  if (maxLive && (env.PLANLY_TEST_FIXTURE_PROFILE !== 'max-live' ||
      env.PLANLY_MAX_LIVE_TEST !== 'confirmed-owner-channel' ||
      env.PLANLY_MAX_LIVE_E2E !== 'confirmed-owner-planly-chain')) return reject('PROFILE');
  const database = self ? 'planly' : maxLive ? 'planly_live' : 'planly_test';
  const role = self ? 'planly' : maxLive ? 'planly_live_runner' : 'planly_test_runner';
  const db = parsedUrl(env.DATABASE_URL, 'postgresql:', self ? 'postgres' : '127.0.0.1', '/' + database, 'DATABASE_URL');
  if (db.username !== role || !db.password || (self && db.port !== '5432')) return reject('DATABASE_URL');
  const redisDb = self ? 0 : 15;
  const redis = parsedUrl(env.REDIS_URL, 'redis:', self ? 'redis' : '127.0.0.1', self ? '' : '/15', 'REDIS_URL');
  if (self && (redis.port !== '6379' || redis.username || redis.password)) return reject('REDIS_URL');
  return { profile, databaseUrl: env.DATABASE_URL, redisUrl: env.REDIS_URL, marker: env.PLANLY_TEST_FIXTURE_ID, database, role, redisDb };
}

// Probe only catalog metadata. The marker is independently provisioned as a
// database comment, outside application tables/migrations and test cleanup.
const identitySql = `SELECT pg_catalog.current_database() AS database, current_user::text AS role,
  session_user::text AS "sessionRole", pg_catalog.shobj_description(d.oid, 'pg_database') AS marker,
  d.datdba = r.oid AS owner, r.rolsuper AS superuser, r.rolcreatedb AS "createDb",
  r.rolcreaterole AS "createRole", r.rolreplication AS replication, r.rolbypassrls AS "bypassRls",
  NOT EXISTS (SELECT 1 FROM pg_catalog.pg_auth_members WHERE member = r.oid) AS "noMembership"
  FROM pg_catalog.pg_database d JOIN pg_catalog.pg_roles r ON r.rolname = current_user
  WHERE d.datname = pg_catalog.current_database()`;

/** @type {FixtureProbes} */
const realProbes = {
  async database(target) {
    const client = new Client({ connectionString: target.databaseUrl, connectionTimeoutMillis: 2500,
      query_timeout: 2500, statement_timeout: 2500 });
    client.on('error', () => undefined);
    try { await client.connect(); return (await client.query(identitySql)).rows; }
    finally { await client.end().catch(() => undefined); }
  },
  async redis(target) {
    const client = new Redis(target.redisUrl, { lazyConnect: true, retryStrategy: () => null,
      connectTimeout: 2500, commandTimeout: 2500, enableOfflineQueue: false, enableReadyCheck: false, maxRetriesPerRequest: 0 });
    client.on('error', () => undefined);
    try {
      await client.connect();
      const info = await client.client('INFO');
      const match = typeof info === 'string' ? [...info.matchAll(/(?:^|\s)db=(\d+)(?:\s|$)/g)] : [];
      const db = match.length === 1 ? Number(match[0][1]) : -1;
      if (db !== target.redisDb) return { db, marker: null };
      // The Compose loss-recovery test intentionally flushes DB 0; its
      // independent marker lives in DB 15 of that dedicated instance.
      if (target.profile === 'self-host') await client.select(15);
      return { db, marker: await client.get(markerKey) };
    } finally { client.disconnect(); }
  },
};

/** @param {Profile} profile @param {NodeJS.ProcessEnv} env @param {FixtureProbes} probes */
export async function requireDisposableFixture(profile = 'local', env = process.env, probes = realProbes) {
  const target = readTarget(env, profile);
  let rows;
  try { rows = await probes.database(target); } catch { return reject('DATABASE_PROBE'); }
  const row = rows[0];
  if (rows.length !== 1 || !row || row.database !== target.database || row.role !== target.role ||
      row.sessionRole !== target.role || row.marker !== target.marker || row.owner !== true) return reject('DATABASE_IDENTITY');
  if (profile !== 'self-host' && (row.superuser !== false || row.createDb !== (profile === 'local') || row.createRole !== false ||
      row.replication !== false || row.bypassRls !== false || row.noMembership !== true)) return reject('DATABASE_ROLE');
  if (profile === 'self-host' && row.superuser !== true) return reject('DATABASE_ROLE');
  let redis;
  try { redis = await probes.redis(target); } catch { return reject('REDIS_PROBE'); }
  if (redis.db !== target.redisDb || redis.marker !== target.marker) return reject('REDIS_IDENTITY');
}

export async function requireHttpFixture() {
  const profile = process.env.PLANLY_TEST_FIXTURE_PROFILE;
  if (profile !== undefined && profile !== 'local' && profile !== 'self-host') return reject('PROFILE');
  await requireDisposableFixture(profile === 'self-host' ? 'self-host' : 'local');
}
