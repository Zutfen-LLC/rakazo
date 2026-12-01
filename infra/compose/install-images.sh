#!/usr/bin/env bash

set -Eeuo pipefail

# A pinned release gets its own Compose files. Like Compose, prefer the shell's tag over .env.
image_tag="${RAKAZO_IMAGE_TAG-}"
if [[ -z "${RAKAZO_IMAGE_TAG+x}" && -f .env ]]; then
  image_tag=$(sed -nE "s/^[[:space:]]*(export[[:space:]]+)?RAKAZO_IMAGE_TAG[[:space:]]*=[[:space:]]*[\"']?([^\"'#[:space:]]*).*/\2/p" .env | tail -n 1)
fi
download_ref=main
if [[ "$image_tag" =~ ^v[0-9]+\.[0-9]+\.[0-9]+$ ]]; then
  download_ref="$image_tag"
fi
DOWNLOAD_BASE="${RAKAZO_DOWNLOAD_BASE:-https://raw.githubusercontent.com/elie222/rakazo/${download_ref}/infra/compose}"
while [[ "$DOWNLOAD_BASE" == */ ]]; do
  DOWNLOAD_BASE="${DOWNLOAD_BASE%/}"
done
case "$DOWNLOAD_BASE" in
  https://*) ;;
  *)
    echo "Rakazo setup failed: RAKAZO_DOWNLOAD_BASE must use https." >&2
    exit 1
    ;;
esac
readonly DOWNLOAD_BASE

readonly COMPOSE_FILE="docker-compose.images.yml"
# Optional operator overlay, layered after the base file the way Compose itself does by default.
readonly OVERRIDE_FILE="docker-compose.override.yml"
readonly ENV_EXAMPLE=".env.images.example"
readonly ENV_FILE=".env"
readonly EGRESS_SCRIPT="restrict-computer-egress.sh"

prepare_only=false
skip_existing=false
pull_never=false
offline=false
if [[ "${RAKAZO_DOWNLOAD_SKIP_EXISTING:-}" == "1" ]]; then
  skip_existing=true
fi
if [[ "${RAKAZO_PULL_NEVER:-}" == "1" ]]; then
  pull_never=true
fi

for arg in "$@"; do
  case "$arg" in
    --prepare-only)
      prepare_only=true
      ;;
    --local)
      skip_existing=true
      ;;
    --pull-never)
      pull_never=true
      ;;
    --offline)
      # Air-gap bootstrap: keep local Compose/env files and do not pull images.
      skip_existing=true
      pull_never=true
      offline=true
      ;;
    *)
      echo "Usage: bash install-images.sh [--prepare-only] [--local] [--pull-never] [--offline]" >&2
      exit 2
      ;;
  esac
done

temporary_file=""
staged_compose=""
staged_env=""
cleanup() {
  [[ -z "$temporary_file" ]] || rm -f -- "$temporary_file"
  [[ -z "$staged_compose" ]] || rm -f -- "$staged_compose"
  [[ -z "$staged_env" ]] || rm -f -- "$staged_env"
}
trap cleanup EXIT

fail() {
  echo "Rakazo setup failed: $*" >&2
  exit 1
}

required_files=("$COMPOSE_FILE" "$ENV_EXAMPLE")
if [[ "$offline" == true ]]; then
  for filename in "${required_files[@]}"; do
    [[ -f "$filename" ]] || fail "--offline requires local ${filename}; copy it into the working directory first."
  done
else
  command -v curl >/dev/null 2>&1 || fail "'curl' is required."
fi

# Optional proxy knobs from an existing .env (operators often set them there for
# containers). Do not override values already present in the shell. Treat each
# HTTP/HTTPS/NO_PROXY pair as one family so either case in the shell wins.
# Within .env, later assignments for a family win (shell presence is snapshotted
# before the file is read). Comment stripping is quote-aware so `#` inside
# matching quotes is kept; this is not a full dotenv parser.
load_proxy_vars_from_env_file() {
  local file="$1"
  local line key value
  local i c quote out
  local shell_http=0 shell_https=0 shell_no=0
  [[ -f "$file" ]] || return 0
  [[ -n "${HTTP_PROXY+x}" || -n "${http_proxy+x}" ]] && shell_http=1
  [[ -n "${HTTPS_PROXY+x}" || -n "${https_proxy+x}" ]] && shell_https=1
  [[ -n "${NO_PROXY+x}" || -n "${no_proxy+x}" ]] && shell_no=1
  while IFS= read -r line || [[ -n "$line" ]]; do
    # Windows/.editorconfig CRLF: drop trailing CR so quoted values still match.
    line="${line%$'\r'}"
    out=""
    quote=""
    for ((i = 0; i < ${#line}; i++)); do
      c="${line:i:1}"
      if [[ -n "$quote" ]]; then
        # Inside double quotes, treat \" and \\ as escaped so \# stays in-value.
        if [[ "$quote" == '"' && "$c" == '\' ]] && ((i + 1 < ${#line})); then
          out+="$c"
          i=$((i + 1))
          out+="${line:i:1}"
          continue
        fi
        out+="$c"
        [[ "$c" == "$quote" ]] && quote=""
      elif [[ "$c" == "'" || "$c" == '"' ]]; then
        quote="$c"
        out+="$c"
      elif [[ "$c" == "#" ]]; then
        break
      else
        out+="$c"
      fi
    done
    line="$out"
    [[ "$line" =~ ^[[:space:]]*(HTTP_PROXY|HTTPS_PROXY|NO_PROXY|http_proxy|https_proxy|no_proxy)=(.*)$ ]] || continue
    key="${BASH_REMATCH[1]}"
    value="${BASH_REMATCH[2]}"
    value="${value#"${value%%[![:space:]]*}"}"
    value="${value%"${value##*[![:space:]]}"}"
    if [[ "${value:0:1}" == '"' && "${value: -1}" == '"' ]]; then
      value="${value:1:${#value}-2}"
      value="${value//\\\"/\"}"
      value="${value//\\\\/\\}"
    elif [[ "${value:0:1}" == "'" && "${value: -1}" == "'" ]]; then
      value="${value:1:${#value}-2}"
    fi
    case "$key" in
      HTTP_PROXY|http_proxy)
        if ((shell_http)); then
          continue
        fi
        unset -v HTTP_PROXY http_proxy
        ;;
      HTTPS_PROXY|https_proxy)
        if ((shell_https)); then
          continue
        fi
        unset -v HTTPS_PROXY https_proxy
        ;;
      NO_PROXY|no_proxy)
        if ((shell_no)); then
          continue
        fi
        unset -v NO_PROXY no_proxy
        ;;
    esac
    export "${key}=${value}"
  done <"$file"
}

# curl uses lowercase http_proxy for http:// URLs; many Mainland hosts only export HTTP_PROXY.
sync_curl_proxy_env() {
  if [[ -n "${HTTP_PROXY+x}" && -z "${http_proxy+x}" ]]; then
    export http_proxy="$HTTP_PROXY"
  fi
  if [[ -n "${HTTPS_PROXY+x}" && -z "${https_proxy+x}" ]]; then
    export https_proxy="$HTTPS_PROXY"
  fi
  if [[ -n "${NO_PROXY+x}" && -z "${no_proxy+x}" ]]; then
    export no_proxy="$NO_PROXY"
  fi
}

prepare_proxy_env() {
  load_proxy_vars_from_env_file "$ENV_FILE"
  sync_curl_proxy_env
}
prepare_proxy_env

if ! command -v docker >/dev/null 2>&1 && [[ "$offline" != true && "$(uname -s)" == Linux ]]; then
  [[ "$(id -u)" == 0 ]] || fail "'docker' is required. Run this installer as root to install it automatically, or install Docker Engine first."
  echo "Installing Docker Engine with Docker's official script (https://get.docker.com)..."
  curl -fsSL https://get.docker.com | sh || fail "could not install Docker Engine; install it and rerun."
fi

for command_name in docker openssl node; do
  command -v "$command_name" >/dev/null 2>&1 || fail "'$command_name' is required."
done
docker compose version >/dev/null 2>&1 || fail "the Docker Compose plugin is required."

curl_download() {
  local url="$1"
  local out="$2"
  local attempt
  local max_attempts=3

  if curl --help all 2>/dev/null | grep -q -- '--retry-all-errors'; then
    curl -fsSL --proto-redir =https --retry 3 --retry-delay 2 --retry-all-errors "$url" -o "$out"
    return $?
  fi

  attempt=1
  while [[ "$attempt" -le "$max_attempts" ]]; do
    if curl -fsSL --proto-redir =https "$url" -o "$out"; then
      return 0
    fi
    if [[ "$attempt" -eq "$max_attempts" ]]; then
      return 1
    fi
    sleep 2
    attempt=$((attempt + 1))
  done
  return 1
}

# BEGIN EMBEDDED RUNTIME GUARD
# Generated by render-runtime-guard.mjs; do not edit.
runtime_guard_js() {
  node -e "$(cat <<'RAKAZO_RUNTIME_GUARD_JS'
// Shared by the updater and the embedded guards in standalone Compose scripts.
const legacyRole = "rakazo_app";
const migrationScript = String.raw`if [ "$RAKAZO_COMPOSE_RUNTIME_ROLE" = rakazo_app ]; then
  case "$DATABASE_URL" in
    *\?*) ;;
    postgres://rakazo_app:*) exec pnpm db:deploy ;;
  esac
fi
exec pnpm db:deploy:compose-runtime`;

function object(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function parseModel(text) {
  try {
    const model = JSON.parse(text);
    if (!object(model) || !object(model.services) || !Object.keys(model.services).length)
      return null;
    for (const service of Object.values(model.services)) {
      if (!object(service) || (service.environment != null && !object(service.environment)))
        return null;
    }
    return model.services;
  } catch {
    return null;
  }
}

function connectionUrl(value) {
  let normalized = value ?? "";
  if (/ |%[^a-f0-9]|%[a-f0-9][^a-f0-9]/i.test(normalized))
    normalized = encodeURI(normalized).replace(/%25(\d\d)/g, "%$1");
  return new URL(normalized);
}

function urlUser(url) {
  return url.searchParams.get("user") || decodeURIComponent(url.username);
}

// As pg-connection-string reads them: query parameters win over URL userinfo.
function databaseConnectionCredentials(value) {
  try {
    const url = connectionUrl(value);
    return {
      user: urlUser(url),
      password: url.searchParams.get("password") || decodeURIComponent(url.password),
    };
  } catch {
    return { user: "", password: "" };
  }
}

// Scope endpoint proof conservatively. The driver and application helper can disagree on
// conflicting duplicate parameters; do not allow either to establish legacy in that case.
function connection(dsn) {
  if (typeof dsn !== "string") return null;
  try {
    const url = connectionUrl(dsn.trim());
    if (url.protocol !== "postgres:" && url.protocol !== "postgresql:") return null;
    for (const key of ["user", "host", "port", "dbname", "database"]) {
      if (new Set(url.searchParams.getAll(key)).size > 1) return null;
    }
    // Do not treat an endpoint override that another PostgreSQL client can read as local.
    if (["hostaddr", "service", "dbname", "database"].some((key) => url.searchParams.has(key)))
      return null;
    const host = url.searchParams.get("host") || decodeURIComponent(url.hostname);
    const port = url.searchParams.get("port") || url.port || "5432";
    const database = decodeURI(url.pathname.slice(1));
    const user = urlUser(url);
    return user && host && /^[0-9]+$/.test(port) && database
      ? { user, host, port: Number(port), database }
      : null;
  } catch {
    return null;
  }
}

function networks(service) {
  return Object.keys(service?.networks ?? { default: null });
}

function sharesPostgresNetwork(services, service, postgres) {
  const extra = service.extra_hosts;
  const extraNames = Array.isArray(extra)
    ? extra.map((entry) => String(entry).split(/[:=]/, 1)[0])
    : Object.keys(extra ?? {});
  if (
    service.network_mode ||
    postgres.network_mode ||
    extraNames.some((host) => /^postgres\.?$/i.test(host)) ||
    service.links
  )
    return false;
  const common = networks(service).filter((name) => networks(postgres).includes(name));
  if (!common.length) return false;
  return !Object.entries(services).some(
    ([name, other]) =>
      name !== "postgres" &&
      common.some((network) => other.networks?.[network]?.aliases?.includes("postgres")),
  );
}

function authorityConfig(text) {
  const services = parseModel(text);
  const verdict = (state, probe = []) => ({ state, probe });

  if (!services) return verdict("unknown");
  const postgres = services.postgres;
  const requested = postgres?.environment?.POSTGRES_APP_USER;
  if (requested && requested !== legacyRole) return verdict("designated");
  const owner = postgres?.environment?.POSTGRES_USER;
  const database = postgres?.environment?.POSTGRES_DB || owner;
  let unknown = false;
  let sawDsn = false;
  for (const service of Object.values(services)) {
    const env = service.environment ?? {};
    if (env.RAKAZO_COMPOSE_RUNTIME_ROLE && env.RAKAZO_COMPOSE_RUNTIME_ROLE !== legacyRole)
      return verdict("designated");
    for (const key of ["DATABASE_URL", "DATABASE_MIGRATION_URL"]) {
      if (!Object.hasOwn(env, key) || env[key] === "") continue;
      const dsn = connection(env[key]);
      if (!dsn) {
        unknown = true;
        continue;
      }
      sawDsn = true;
      const local =
        postgres &&
        dsn.host === "postgres" &&
        dsn.port === 5432 &&
        dsn.database === database &&
        sharesPostgresNetwork(services, service, postgres);
      const provenOwner = key === "DATABASE_MIGRATION_URL" && local && dsn.user === owner;
      if (dsn.user !== legacyRole && !provenOwner) return verdict("designated");
      if (!local) unknown = true;
    }
  }
  // The owner name and database become argv only after excluding psql conninfo syntax.
  const identifier = /^[a-zA-Z0-9_][-a-zA-Z0-9_.]*$/;
  if (!sawDsn || unknown || !identifier.test(owner ?? "") || !identifier.test(database ?? ""))
    return verdict("unknown");
  return verdict("legacy", [owner, database]);
}

const activationSql = `SELECT EXISTS (
  SELECT 1 FROM pg_catalog.pg_db_role_setting s
  JOIN pg_catalog.pg_database d ON d.oid = s.setdatabase
  WHERE d.datname = current_database() AND s.setrole = 0 AND EXISTS (
    SELECT 1 FROM pg_catalog.unnest(s.setconfig) e
    WHERE pg_catalog.split_part(e, '=', 1) = ANY (ARRAY[
      'rakazo.bot_memory_fresh_runtime_role', 'rakazo.bot_memory_runtime_role',
      'rakazo.bot_memory_legacy_roles'
    ])
  )
)`;

function probeArgs(owner, database) {
  // Ask the already-running local Postgres through its Unix socket. No target image,
  // DSN, password, psql startup file, or target service entrypoint participates.
  return [
    "exec",
    "-T",
    "postgres",
    "psql",
    "-X",
    "-w",
    "-At",
    "-h",
    "/var/run/postgresql",
    "-U",
    owner,
    "-d",
    database,
    "-v",
    "ON_ERROR_STOP=1",
    "-c",
    activationSql,
  ];
}

function activationVerdict(text) {
  if (text === "t" || text === "t\n" || text === "t\r\n") return "designated";
  if (text === "f" || text === "f\n" || text === "f\r\n") return "legacy";
  return "unknown";
}

function noOverrides(service) {
  return (
    service.entrypoint == null &&
    !service.post_start?.length &&
    !service.pre_stop?.length &&
    !service.volumes_from?.length &&
    !Object.keys(service.environment ?? {}).some((key) =>
      /^(?:NODE_OPTIONS|PATH|ENV|BASH_ENV|LD_.*|RAKAZO_DB_PACKAGE_DIR)$/.test(key),
    )
  );
}

function runtimeImages(text) {
  const services = parseModel(text);
  const migrate = services?.migrate;
  if (!migrate || !noOverrides(migrate) || migrate.working_dir !== "/app/apps/api") return [];
  if (
    migrate.volumes?.length ||
    migrate.configs?.length ||
    migrate.secrets?.length ||
    migrate.tmpfs?.length
  )
    return [];
  const command = migrate.command;
  if (
    !Array.isArray(command) ||
    command.length !== 3 ||
    command[0] !== "sh" ||
    command[1] !== "-ec" ||
    typeof command[2] !== "string"
  )
    return [];
  if (command[2].replace(/\$\$/g, "$").replace(/\n$/, "") !== migrationScript) return [];
  const images = new Set();
  const endpoints = new Set();
  for (const service of Object.values(services)) {
    const env = service.environment ?? {};
    if (
      service !== migrate &&
      !(
        "DATABASE_URL" in env ||
        "DATABASE_MIGRATION_URL" in env ||
        "RAKAZO_COMPOSE_RUNTIME_ROLE" in env
      )
    )
      continue;
    if (
      !noOverrides(service) ||
      (service.volumes ?? []).some(
        ({ target }) =>
          typeof target !== "string" ||
          /^(?:\/$|\/(?:app|bin|sbin|lib\w*|usr|etc)(?:\/|$))/.test(target),
      )
    )
      return [];
    const image = service.image;
    if (typeof image !== "string" || !/^[a-zA-Z0-9][a-zA-Z0-9_.:/@-]*$/.test(image)) return [];
    images.add(image);
    for (const key of ["DATABASE_URL", "DATABASE_MIGRATION_URL"]) {
      if (!Object.hasOwn(env, key) || env[key] === "") continue;
      const dsn = connection(env[key]);
      if (!dsn) return [];
      endpoints.add(JSON.stringify([dsn.host, dsn.port, dsn.database]));
    }
  }
  // The migration command cannot prove compatibility with an activation record in a different
  // database. Refuse rather than let a local migration's result justify a foreign runtime.
  return endpoints.size === 1 ? [...images] : [];
}

const imageFormat = "{{json .Config}}";
function compatibleImage(text) {
  try {
    const image = JSON.parse(text);
    return (
      image?.Labels?.["org.rakazo.compose-runtime"] === "1" &&
      JSON.stringify(image.Entrypoint) === '["docker-entrypoint.sh"]'
    );
  } catch {
    return false;
  }
}

module.exports = {
  activationVerdict,
  authorityConfig,
  compatibleImage,
  databaseConnectionCredentials,
  imageFormat,
  probeArgs,
  runtimeImages,
};
const { readFileSync } = require("node:fs");
try {
  const input = readFileSync(0, "utf8");
  switch (process.argv[1]) {
    case "authority": {
      const { state, probe } = authorityConfig(input);
      console.log([state, ...probe].join("\t"));
      break;
    }
    case "images": {
      const images = runtimeImages(input);
      if (images.length === 0) process.exitCode = 1;
      else console.log(images.join("\n"));
      break;
    }
    case "service-image": {
      const service = parseModel(input)?.[process.argv[2]];
      if (typeof service?.image !== "string" || service.build || service.post_start?.length || service.pre_stop?.length)
        process.exitCode = 1;
      else console.log(service.image);
      break;
    }
    case "probe-args": console.log(probeArgs(process.argv[2], process.argv[3]).at(-1)); break;
    case "verdict": console.log(activationVerdict(input)); break;
    case "image": if (!compatibleImage(input)) process.exitCode = 1; break;
    default: process.exitCode = 1;
  }
} catch {
  process.exitCode = 1;
}
RAKAZO_RUNTIME_GUARD_JS
)" "$@"
}

runtime_authority() {
  local merged authority state owner database sql report verdict
  if ! merged=$(guard_compose config --format json 2>/dev/null) ||
    ! authority=$(printf '%s' "$merged" | runtime_guard_js authority 2>/dev/null); then
    printf 'unknown\n'
    return
  fi
  IFS=$'\t' read -r state owner database <<<"$authority"
  if [[ "$state" == legacy && -n "$owner" && -n "$database" ]] &&
    sql=$(runtime_guard_js probe-args "$owner" "$database" </dev/null 2>/dev/null) &&
    report=$(guard_compose exec -T postgres psql -X -w -At -h /var/run/postgresql \
      -U "$owner" -d "$database" -v ON_ERROR_STOP=1 -c "$sql" </dev/null 2>/dev/null && printf '.'); then
    # Preserve trailing newlines when validating the complete probe response.
    verdict=$(printf '%s' "${report%.}" | runtime_guard_js verdict 2>/dev/null) || verdict=unknown
    [[ "$verdict" == unknown ]] || state="$verdict"
  fi
  printf '%s\n' "$state"
}

runtime_selected_images() {
  local merged
  merged=$(guard_compose config --format json 2>/dev/null) || return 1
  printf '%s' "$merged" | runtime_guard_js images 2>/dev/null
}

runtime_migration_path() {
  runtime_selected_images >/dev/null
}

runtime_compatible() {
  local images image inspected
  images=$(runtime_selected_images) || return 1
  [[ -n "$images" ]] || return 1
  while IFS= read -r image; do
    if [[ -n "${1:-}" && "$image" == "$1" ]]; then image="$2"; fi
    inspected=$(guard_docker image inspect --format '{{json .Config}}' "$image" 2>/dev/null) || return 1
    printf '%s' "$inspected" | runtime_guard_js image 2>/dev/null || return 1
  done <<<"$images"
}
# END EMBEDDED RUNTIME GUARD

# Installer-specific adapter: these bindings are reassigned for candidate validation.
guard_env_file="$ENV_FILE"
guard_compose_files=(-f "$COMPOSE_FILE")
guard_compose() {
  docker compose --env-file "$guard_env_file" "${guard_compose_files[@]}" "$@"
}
guard_docker() { docker "$@"; }
runtime_transition_protected=false
require_runtime_aware_compose() {
  local previous="${1:-unknown}" authority
  authority=$(runtime_authority)
  if [[ "$authority" == legacy && ( "$previous" == legacy || "$runtime_existing_setup" == false ) ]]; then
    runtime_transition_protected=false
    return 0
  fi
  runtime_transition_protected=true
  runtime_migration_path || fail "cannot prove the effective migration command and labeled runtime images; refusing protected runtime transition."
}


download() {
  local filename="$1"
  local url="${DOWNLOAD_BASE}/${filename}"

  if [[ "$skip_existing" == true && -e "$filename" ]]; then
    echo "Using local ${filename}"
    return 0
  fi
  if [[ "$offline" == true ]]; then
    fail "--offline cannot download missing ${filename}; copy it into the working directory first."
  fi

  temporary_file=$(mktemp "./${filename}.tmp.XXXXXX")
  if ! curl_download "$url" "$temporary_file"; then
    fail "could not download ${filename} from ${url}. Set HTTP_PROXY/HTTPS_PROXY in the shell or .env (NO_PROXY for localhost), or pre-place the file and use --local / --offline."
  fi
  if [[ "$filename" == "$COMPOSE_FILE" ]]; then
    staged_compose="$temporary_file"
  else
    mv -- "$temporary_file" "$filename"
  fi
  temporary_file=""
}

generated_encryption_key=false
create_env() {
  umask 077

  while IFS= read -r line || [[ -n "$line" ]]; do
    case "$line" in
      "POSTGRES_PASSWORD=")
        printf 'POSTGRES_PASSWORD=%s\n' "$(openssl rand -hex 16)"
        ;;
      "POSTGRES_APP_PASSWORD=")
        printf 'POSTGRES_APP_PASSWORD=%s\n' "$(openssl rand -hex 16)"
        ;;
      "BETTER_AUTH_SECRET=")
        printf 'BETTER_AUTH_SECRET=%s\n' "$(openssl rand -hex 32)"
        ;;
      "ENCRYPTION_KEY=")
        printf 'ENCRYPTION_KEY=%s\n' "$(openssl rand -hex 32)"
        generated_encryption_key=true
        ;;
      "SCREEN_PROXY_SECRET=")
        printf 'SCREEN_PROXY_SECRET=%s\n' "$(openssl rand -hex 32)"
        ;;
      "SANDBOX_SUPERVISOR_TOKEN="|"RAKAZO_UPDATER_TOKEN=")
        printf '%s=%s\n' "${line%%=*}" "$(openssl rand -hex 32)"
        ;;
      *)
        printf '%s\n' "$line"
        ;;
    esac
  done < "$ENV_EXAMPLE" > "$1"
  chmod 600 "$1"
}

# Secrets added after a .env was created. Append them so an upgrade still starts,
# leaving every existing line untouched.
add_missing_secrets() {
  [[ ! -s "$1" || -z "$(tail -c 1 "$1")" ]] || printf '\n' >> "$1"
  printf 'POSTGRES_APP_PASSWORD=%s\n' "$(openssl rand -hex 16)" >> "$1"
}

validate_required_secrets() {
  if ! guard_compose -f - config --environment 2>/dev/null <<'YAML' | awk '
    BEGIN {
      required["POSTGRES_PASSWORD"] = 1
      required["POSTGRES_APP_PASSWORD"] = 1
      required["BETTER_AUTH_SECRET"] = 1
      required["ENCRYPTION_KEY"] = 1
      required["SCREEN_PROXY_SECRET"] = 1
      required["SANDBOX_SUPERVISOR_TOKEN"] = 1
    }
    {
      name = $0
      sub(/=.*/, "", name)
      if (!(name in required)) next
      seen[name]++

      value = $0
      sub(/^[^=]*=/, "", value)
      gsub(/[[:space:]]/, "", value)
      if (value != "") nonempty[name]++
    }
    END {
      for (name in required) {
        if (seen[name] != 1 || nonempty[name] != 1) exit 1
      }
    }
  '
services:
  api:
    environment:
      _RAKAZO_VALIDATE_POSTGRES_PASSWORD: ${POSTGRES_PASSWORD:?Set POSTGRES_PASSWORD in .env}
      _RAKAZO_VALIDATE_POSTGRES_APP_PASSWORD: ${POSTGRES_APP_PASSWORD:?Set POSTGRES_APP_PASSWORD in .env}
      _RAKAZO_VALIDATE_BETTER_AUTH_SECRET: ${BETTER_AUTH_SECRET:?Set BETTER_AUTH_SECRET in .env}
      _RAKAZO_VALIDATE_ENCRYPTION_KEY: ${ENCRYPTION_KEY:?Set ENCRYPTION_KEY in .env}
      _RAKAZO_VALIDATE_SCREEN_PROXY_SECRET: ${SCREEN_PROXY_SECRET:?Set SCREEN_PROXY_SECRET in .env}
      _RAKAZO_VALIDATE_SANDBOX_SUPERVISOR_TOKEN: ${SANDBOX_SUPERVISOR_TOKEN:?Set SANDBOX_SUPERVISOR_TOKEN in .env}
YAML
  then
    fail "set every required secret in .env to a non-empty value."
  fi
}

# The Compose file passes each container only the settings it names. Say which .env settings it
# does not name, such as TELEGRAM_BOT_TOKEN_<NAME>, rather than let an upgrade drop them silently.
warn_unpassed_settings() {
  local key unpassed=""
  while IFS= read -r key; do
    # Deployment tooling consumes these; they are deliberately absent from container environments.
    case "$key" in
      COMPOSE_*|RAKAZO_IMAGE_TAG_PREVIOUS|RAKAZO_COMPUTER_IMAGE_TAG_PREVIOUS) continue ;;
    esac
    grep -qw -e "$key" "$COMPOSE_FILE" ${override_present:+"$OVERRIDE_FILE"} || unpassed+=" $key"
  done < <(sed -nE 's/^[[:space:]]*(export[[:space:]]+)?([A-Za-z_][A-Za-z0-9_]*)=.*/\2/p' "$ENV_FILE" | sort -u)
  [[ -n "$unpassed" ]] || return 0
  echo "Warning: no container receives these .env settings:${unpassed}." >&2
  echo "List them in an override file; see Settings with names you choose in docs/self-host-configuration.md." >&2
}

# Why this host cannot take the restricted-egress firewall rules; empty when it can.
egress_rules_unsupported() {
  local os security
  [[ "$(uname -s)" == Linux ]] || { echo "Docker runs in a VM on this OS"; return; }
  os=$(docker info --format '{{.OperatingSystem}}' 2>/dev/null) || { echo "docker info failed"; return; }
  [[ "$os" != *"Docker Desktop"* ]] || { echo "Docker Desktop keeps its networks in a VM"; return; }
  security=$(docker info --format '{{json .SecurityOptions}}' 2>/dev/null) || security=""
  [[ "$security" != *rootless* ]] || { echo "rootless Docker"; return; }
  command -v iptables >/dev/null 2>&1 || echo "iptables is not installed"
}

# Compose defaults computers to restricted egress, which only works once the host
# rules are in place. Install them where possible; otherwise record open explicitly
# so computers keep working, and say what that leaves reachable.
configure_computer_egress() {
  local reason
  # Compose takes the shell value over .env, so either one is the operator's choice.
  if [[ -n "${SANDBOX_COMPUTER_EGRESS:-}" ]] ||
    grep -Eq '^[[:space:]]*SANDBOX_COMPUTER_EGRESS=' "$ENV_FILE"; then
    return 0
  fi
  reason=$(egress_rules_unsupported)
  if [[ -z "$reason" ]] && ! (trap cleanup EXIT; download "$EGRESS_SCRIPT"); then
    reason="$EGRESS_SCRIPT could not be downloaded"
  fi
  if [[ -z "$reason" ]]; then
    echo "Restricting bot computer egress; installing host firewall rules needs root."
    if bash "./$EGRESS_SCRIPT"; then
      printf '\nSANDBOX_COMPUTER_EGRESS=restricted\n' >>"$ENV_FILE"
      return 0
    fi
    reason="the host firewall rules could not be installed"
  fi
  printf '\nSANDBOX_COMPUTER_EGRESS=open\n' >>"$ENV_FILE"
  echo "Warning: bot computers can reach this host, its LAN and cloud metadata ($reason)." >&2
  echo "See Restricted computer egress in docs/self-host-docker-computers.md." >&2
}

remove_replaced_images() {
  local ref origin origins=" "
  while IFS= read -r ref; do
    origin=$(docker image inspect --format '{{index .Config.Labels "org.opencontainers.image.source"}}' "$ref" 2>/dev/null) || continue
    [[ -n "$origin" && "$origins" != *" ${origin} "* ]] || continue
    origins+="${origin} "
    docker image prune --force --filter "label=org.opencontainers.image.source=${origin}" >/dev/null 2>&1 || true
  done < <(docker compose --env-file "$ENV_FILE" "${compose_files[@]}" config --images 2>/dev/null)
}

runtime_existing_setup=false
runtime_existing_authority=unknown
if [[ -f "$COMPOSE_FILE" && -f "$ENV_FILE" ]]; then
  runtime_existing_setup=true
  guard_env_file="$ENV_FILE"
  guard_compose_files=(-f "$COMPOSE_FILE")
  [[ -f "$OVERRIDE_FILE" ]] && guard_compose_files+=(-f "$OVERRIDE_FILE")
  runtime_existing_authority=$(runtime_authority)
fi

for filename in "${required_files[@]}"; do
  download "$filename"
done

compose_files=(-f "$COMPOSE_FILE")
override_present=""
if [[ -f "$OVERRIDE_FILE" ]]; then
  compose_files+=(-f "$OVERRIDE_FILE")
  override_present=1
  echo "Using ${OVERRIDE_FILE}."
fi
guard_compose_files=("${compose_files[@]}")
if [[ -n "$staged_compose" ]]; then guard_compose_files[1]="$staged_compose"; fi
guard_env_file="$ENV_FILE"

if [[ -e "$ENV_FILE" ]]; then
  echo "Keeping existing .env."
  if ! grep -Eq '^POSTGRES_APP_PASSWORD=[^[:space:]]' "$ENV_FILE"; then
    staged_env=$(mktemp "./${ENV_FILE}.tmp.XXXXXX")
    cp -- "$ENV_FILE" "$staged_env"
    add_missing_secrets "$staged_env"
    guard_env_file="$staged_env"
  fi
else
  staged_env=$(mktemp "./${ENV_FILE}.tmp.XXXXXX")
  create_env "$staged_env"
  guard_env_file="$staged_env"
fi

require_runtime_aware_compose "$runtime_existing_authority"
validate_required_secrets

publish_install_files() {
  if [[ -n "$staged_compose" ]]; then
    mv -- "$staged_compose" "$COMPOSE_FILE"
    staged_compose=""
  fi
  if [[ -n "$staged_env" ]]; then
    if [[ -e "$ENV_FILE" ]]; then
      mv -- "$staged_env" "$ENV_FILE"
      echo "Added POSTGRES_APP_PASSWORD to .env."
    else
      mv -- "$staged_env" "$ENV_FILE"
      echo "Created .env with random secrets."
      if [[ "$generated_encryption_key" == true ]]; then
        echo "Back up ENCRYPTION_KEY from ${PWD}/${ENV_FILE}. Encrypted content cannot be recovered without it."
      fi
    fi
    staged_env=""
  fi
  guard_compose_files=("${compose_files[@]}")
  guard_env_file="$ENV_FILE"
  warn_unpassed_settings
}

if [[ "$prepare_only" == true ]]; then
  if [[ "$runtime_existing_setup" == true && "$runtime_transition_protected" == true &&
    ( -n "$staged_compose" || -n "$staged_env" ) ]] && ! runtime_compatible; then
    fail "selected images are not proven compatible; existing files were not changed."
  fi
  publish_install_files
  echo "Rakazo files are ready. Edit .env, then run: bash install-images.sh"
  exit 0
fi

prepare_proxy_env
if [[ "$pull_never" == true ]]; then
  echo "Skipping image pull (--pull-never / --offline); images must already be on this Docker host."
else
  if ! guard_compose pull >/dev/null 2>&1; then
    fail "could not pull images. Shell HTTP_PROXY often does not reach the Docker daemon. Configure daemon proxy/registry-mirrors, set image env vars to a reachable registry, or preload images then compose up with --pull never."
  fi
fi
if [[ "$runtime_transition_protected" == true ]] && ! runtime_compatible; then
  fail "the effective migration image is not labeled compatible; refusing runtime transition before startup."
fi
# `--wait` without --wait-timeout can hang on one-shot services (Compose < 2.7)
# or never return if a healthcheck stays red (Compose < 2.17). Prefer both flags.
compose_up_help=$(docker compose up --help 2>/dev/null || true)
up_pull_args=()
if [[ "$pull_never" == true || "$runtime_transition_protected" == true ]]; then
  if grep -q -- '--pull' <<<"$compose_up_help"; then
    up_pull_args=(--pull never)
  elif [[ "$runtime_transition_protected" == true ]]; then
    fail "Compose cannot enforce pull-never for the proven images."
  else
    echo "cannot enforce pull-never on this Compose version; startup fails if an image is missing locally" >&2
  fi
fi
if [[ "$runtime_transition_protected" == true ]]; then
  up_pull_args+=(--no-build)
fi
publish_install_files
configure_computer_egress
# bash 3.2 + set -u: "${arr[@]}" aborts when arr is empty.
if grep -q -- '--wait-timeout' <<<"$compose_up_help"; then
  echo "Waiting for healthy services."
  docker compose --env-file "$ENV_FILE" "${compose_files[@]}" up -d ${up_pull_args[@]+"${up_pull_args[@]}"} --wait --wait-timeout 300
else
  docker compose --env-file "$ENV_FILE" "${compose_files[@]}" up -d ${up_pull_args[@]+"${up_pull_args[@]}"}
fi
remove_replaced_images

echo "Rakazo is starting at http://127.0.0.1:5173"
