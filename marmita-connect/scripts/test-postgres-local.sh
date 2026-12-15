#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
# Cluster descartável. Nunca lê DATABASE_URL ou uma conexão externa.
qr_pg_dir=$(mktemp -d "${TMPDIR:-/tmp}/marmita-postgres-XXXXXXXX")
qr_pg_password=$(openssl rand -hex 32)
printf '%s\n' "$qr_pg_password" > "$qr_pg_dir/password"
chmod 600 "$qr_pg_dir/password"
initdb -D "$qr_pg_dir/data" -U postgres -A scram-sha-256 --pwfile="$qr_pg_dir/password" --no-locale > "$qr_pg_dir/init.log"
pg_ctl -D "$qr_pg_dir/data" -o "-k '' -p 55439 -h 127.0.0.1" -l "$qr_pg_dir/server.log" -w start
trap 'pg_ctl -D "$qr_pg_dir/data" -m fast -w stop; rm -rf -- "$qr_pg_dir"' EXIT
FINANCIAL_LOCAL_DB_TESTS=1 MARMITA_TEST_PG_DIR="$qr_pg_dir/data" MARMITA_TEST_PG_PASSWORD="$qr_pg_password" npm test -- "$@"
