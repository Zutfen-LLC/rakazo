#!/usr/bin/env bash
# Exercise the published initdb hook using throwaway volumes and the stock Postgres image.
set -euo pipefail
root="$(cd "$(dirname "$0")" && pwd)"
scratch="$(mktemp -d)"
project="rakazo-fresh-roles-$(basename "$scratch" | tr '[:upper:]' '[:lower:]' | tr -cd 'a-z0-9')"

# Never read the operator's .env or use its project, ports, users, or volumes.
export POSTGRES_IMAGE=postgres:16
export POSTGRES_USER=fixture_owner POSTGRES_DB=fixture_rakazo
export POSTGRES_PASSWORD=fixture-owner-password POSTGRES_APP_PASSWORD=fixture-app-password
export SANDBOX_SUPERVISOR_TOKEN=fixture-supervisor-token-xxxxxxxxxxxxxxxx
export SCREEN_PROXY_SECRET=fixture-screen-proxy-secret-xxxxxxxxxxxxxxxx
export POSTGRES_APP_USER=rakazo_runtime
cat >"$scratch/isolated.yml" <<'YAML'
services:
  postgres:
    networks: !reset []
    network_mode: none
YAML
compose=(docker compose --env-file /dev/null -f "$root/docker-compose.images.yml"
  -f "$scratch/isolated.yml" --project-name "$project")
cleanup() {
  "${compose[@]}" down --volumes >/dev/null
  rm -rf "$scratch"
}
trap cleanup EXIT

start() { "${compose[@]}" up -d --wait --wait-timeout 90 --quiet-pull postgres; }
read_roles() {
  "${compose[@]}" exec -T postgres psql -X -At -v ON_ERROR_STOP=1 -U fixture_owner -d fixture_rakazo <<'SQL'
SELECT rolname, rolcanlogin, rolsuper, rolbypassrls, rolcreaterole
FROM pg_roles WHERE rolname IN ('fixture_owner', 'rakazo_app', 'rakazo_runtime') ORDER BY rolname;
SELECT rolname, unnest(setconfig)
FROM pg_db_role_setting s JOIN pg_roles r ON r.oid = s.setrole
JOIN pg_database d ON d.oid = s.setdatabase
WHERE d.datname = current_database() AND r.rolname = 'rakazo_app';
SQL
}

start
fresh=$'fixture_owner|t|t|t|t\nrakazo_app|f|f|f|f\nrakazo_app|rakazo.bot_memory_fresh_runtime_role=rakazo_runtime'
[[ "$(read_roles)" == "$fresh" ]]
"${compose[@]}" up -d --force-recreate --wait --wait-timeout 90 postgres
[[ "$(read_roles)" == "$fresh" ]]
"${compose[@]}" down --volumes

# An existing volume that was initialized in legacy mode cannot become fresh,
# even if it is empty, has no sessions and is recreated using the new selection.
POSTGRES_APP_USER=rakazo_app start
[[ "$(read_roles)" == 'fixture_owner|t|t|t|t' ]]
start
[[ "$(read_roles)" == 'fixture_owner|t|t|t|t' ]]
echo 'Fresh initdb provenance and existing-volume refusal passed.'
