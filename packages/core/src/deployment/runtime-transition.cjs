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
