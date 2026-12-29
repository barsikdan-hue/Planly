#!/usr/bin/env bash
set -euo pipefail
probe=$(cd -- "$(dirname -- "$0")/../scripts" && pwd)/publication-queue-probe.sh
scratch=$(mktemp -d)
trap 'rm -f -- "$scratch/psql"; rmdir -- "$scratch"' EXIT
cat > "$scratch/psql" <<'STUB'
#!/usr/bin/env bash
set -euo pipefail
[[ $PGCONNECT_TIMEOUT == 5 && $PGOPTIONS == *default_transaction_read_only=on* ]]
[[ $1 == -XAtq && $2 == -v && $3 == ON_ERROR_STOP=1 && $4 == -f && -f $5 ]]
[[ $DRILL_MODE != error ]] || { echo 'synthetic PG error: do not relay' >&2; exit 9; }
printf '%s\n' "$DRILL_MODE"
STUB
chmod +x "$scratch/psql"
export PATH="$scratch:$PATH"
check() {
    local expected_rc=$1 expected=$2 actual rc=0
    actual=$(DRILL_MODE=$3 bash "$probe" 2>&1) || rc=$?
    [[ $rc == "$expected_rc" && $actual == "$expected" ]] || {
        printf 'Mismatch: status=%s output=%s\n' "$rc" "$actual" >&2
        exit 1
    }
}
check 0 'PUBLICATION_QUEUE_OK overdue=0 oldest_overdue_s=0 stuck=0 oldest_stuck_s=0 historical_unknown=1' 'OK|0|0|0|0|1'
check 1 'PUBLICATION_QUEUE_ATTENTION overdue=1 oldest_overdue_s=900 stuck=1 oldest_stuck_s=920 historical_unknown=1' 'ATTENTION|1|900|1|920|1'
check 2 'PUBLICATION_QUEUE_UNVERIFIED' error
check 2 'PUBLICATION_QUEUE_UNVERIFIED' 'OK|one|0|0|0|0'
echo 'PASS: four probe-wrapper outcomes'
