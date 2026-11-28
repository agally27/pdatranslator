#!/usr/bin/env bash
# Runs the Supabase migrations and the database security tests against a real
# PostgreSQL server (16+, with the pgvector extension available).
#
#   DATABASE_URL=postgres://postgres:postgres@localhost:5432/postgres scripts/test-db.sh
#
# DATABASE_URL must point at a superuser connection. Two throwaway databases
# are created and dropped: one imitating Supabase's "Grant API access to new
# tables automatically" setting switched on, one with it off.
set -euo pipefail

: "${DATABASE_URL:?Set DATABASE_URL to a superuser connection string}"
cd "$(dirname "$0")/.."

PSQL=(psql -X -q -v ON_ERROR_STOP=1)

# Roles are cluster-wide: create them once if missing (the shim creates them on a fresh cluster).
roles_exist=$("${PSQL[@]}" "$DATABASE_URL" -At -c "select count(*) from pg_roles where rolname in ('anon','authenticated','service_role')")

status=0
for mode in on off; do
  db="pda_companion_test_${mode}"
  echo "── Database security tests (automatic API grants: ${mode}) ──"
  "${PSQL[@]}" "$DATABASE_URL" -c "drop database if exists ${db}" -c "create database ${db}"
  url="${DATABASE_URL%/*}/${db}"
  [[ "$DATABASE_URL" == *\?* ]] && url="${DATABASE_URL%%\?*}" && url="${url%/*}/${db}?${DATABASE_URL#*\?}"

  shim=supabase/tests/00_supabase_shim.sql
  if [[ "$roles_exist" == "3" ]]; then
    # Roles already exist in this cluster: skip only the create role lines.
    shim_tmp=$(mktemp)
    grep -v '^create role ' "$shim" > "$shim_tmp"
    shim="$shim_tmp"
  fi
  roles_exist=3

  if ! {
    "${PSQL[@]}" "$url" -v auto_grants="$([[ $mode == on ]] && echo true || echo false)" -f "$shim" &&
    for migration in supabase/migrations/*.sql; do "${PSQL[@]}" "$url" -f "$migration" || exit 1; done &&
    "${PSQL[@]}" "$url" -f supabase/tests/10_security.test.sql
  }; then
    status=1
  fi
  "${PSQL[@]}" "$DATABASE_URL" -c "drop database if exists ${db}"
done
exit $status
