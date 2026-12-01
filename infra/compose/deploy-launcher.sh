#!/usr/bin/env bash
# Install as /usr/local/sbin/rakazo-deploy-main (the CI forced command). It runs the deploy script
# from the commit CI tested (or origin/main), so deploy changes take effect without reinstalling anything on the host; only
# this launcher is installed, and it rarely changes.
set -Eeuo pipefail

if [[ -z "${RAKAZO_DEPLOY_DIR:-}" && -r /etc/rakazo/deploy.env ]]; then
  # shellcheck disable=SC1091
  source /etc/rakazo/deploy.env
fi
APP_DIR="${RAKAZO_DEPLOY_DIR:-/srv/rakazo}"
[[ "${APP_DIR}" == /* ]] || { echo "RAKAZO_DEPLOY_DIR must be an absolute path" >&2; exit 1; }

cd "${APP_DIR}"
git fetch --quiet --prune origin main
# Run it from memory: the deploy resets the checkout, which would rewrite a script file that bash
# is still reading.
# CI names the commit it tested ("deploy-main <sha>" as the SSH command). Deploy exactly that
# commit, so a commit merged after the green run cannot ship untested. Without one, deploy main.
requested="${SSH_ORIGINAL_COMMAND:-}"
requested="${requested#deploy-main}"
requested="${requested//[[:space:]]/}"
if [[ -n "${requested}" ]]; then
  [[ "${requested}" =~ ^[0-9a-f]{40}$ ]] || { echo "Expected a full commit SHA to deploy" >&2; exit 1; }
  git merge-base --is-ancestor "${requested}" origin/main ||
    { echo "Commit ${requested} is not on main" >&2; exit 1; }
  deployed=""
  [[ -r .last-deployed-revision ]] && deployed="$(tr -d '[:space:]' <.last-deployed-revision)"
  # Runs can finish out of order; never roll production back to an older green commit.
  if [[ -n "${deployed}" && "${deployed}" != "${requested}" ]] &&
    git cat-file -e "${deployed}^{commit}" 2>/dev/null &&
    git merge-base --is-ancestor "${requested}" "${deployed}"; then
    echo "Production already runs ${deployed}, which includes ${requested}; nothing to deploy."
    exit 0
  fi
  revision="${requested}"
else
  revision="$(git rev-parse origin/main)"
fi
# The launcher is the only gate that runs before the target revision's own deploy script, so a
# rollback onto a pre-runtime-aware revision must be refused here. The designation comes from
# the deployment's POSTGRES_APP_USER, or — for an override-based cutover that never sets it —
# from the database's owner-written activation record, read from the running postgres service.
# A probe that fails (a stopped postgres, a Compose error) is not a legacy answer: the effective
# runtime login (the username of DATABASE_URL, never the migration DSN's owner login) and the
# runtime role are then read from the merged Compose configuration, which needs no containers,
# and the state fails closed unless the login is provably legacy.
if [[ -r .env ]]; then
  runtime_login=$(sed -nE "s/^[[:space:]]*(export[[:space:]]+)?POSTGRES_APP_USER[[:space:]]*=[[:space:]]*[\"']?([^\"'#[:space:]]*).*/\2/p" .env | tail -n 1)
  activation_probe=""
  if [[ -z "${runtime_login}" || "${runtime_login}" == rakazo_app ]]; then
    db_owner=$(sed -nE "s/^[[:space:]]*(export[[:space:]]+)?POSTGRES_USER[[:space:]]*=[[:space:]]*[\"']?([^\"'#[:space:]]*).*/\2/p" .env | tail -n 1)
    db_name=$(sed -nE "s/^[[:space:]]*(export[[:space:]]+)?POSTGRES_DB[[:space:]]*=[[:space:]]*[\"']?([^\"'#[:space:]]*).*/\2/p" .env | tail -n 1)
    activation_probe="$(sudo docker compose --env-file .env -f infra/compose/docker-compose.prod.yml exec -T postgres psql -X -At -U "${db_owner:-rakazo}" -d "${db_name:-rakazo}" -tAc "SELECT EXISTS (SELECT 1 FROM pg_catalog.pg_db_role_setting s JOIN pg_catalog.pg_database d ON d.oid = s.setdatabase WHERE d.datname = current_database() AND s.setrole = 0 AND EXISTS (SELECT 1 FROM unnest(s.setconfig) e WHERE split_part(e, chr(61), 1) = ANY (ARRAY['rakazo.bot_memory_fresh_runtime_role','rakazo.bot_memory_runtime_role','rakazo.bot_memory_legacy_roles'])))" 2>/dev/null)" ||
      activation_probe=""
  fi
  config_runtime_role=""
  config_migration_login=""
  if { [[ -z "${runtime_login}" || "${runtime_login}" == rakazo_app ]] && [[ -z "${activation_probe}" ]]; }; then
    # The database could not be asked. The interpolated output carries the password, so it is
    # captured here and never echoed.
    merged="$(sudo docker compose --env-file .env -f infra/compose/docker-compose.prod.yml config 2>/dev/null || true)"
    dsn="$(printf '%s\n' "$merged" | tr -d '"' |
      sed -nE 's|^[[:space:]]*DATABASE_URL:[[:space:]]*postgres(ql)?://([^:@/[:space:]]+)[:@/[:space:]].*|\2|p' |
      grep -vxF rakazo_app | sed -n 1p || true)"
    mig_dsn="$(printf '%s\n' "$merged" | tr -d '"' |
      sed -nE 's|^[[:space:]]*DATABASE_MIGRATION_URL:[[:space:]]*postgres(ql)?://([^:@/[:space:]]+)[:@/[:space:]].*|\2|p' |
      grep -vxF rakazo_app | sed -n 1p || true)"
    config_runtime_role="$(printf '%s\n' "$merged" | tr -d '"' |
      sed -nE 's|^[[:space:]]*RAKAZO_COMPOSE_RUNTIME_ROLE:[[:space:]]*([^[:space:]]+).*|\1|p' |
      grep -vxF rakazo_app | sed -n 1p || true)"
    # The migration DSN legitimately names the database owner; any other non-legacy login there
    # is the designated credential in the migration path — an old migration could use it to
    # reopen a retired login.
    db_owner_fallback=$(sed -nE "s/^[[:space:]]*(export[[:space:]]+)?POSTGRES_USER[[:space:]]*=[[:space:]]*[\"']?([^\"'#[:space:]]*).*/\2/p" .env | tail -n 1)
    if [[ -n "$mig_dsn" && "$mig_dsn" != rakazo_app && "$mig_dsn" != "${db_owner_fallback:-rakazo}" ]]; then
      config_migration_login="$mig_dsn"
    fi
    # The runtime DSN never legitimately names the owner: an operator putting it there has
    # left the supported configuration, so it designates regardless of POSTGRES_USER.
    [[ -n "$dsn" && "$dsn" != rakazo_app ]] && runtime_login="$dsn"
  fi
  if [[ -n "${runtime_login}" && "${runtime_login}" != rakazo_app ]] ||
    [[ -n "${config_runtime_role}" ]] ||
    [[ -n "${config_migration_login}" ]] ||
    [[ "${activation_probe}" == t ]]; then
    if ! git grep -Fq 'exec pnpm db:deploy:compose-runtime' "${revision}" -- infra/compose/docker-compose.prod.yml; then
      echo "This revision does not support the designated database runtime. Use a compatible release." >&2
      exit 1
    fi
  fi
fi

script="$(git show "${revision}:infra/compose/deploy-main.sh")"
RAKAZO_DEPLOY_REVISION="${revision}" exec bash -c "${script}" rakazo-deploy-main "$@"
