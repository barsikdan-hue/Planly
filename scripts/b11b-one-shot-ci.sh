#!/usr/bin/env bash
# Only GitHub's dedicated one-shot public runner; no application/VPS endpoint.
set -euo pipefail
umask 077
base=ea96eef0a9a2e3ba36b86b62cfb7e7eb67590925
branch=refs/heads/dot/b11b-one-shot-e204-ea96eef0
[[ ${GITHUB_ACTIONS:-} = true && ${GITHUB_REPOSITORY:-} = barsikdan-hue/Planly && ${GITHUB_REF:-} = "$branch" && ${GITHUB_EVENT_NAME:-} = push && ${GITHUB_RUN_ATTEMPT:-} = 1 && ${GITHUB_RUN_ID:-} =~ ^[0-9]+$ ]]
[[ $(git rev-parse HEAD) = "${GITHUB_SHA:-}" && $(git rev-parse HEAD^) = "$base" ]]
[[ $(git diff --name-status "$base" HEAD) = $'A\t.github/workflows/b11b-e204-once.yml\nA\tscripts/b11b-one-shot-ci.sh\nA\ttests/helpers/b11b-load-measurement.mjs\nA\ttests/helpers/b11b-pool-probe.cjs' ]]
python3 - "$GITHUB_EVENT_PATH" <<'PY'
import json,sys
p=json.load(open(sys.argv[1])); assert p['created'] is True and p['deleted'] is False
PY
[[ -n ${RUNNER_TEMP:-} && -d "$RUNNER_TEMP" && -n ${GITHUB_WORKSPACE:-} && -d "$GITHUB_WORKSPACE" ]]
# Entirely new directory, never reuse or repair another fixture.
out="$RUNNER_TEMP/b11b-e204"; mkdir -m 700 "$out"; mkdir -m 700 "$out/tools" "$out/measure"
run="e204-${GITHUB_RUN_ID}-1"; label="org.lentaro.b11b.run=$run"
stage=admission; cleanup_ok=true
finish() {
  local rc=$? role id own info v
  trap - EXIT INT TERM
  set +e
  for role in runtime redis pg deps; do
    [[ -s "$out/$role.cid" ]] || continue
    id=$(cat "$out/$role.cid")
    if [[ ! $id =~ ^[0-9a-f]{64}$ ]]; then cleanup_ok=false; continue; fi
    own=$(docker container inspect --format '{{index .Config.Labels "org.lentaro.b11b.run"}}' "$id" 2>/dev/null)
    if [[ $own != "$run" ]]; then cleanup_ok=false; continue; fi
    # Only an exact, labelled container and its own anonymous volumes.
    if ! info=$(docker container inspect --format '{{range .Mounts}}{{if eq .Type "volume"}}{{println .Name}}{{end}}{{end}}' "$id" 2>/dev/null); then
      cleanup_ok=false; info=''
    fi
    if ! docker rm -fv "$id" >/dev/null 2>&1; then cleanup_ok=false; continue; fi
    if ! v=$(docker ps -aq --no-trunc --filter "id=$id") || [[ -n "$v" ]]; then cleanup_ok=false; fi
    for v in $info; do
      if ! own=$(docker volume ls -q) || grep -Fxq -- "$v" <<<"$own"; then cleanup_ok=false; fi
    done
  done
  # Confirm no other resource with our exact run label remains even if a create failed before cidfile capture.
  if ! info=$(docker ps -aq --no-trunc --filter "label=$label") || [[ -n "$info" ]]; then cleanup_ok=false; fi
  python3 - "$out" "$stage" "$rc" "$cleanup_ok" "$base" "${GITHUB_SHA:-}" <<'PY'
import hashlib,json,math,pathlib,re,sys
p=pathlib.Path(sys.argv[1]); stage,rc,clean,base,head=sys.argv[2:]; m=p/'measure'/'measurement.json'; ident=p/'identity.json'
def keys(o,required,optional=()):
    assert type(o) is dict and set(required)<=set(o)<=set(required)|set(optional)
def number(v):
    assert type(v) in (int,float) and math.isfinite(v) and v>=0
def boolean(v): assert type(v) is bool
def token(v,pattern): assert type(v) is str and re.fullmatch(pattern,v)
phaseNum='sessions seconds repeat expected requests errors p50Ms p95Ms p99Ms peakInFlight lateStarts maxStartLagMs responseBytes cpuPercent oom oomKilled sumOfSampledCgroupPeaksBytes poolSamples poolMaxTotal poolMaxWaiting poolTailWaiting'.split()
pgNum='calls rows ms hits reads selects inserts updates deallocated callsPerResponse maxConnections maxActive maxLockWait'.split()
refreshBool='terminal olderHistory cancelEligibility mediaDeletion profileAndAccount forgedOwnerDenied expiredSessionDenied pass'.split()
try:
    token(stage,r'admission|fetch_images|fetch_dependencies|fixture_create|isolated_build_and_measure|queue_and_scope_verify|complete')
    token(base,r'[0-9a-f]{40}');token(head,r'[0-9a-f]{40}')
    identity=json.loads(ident.read_text()) if ident.is_file() else None
    if identity is not None:
        keys(identity,'cpuset capacityCores nodeImageId postgresImageId redisImageId'.split())
        token(identity['cpuset'],r'\d+,\d+');assert identity['capacityCores']==2
        for k in ('nodeImageId','postgresImageId','redisImageId'):token(identity[k],r'sha256:[0-9a-f]{64}')
    measurement=json.loads(m.read_text()) if m.is_file() else None
    if measurement is not None:
        keys(measurement,'status base limits scope shapes refresh guards'.split(),('failureStage','failureCode','cleanup'))
        assert measurement['status'] in ('PASS','HOLD') and measurement['base']==base
        assert measurement['limits']==dict(p95Ms=500,p99Ms=1000,cpuPercent=60,refreshMs=6000)
        assert measurement['scope']=='Compiled loopback HTTP emulates visible 5s polling, not browser scheduling or shared VPS; synthetic PG/Redis only, no provider or worker; one current candidate, no native before/after comparison.'
        if 'failureStage' in measurement:token(measurement['failureStage'],r'preflight|db_import|compiled_start|seed|warmup|measurement|refresh|thresholds|complete')
        if 'failureCode' in measurement:token(measurement['failureCode'],r'[A-Z0-9_]{1,64}')
        if 'cleanup' in measurement:assert measurement['cleanup']=='UNVERIFIED'
        guards=measurement['guards'];keys(guards,(),('loopbackOnly','publicationBlocked','cpuset','capacityCores','disposablePgRedis','pgVersion'))
        for k in ('loopbackOnly','publicationBlocked','disposablePgRedis'):
            if k in guards:boolean(guards[k])
        if 'capacityCores' in guards:assert guards['capacityCores']==2
        if 'cpuset' in guards:token(guards['cpuset'],r'\d+,\d+')
        if 'pgVersion' in guards:token(str(guards['pgVersion']),r'17\d{4}')
        assert type(measurement['shapes']) is list and len(measurement['shapes'])<=2
        for sh in measurement['shapes']:
            keys(sh,'posts library media owners publicationRows phases'.split(),('publicationsUnchanged',))
            for k in ('posts','library','media','owners','publicationRows'):number(sh[k])
            if 'publicationsUnchanged' in sh:boolean(sh['publicationsUnchanged'])
            assert type(sh['phases']) is list and len(sh['phases'])<=4
            for row in sh['phases']:
                keys(row,phaseNum+['peakCgroupBytes','pg','pass']);boolean(row['pass'])
                for k in phaseNum:number(row[k])
                assert type(row['peakCgroupBytes']) is list and len(row['peakCgroupBytes'])==3
                for v in row['peakCgroupBytes']:number(v)
                keys(row['pg'],pgNum)
                for k in pgNum:number(row['pg'][k])
        assert type(measurement['refresh']) is list and len(measurement['refresh'])<=2
        for ref in measurement['refresh']:
            keys(ref,['shape','refreshMs','concurrentSessions']+refreshBool)
            for k in ('shape','refreshMs','concurrentSessions'):number(ref[k])
            for k in refreshBool:boolean(ref[k])
    status=('PASS_MEASURED_CANDIDATE' if rc=='0' and clean=='true' and identity and measurement and measurement.get('status')=='PASS' else 'HOLD')
    if status=='PASS_MEASURED_CANDIDATE':
        assert stage=='complete' and measurement['guards']['disposablePgRedis'] is True and measurement['guards']['loopbackOnly'] is True and measurement['guards']['publicationBlocked'] is True
        assert [x['posts'] for x in measurement['shapes']]==[30,100]
        for sh in measurement['shapes']:
            assert sh['library']==sh['media']==sh['posts'] and sh['owners']==10 and sh['publicationsUnchanged'] is True
            assert [(r['sessions'],r['seconds'],r['repeat']) for r in sh['phases']]==[(1,60,0),(5,60,0),(10,120,0),(10,120,1)]
            for r in sh['phases']:
                assert r['pass'] and r['requests']==r['expected']==r['sessions']*r['seconds']//5 and r['errors']==0 and r['p95Ms']<=500 and r['p99Ms']<=1000 and r['cpuPercent']<=60 and r['oom']==r['oomKilled']==r['poolTailWaiting']==r['lateStarts']==r['pg']['deallocated']==0 and r['poolSamples']>0
        assert [r['shape'] for r in measurement['refresh']]==[30,100]
        assert all(r['refreshMs']<=6000 and r['concurrentSessions']==10 and all(r[k] for k in refreshBool) for r in measurement['refresh'])
    result={'status':status,'stage':stage,'exit':int(rc),'cleanup':'OWNED_EXACT_ABSENT' if clean=='true' else 'UNVERIFIED','base':base,'head':head,'identity':identity,'measurement':measurement}
    encoded=json.dumps(result,sort_keys=True,separators=(',',':'),allow_nan=False)
    assert len(encoded.encode())<=24000
except Exception:
    # Never print an unrecognized/malformed measurement or exception contents.
    result={'status':'HOLD','stage':'receipt_schema','exit':1,'cleanup':'OWNED_EXACT_ABSENT' if clean=='true' else 'UNVERIFIED','base':base,'head':head,'identity':None,'measurement':None}
    encoded=json.dumps(result,sort_keys=True,separators=(',',':'),allow_nan=False)
(p/'result.json').write_text(encoded+'\n')
print('B11B_RECEIPT_V1_SHA256 '+hashlib.sha256(encoded.encode()).hexdigest())
print('B11B_RECEIPT_V1 '+encoded)
if result['status']!='PASS_MEASURED_CANDIDATE':raise SystemExit(1)
PY
  local report_rc=$?
  if [[ $rc != 0 || $report_rc != 0 || $cleanup_ok != true ]]; then exit 1; fi
  exit 0
}
trap finish EXIT
trap 'exit 124' INT TERM
[[ $(docker info --format '{{.CgroupVersion}}') = 2 && $(uname -m) = x86_64 ]]
cpus=$(python3 - <<'PY'
import os
c=sorted(os.sched_getaffinity(0)); assert len(c)>=2
print(','.join(map(str,c[:2])))
PY
)
[[ $cpus =~ ^[0-9]+,[0-9]+$ ]]
# Pull official pinned Node specified by the exact project's Dockerfile; PG/Redis same official tags as ordinary CI.
# Runtime uses the resolved immutable local image IDs, not tags, with --pull never.
node_ref='node:22.24.0-bookworm-slim@sha256:c88745c2d38bc82ba20d2bdfdb18423b1d2b8968dbcfc6dbae140044ed14b31e'
grep -Fxq "FROM $node_ref AS dependencies" Dockerfile
stage=fetch_images
for ref in "$node_ref" postgres:17-alpine redis:7-alpine; do docker pull "$ref"; done
node_id=$(docker image inspect --format '{{.Id}}' "$node_ref")
pg_id=$(docker image inspect --format '{{.Id}}' postgres:17-alpine)
redis_id=$(docker image inspect --format '{{.Id}}' redis:7-alpine)
for id in "$node_id" "$pg_id" "$redis_id"; do [[ $id =~ ^sha256:[0-9a-f]{64}$ ]]; done
python3 - "$out/identity.json" "$cpus" "$node_id" "$pg_id" "$redis_id" <<'PY'
import json,pathlib,sys
file,cpus,node,pg,redis=sys.argv[1:]; pathlib.Path(file).write_text(json.dumps(dict(cpuset=cpus,capacityCores=2,nodeImageId=node,postgresImageId=pg,redisImageId=redis))+'\n')
PY
common=(--pull never --label "$label" --cpuset-cpus "$cpus" --init)
uidgid="$(id -u):$(id -g)"
node_mounts=(--user "$uidgid" --workdir /project --mount "type=bind,source=$GITHUB_WORKSPACE,target=/project" --env HOME=/tmp/b11b-home --env NEXT_TELEMETRY_DISABLED=1)
stage=fetch_dependencies
# The ONLY outbound-network container. No credentials, DB, Redis, provider or socket mounts.
# The frozen project dependency graph is then reused by the same exact Node image, offline.
docker run "${common[@]}" --name "$run-deps" --cidfile "$out/deps.cid" --memory 3g --pids-limit 1024 \
  "${node_mounts[@]}" --mount "type=bind,source=$out/tools,target=/tools" "$node_id" sh -euc '
  mkdir -p "$HOME"; npm install --prefix /tools --no-package-lock --no-audit --no-fund pnpm@11.25.0
  export PATH=/tools/node_modules/.bin:$PATH
  test "$(pnpm --version)" = 11.25.0
  pnpm install --frozen-lockfile
'
stage=fixture_create
# Shared private network namespace has loopback ONLY. No published ports or external route.
docker run -d "${common[@]}" --name "$run-pg" --cidfile "$out/pg.cid" --network none --memory 1g --pids-limit 256 \
  -e POSTGRES_PASSWORD=fixture-admin-only -e POSTGRES_DB=planly_test "$pg_id" \
  postgres -c shared_preload_libraries=pg_stat_statements -c pg_stat_statements.track=top -c max_connections=50 -c shared_buffers=128MB
pg=$(cat "$out/pg.cid")
for i in {1..60}; do if docker exec "$pg" pg_isready -h 127.0.0.1 -U postgres -d planly_test >/dev/null 2>&1; then break; fi; sleep 1; done
docker exec "$pg" pg_isready -h 127.0.0.1 -U postgres -d planly_test >/dev/null
# A distinct metrics reader never shares the measured app role. B10 app role gets no membership.
marker=$(openssl rand -hex 32); [[ $marker =~ ^[0-9a-f]{64}$ ]]
docker exec "$pg" psql -U postgres -d postgres -v ON_ERROR_STOP=1 -c "CREATE ROLE planly_test_runner LOGIN NOSUPERUSER NOCREATEROLE CREATEDB NOREPLICATION NOBYPASSRLS PASSWORD 'ci-fixture-only'"
docker exec "$pg" psql -U postgres -d postgres -v ON_ERROR_STOP=1 -c "ALTER DATABASE planly_test OWNER TO planly_test_runner"
docker exec "$pg" psql -U postgres -d postgres -v ON_ERROR_STOP=1 -c "CREATE ROLE planly_b11b_observer LOGIN NOSUPERUSER NOCREATEROLE NOCREATEDB NOREPLICATION NOBYPASSRLS PASSWORD 'fixture-observe-only'"
docker exec "$pg" psql -U postgres -d postgres -v ON_ERROR_STOP=1 -c "GRANT pg_read_all_stats TO planly_b11b_observer"
docker exec "$pg" psql -U postgres -d planly_test -v ON_ERROR_STOP=1 -c "CREATE EXTENSION pg_stat_statements"
[[ -z $(docker exec "$pg" psql -U postgres -d postgres -At -v ON_ERROR_STOP=1 -c "SELECT pg_catalog.shobj_description(oid,'pg_database') FROM pg_catalog.pg_database WHERE datname='planly_test'") ]]
docker exec "$pg" psql -U postgres -d postgres -v ON_ERROR_STOP=1 -c "COMMENT ON DATABASE planly_test IS '$marker'"
docker run -d "${common[@]}" --name "$run-redis" --cidfile "$out/redis.cid" --network "container:$pg" --memory 256m --pids-limit 128 \
  "$redis_id" redis-server --bind 127.0.0.1 --save '' --appendonly no
redis=$(cat "$out/redis.cid")
for i in {1..30}; do if [[ $(docker exec "$redis" redis-cli -n 15 PING 2>/dev/null || true) = PONG ]]; then break; fi; sleep 1; done
[[ $(docker exec "$redis" redis-cli -n 15 PING) = PONG ]]
[[ $(docker exec "$redis" redis-cli -n 15 DBSIZE) = 0 ]]
[[ $(docker exec "$redis" redis-cli -n 15 SET planly:qa:disposable-fixture "$marker" NX) = OK ]]
# Bind exact container cgroup v2 machine counters read-only, not Docker API/socket.
cgroup_path() {
  local id=$1 pid p real
  pid=$(docker inspect --format '{{.State.Pid}}' "$id"); [[ $pid =~ ^[1-9][0-9]*$ ]]
  p=$(awk -F: '$1=="0" && $2=="" {print $3}' "/proc/$pid/cgroup"); [[ $p = /* && $p != / && $p = *"$id"* ]]
  real=$(realpath -e "/sys/fs/cgroup$p"); [[ $real = /sys/fs/cgroup/* && -f $real/cpu.stat && -f $real/memory.current && -f $real/cpuset.cpus.effective ]]
  printf '%s\n' "$real"
}
pg_cg=$(cgroup_path "$pg"); redis_cg=$(cgroup_path "$redis")
cat > "$out/fixture.env" <<ENV
NODE_ENV=test
PLANLY_TEST_ALLOW_DESTRUCTIVE=disposable-fixture-v1
PLANLY_TEST_FIXTURE_ID=$marker
DATABASE_URL=postgresql://planly_test_runner:ci-fixture-only@127.0.0.1:5432/planly_test
REDIS_URL=redis://127.0.0.1:6379/15
OWNER_EMAIL=b11b-admin@example.test
OWNER_PASSWORD_HASH=scrypt\$1\$fixture-not-used-for-login
SESSION_SECRET=b11b-synthetic-session-00000000000000
LENTARO_ACCOUNT_ENROLLMENT_ENABLED=true
LENTARO_BILLING_ENFORCEMENT_ENABLED=true
LENTARO_PUBLICATION_MODE=blocked
S3_ENDPOINT=http://127.0.0.1:1
S3_REGION=test-region
S3_BUCKET=b11b-fixtures-only
S3_ACCESS_KEY_ID=fixture
S3_SECRET_ACCESS_KEY=fixture-only
B11B_MODE=one-shot-e204
B11B_EXPECTED_CPUSET=$cpus
B11B_OBSERVER_URL=postgresql://planly_b11b_observer:fixture-observe-only@127.0.0.1:5432/planly_test
B11B_BASE_SHA=$base
ENV
stage=isolated_build_and_measure
# Build and migrate in the closed network, then real compiled HTTP only. No worker/transport.
# The synthetic app, driver, PG and Redis all share these same exact two logical CPUs.
docker run "${common[@]}" --name "$run-runtime" --cidfile "$out/runtime.cid" --network "container:$pg" --memory 3g --pids-limit 1024 \
  --cgroupns=private --cap-drop ALL --security-opt no-new-privileges \
  "${node_mounts[@]}" --env-file "$out/fixture.env" \
  --mount "type=bind,source=$out/tools,target=/tools,readonly" --mount "type=bind,source=$out/measure,target=/measure" \
  --mount "type=bind,source=$pg_cg,target=/metrics/pg,readonly" --mount "type=bind,source=$redis_cg,target=/metrics/redis,readonly" \
  "$node_id" sh -euc '
    mkdir -p "$HOME"; export PATH=/tools/node_modules/.bin:$PATH
    test "$(node --version)" = v22.24.0
    node --experimental-strip-types tests/helpers/require-disposable-fixture.ts
    pnpm db:migrate
    pnpm build
    node --experimental-strip-types tests/helpers/b11b-load-measurement.mjs
  '
stage=queue_and_scope_verify
[[ $(docker exec "$redis" redis-cli -n 15 DBSIZE) = 1 ]]
[[ $(docker exec "$redis" redis-cli -n 15 GET planly:qa:disposable-fixture) = "$marker" ]]
[[ $(docker exec "$redis" redis-cli -n 0 DBSIZE) = 0 ]]
[[ $(docker inspect --format '{{.HostConfig.NetworkMode}}' "$pg") = none ]]
[[ $(docker inspect --format '{{.HostConfig.NetworkMode}}' "$redis") = "container:$pg" ]]
[[ $(docker inspect --format '{{.HostConfig.NetworkMode}}' "$(cat "$out/runtime.cid")") = "container:$pg" ]]
stage=complete
