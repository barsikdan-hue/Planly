#!/usr/bin/env bash
# Use standard PG* connection settings supplied by the operator. Never pass a database URL here.
set -euo pipefail

probe_dir=$(cd -- "$(dirname -- "$0")" && pwd)
if ! result=$(PGCONNECT_TIMEOUT=5 PGOPTIONS='-c statement_timeout=5000 -c default_transaction_read_only=on' \
    psql -XAtq -v ON_ERROR_STOP=1 -f "$probe_dir/publication-queue-probe.sql" 2>/dev/null); then
    echo 'PUBLICATION_QUEUE_UNVERIFIED'
    exit 2
fi
if [[ ! $result =~ ^(OK|ATTENTION)\|([0-9]+)\|([0-9]+)\|([0-9]+)\|([0-9]+)\|([0-9]+)$ ]]; then
    echo 'PUBLICATION_QUEUE_UNVERIFIED'
    exit 2
fi
printf 'PUBLICATION_QUEUE_%s overdue=%s oldest_overdue_s=%s stuck=%s oldest_stuck_s=%s historical_unknown=%s\n' \
    "${BASH_REMATCH[@]:1}"
if [[ ${BASH_REMATCH[1]} == ATTENTION ]]; then exit 1; fi
