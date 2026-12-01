#!/usr/bin/env bash
# Inert installer authority and fail-closed transition smoke.
set -euo pipefail
root="$(cd "$(dirname "$0")" && pwd)"
src="$root/install-images.sh"
fail() { echo "FAIL: $*" >&2; exit 1; }
tmp="$(mktemp -d "${TMPDIR:-/tmp}/install-images-guard.XXXXXX")"
trap 'rm -rf "$tmp"' EXIT
mkdir -p "$tmp/bin" "$tmp/cwd"
cat >"$tmp/bin/docker" <<'STUB'
#!/usr/bin/env bash
printf '%s\n' "$*" >>"${DOCKER_LOG:?}"
case " $* " in
  *" compose version "*) echo 'Docker Compose version v2.24.0'; exit 0 ;;
  *" config --environment "*)
    cat >/dev/null
    printf '%s\n' 'POSTGRES_PASSWORD=x' 'POSTGRES_APP_PASSWORD=x' 'BETTER_AUTH_SECRET=x' 'ENCRYPTION_KEY=x' 'SCREEN_PROXY_SECRET=x' 'SANDBOX_SUPERVISOR_TOKEN=x'
    exit 0
    ;;
  *" config --format json "*) printf '%s\n' "${GUARD_CONFIG-}"; exit "${CONFIG_EXIT:-0}" ;;
  *" exec -T postgres psql "*) printf '%s\n' "${PROBE_REPORT-f}"; exit 0 ;;
  *" image inspect "*) printf '%s\n' "${IMAGE_CONFIG-}"; exit 0 ;;
  *" up --help "*) echo '--pull --wait-timeout'; exit 0 ;;
  *) exit 0 ;;
esac
STUB
printf '#!/usr/bin/env bash\nexit 1\n' >"$tmp/bin/curl"
chmod +x "$tmp/bin/docker" "$tmp/bin/curl"
cat >"$tmp/cwd/docker-compose.images.yml" <<'YAML'
services: {}
YAML
cat >"$tmp/cwd/.env.images.example" <<'ENV'
POSTGRES_PASSWORD=
POSTGRES_APP_PASSWORD=
BETTER_AUTH_SECRET=
ENCRYPTION_KEY=
SCREEN_PROXY_SECRET=
SANDBOX_SUPERVISOR_TOKEN=
ENV
cat >"$tmp/cwd/.env" <<'ENV'
POSTGRES_PASSWORD=fixture-secret
POSTGRES_APP_PASSWORD=fixture-secret
BETTER_AUTH_SECRET=fixture-secret
ENCRYPTION_KEY=fixture-secret
SCREEN_PROXY_SECRET=fixture-secret
SANDBOX_SUPERVISOR_TOKEN=fixture-secret
SANDBOX_COMPUTER_EGRESS=open
ENV
legacy_json='{"services":{"postgres":{"environment":{"POSTGRES_USER":"rakazo","POSTGRES_DB":"rakazo"}},"api":{"environment":{"DATABASE_URL":"postgres://rakazo_app:fixture@postgres:5432/rakazo"}},"worker":{"environment":{"DATABASE_URL":"postgres://rakazo_app:fixture@postgres:5432/rakazo"}},"migrate":{"environment":{"DATABASE_URL":"postgres://rakazo_app:fixture@postgres:5432/rakazo","DATABASE_MIGRATION_URL":"postgres://rakazo:fixture@postgres:5432/rakazo","RAKAZO_COMPOSE_RUNTIME_ROLE":"rakazo_app"}}}}'
run_install() {
  local config="$1" log="$2"
  shift 2
  (cd "$tmp/cwd" && PATH="$tmp/bin:$PATH" DOCKER_LOG="$log" GUARD_CONFIG="$config" bash "$src" --local "$@") 2>&1
}
: >"$tmp/docker.log"
out="$(run_install "$legacy_json" "$tmp/docker.log" --prepare-only)" || fail "legacy prepare failed: $out"
[[ "$out" == *"Rakazo files are ready."* ]] || fail "legacy preparation did not finish: $out"
grep -q 'exec -T postgres psql' "$tmp/docker.log" || fail "legacy authority did not use the local postgres activation query"
if grep -q ' run ' "$tmp/docker.log"; then fail "guard ran a target container probe"; fi

protected_json='{"services":{"postgres":{"environment":{"POSTGRES_USER":"rakazo","POSTGRES_DB":"rakazo"}},"api":{"environment":{"DATABASE_URL":"postgres://rakazo_runtime:fixture@postgres:5432/rakazo"}},"worker":{"environment":{"DATABASE_URL":"postgres://rakazo_runtime:fixture@postgres:5432/rakazo"}},"migrate":{"environment":{"DATABASE_URL":"postgres://rakazo_runtime:fixture@postgres:5432/rakazo","DATABASE_MIGRATION_URL":"postgres://rakazo:fixture@postgres:5432/rakazo","RAKAZO_COMPOSE_RUNTIME_ROLE":"rakazo_runtime"}}}}'
before="$(sha256sum "$tmp/cwd/.env" "$tmp/cwd/docker-compose.images.yml")"
: >"$tmp/docker.log"
set +e
out="$(run_install "$protected_json" "$tmp/docker.log" --prepare-only)"
code=$?
set -e
[[ "$code" -ne 0 ]] || fail "protected config without canonical migration proof was accepted"
[[ "$out" == *"cannot prove the effective migration command"* ]] || fail "protected refusal was not specific: $out"
after="$(sha256sum "$tmp/cwd/.env" "$tmp/cwd/docker-compose.images.yml")"
[[ "$before" == "$after" ]] || fail "unproven protected setup was mutated"
if grep -Eq ' exec | pull| up ' "$tmp/docker.log"; then fail "protected refusal reached a target probe, pull, or rollout"; fi

for report in '' 'activation=legacy' $'f\nt' 't invalid'; do
  out="$(PROBE_REPORT="$report" run_install "$legacy_json" "$tmp/docker.log" --prepare-only)" ||
    fail "partial/invalid activation response did not fall back to legacy configuration"
done
: >"$tmp/docker.log"
if CONFIG_EXIT=1 run_install "$legacy_json" "$tmp/docker.log" --pull-never >/dev/null; then
  fail "failed config resolution authorized rollout"
fi
if grep -Eq ' exec | pull| up ' "$tmp/docker.log"; then fail "failed config reached a probe or rollout"; fi

# Use the complete effective migration command, not a marker comment in an input file.
compatible_json="$(printf '%s' "$protected_json" | node -e '
  const fs = require("node:fs");
  const model = JSON.parse(fs.readFileSync(0, "utf8"));
  const compose = fs.readFileSync(process.argv[1], "utf8");
  const body = compose.match(/        if \[.*(?:\n.*){6}\n/)[0].split("\n").map(line => line.slice(8)).join("\n");
  for (const key of ["migrate", "api", "worker"]) model.services[key].image = "inert.invalid/app:fixture";
  Object.assign(model.services.migrate, {command: ["sh", "-ec", body], working_dir: "/app/apps/api"});
  console.log(JSON.stringify(model));' "$root/docker-compose.images.yml")"
: >"$tmp/docker.log"
if run_install "$compatible_json" "$tmp/docker.log" --pull-never >/dev/null; then fail "unknown image authorized rollout"; fi
grep -q '^image inspect ' "$tmp/docker.log" || fail "unknown image case did not inspect the selected image"
if grep -q ' up -d ' "$tmp/docker.log"; then fail "unknown image case reached rollout"; fi
[[ "$before" == "$(sha256sum "$tmp/cwd/.env" "$tmp/cwd/docker-compose.images.yml")" ]] || fail "unknown image case changed pins or Compose"
IMAGE_CONFIG='{"Labels":{"org.rakazo.compose-runtime":"1"},"Entrypoint":["docker-entrypoint.sh"]}' \
  run_install "$compatible_json" "$tmp/docker.log" --pull-never >/dev/null || fail "compatible image did not reach rollout"
grep -q ' up -d --pull never --no-build ' "$tmp/docker.log" || fail "compatible image was not used with pull/build disabled"

echo ok
