#!/usr/bin/env bash
# The installer's designated-runtime guard must derive the deployment's runtime authority from
# its effective merged Compose configuration (including the persistent DSN override) and the
# database's owner-written activation record — not solely from a POSTGRES_APP_USER assignment.
set -euo pipefail
root="$(cd "$(dirname "$0")" && pwd)"
src="$root/install-images.sh"
fail() { echo "FAIL: $*" >&2; exit 1; }

tmp="$(mktemp -d "${TMPDIR:-/tmp}/install-images-guard.XXXXXX")"
trap 'rm -rf "$tmp"' EXIT
mkdir -p "$tmp/bin" "$tmp/cwd"

# Docker stub: the runtime-authority probe answer is scriptable and its argv is logged, so the
# Compose file list (overlay precedence) is assertable; `config --environment` echoes the .env
# the installer validates.
cat > "$tmp/bin/docker" <<'STUB'
#!/usr/bin/env bash
if [[ "$*" == *" run --rm -T --no-deps --pull never migrate node -e "* ]]; then
  printf '%s\n' "$*" >> "${PROBE_LOG:-/dev/null}"
  echo "${GUARD_PROBE_REPORT:-}"
  exit "${GUARD_PROBE_EXIT:-0}"
fi
for a in "$@"; do
  if [[ "$a" == config ]]; then
    cat >/dev/null
    # The installer's own validation calls `config --environment` for the .env; the guard's
    # merged-configuration fallback calls plain `config`.
    if [[ "$*" == *" --environment" ]]; then
      grep -E '^[A-Z_]+=' .env
    elif [[ -n "${GUARD_CONFIG:-}" ]]; then
      printf '%s\n' "$GUARD_CONFIG"
    else
      grep -E '^[A-Z_]+=' .env
    fi
    exit 0
  fi
done
exit 0
STUB
printf '#!/usr/bin/env bash\nexit 1\n' > "$tmp/bin/curl"
chmod +x "$tmp/bin/docker" "$tmp/bin/curl"

# A pre-runtime-aware Compose file (the guard's own compatibility marker removed) and a .env
# without POSTGRES_APP_USER: the override-based deployment shape.
sed 's/exec pnpm db:deploy:compose-runtime/exec pnpm db:deploy/' "$root/docker-compose.images.yml" \
  > "$tmp/cwd/docker-compose.images.yml"
sed '/^POSTGRES_APP_USER=/d' "$root/.env.images.example" > "$tmp/cwd/.env.images.example"
sed 's/=$/=fixture-value-0123456789abcdef/' "$tmp/cwd/.env.images.example" > "$tmp/cwd/.env"

run_install() {
  (cd "$tmp/cwd" && PATH="$tmp/bin:$PATH" GUARD_PROBE_REPORT="$1" \
    GUARD_PROBE_EXIT="${2:-0}" GUARD_CONFIG="${3:-}" PROBE_LOG="$tmp/probe.log" \
    bash "$src" --local --prepare-only 2>&1) || true
}
refused() { [[ "$1" == *"does not support the designated database runtime"* ]]; }
probe_ran() { grep -q -- " run --rm -T --no-deps --pull never migrate node -e " "$tmp/probe.log" 2>/dev/null; }
: >"$tmp/probe.log"

out="$(run_install "login=rakazo_runtime role=rakazo_app activation=activated")"
refused "$out" || fail "an activated override-based deployment accepted an incompatible Compose file: $out"
probe_ran || fail "the guard never consulted the deployment's runtime authority"
: >"$tmp/probe.log"

out="$(run_install "login=rakazo_runtime role=rakazo_app activation=unreachable")"
refused "$out" || fail "a designated DSN with an unreachable database was not refused: $out"
: >"$tmp/probe.log"

out="$(run_install "login=rakazo_app role=rakazo_runtime activation=unreachable")"
refused "$out" || fail "a Compose-declared runtime role was not refused: $out"
: >"$tmp/probe.log"

# The probe's own report carries the migration DSN's login: a designated login there is a
# designation even when the runtime login and role stay legacy and the database is unreachable.
out="$(run_install "login=rakazo_app migration=rakazo_runtime role=rakazo_app activation=unreachable")"
refused "$out" || fail "a designated migration login on an unreachable database was not refused: $out"
: >"$tmp/probe.log"

# The owner login on the migration DSN is legitimate and never designates.
out="$(run_install "login=rakazo_app migration=rakazo role=rakazo_app activation=unreachable")"
refused "$out" && fail "an owner migration login on an unreachable database was refused: $out"
: >"$tmp/probe.log"

# The runtime DSN never legitimately names the owner, so an owner login there designates even
# when POSTGRES_USER matches it: the exclusion cannot be laundered.
out="$(run_install "login=rakazo migration=rakazo role=rakazo_app activation=unreachable")"
refused "$out" || fail "an owner runtime login on an unreachable database was not refused: $out"
: >"$tmp/probe.log"

out="$(run_install "login=rakazo_app role=rakazo_app activation=legacy")"
refused "$out" && fail "a legacy deployment was refused: $out"
[[ "$out" == *"Rakazo files are ready."* ]] || fail "legacy prepare did not complete: $out"
probe_ran || fail "the guard never consulted the legacy deployment's runtime authority"
: >"$tmp/probe.log"

out="$(run_install "")"
refused "$out" && fail "a probe that could not run was refused: $out"
: >"$tmp/probe.log"

# A probe command failure — an old Compose CLI that rejects the run flags, a missing image —
# is not a legacy answer: the merged configuration's effective DSN login decides.
guard_config_designated='services:
  migrate:
    environment:
      DATABASE_URL: postgres://rakazo_runtime:***@postgres:5432/rakazo
      RAKAZO_COMPOSE_RUNTIME_ROLE: rakazo_app'
out="$(run_install "" 1 "$guard_config_designated")"
refused "$out" || fail "a failed probe with a designated merged DSN was not refused: $out"
: >"$tmp/probe.log"

guard_config_legacy='services:
  migrate:
    environment:
      DATABASE_URL: postgres://rakazo_app:***@postgres:5432/rakazo
      RAKAZO_COMPOSE_RUNTIME_ROLE: rakazo_app'
out="$(run_install "" 1 "$guard_config_legacy")"
refused "$out" && fail "a failed probe over a legacy merged configuration was refused: $out"
[[ "$out" == *"Rakazo files are ready."* ]] || fail "legacy prepare did not complete: $out"
: >"$tmp/probe.log"

# A migration DSN naming the designated runtime is a designation in its own right: an old
# migration could use that credential to reopen a retired login.
guard_config_migration_only='services:
  migrate:
    environment:
      DATABASE_MIGRATION_URL: postgres://rakazo_runtime:***@postgres:5432/rakazo
      RAKAZO_COMPOSE_RUNTIME_ROLE: rakazo_app'
out="$(run_install "" 1 "$guard_config_migration_only")"
refused "$out" || fail "a migration-only designated DSN was not refused: $out"
: >"$tmp/probe.log"

# The migration DSN legitimately names the database owner; only the runtime DATABASE_URL login
# decides, so a legacy runtime with an owner migration DSN must stay accepted.
guard_config_owner_migration='services:
  migrate:
    environment:
      DATABASE_URL: postgres://rakazo_app:***@postgres:5432/rakazo
      DATABASE_MIGRATION_URL: postgres://rakazo:***@postgres:5432/rakazo
      RAKAZO_COMPOSE_RUNTIME_ROLE: rakazo_app'
out="$(run_install "" 1 "$guard_config_owner_migration")"
refused "$out" && fail "an owner-login migration DSN was mistaken for a designated runtime: $out"
[[ "$out" == *"Rakazo files are ready."* ]] || fail "legacy prepare did not complete: $out"
: >"$tmp/probe.log"

# The probe must run against the merged Compose file list: the operator's persistent override is
# the last -f entry, so Compose resolves its DSN over the base file's.
cat > "$tmp/cwd/docker-compose.override.yml" <<'YAML'
services:
  migrate:
    environment:
      DATABASE_URL: postgres://rakazo_runtime:fixture-password@postgres:5432/rakazo
      DATABASE_MIGRATION_URL: postgres://postgres:fixture-password@postgres:5432/rakazo
YAML
out="$(run_install "login=rakazo_runtime role=rakazo_app activation=activated")"
refused "$out" || fail "an activated override-based deployment with an overlay was not refused: $out"
grep -q -- "-f docker-compose.images.yml -f docker-compose.override.yml" "$tmp/probe.log" ||
  fail "the probe did not merge the override file into the Compose file list"
rm "$tmp/cwd/docker-compose.override.yml"

echo "ok"
