import { readFile } from "node:fs/promises";
import type { ComposeInvocation, ComposeTarget } from "@rakazo/core";
import { composeConfigArgv, composeServiceRunArgv } from "@rakazo/core";
import type { UpdaterCommandRunner } from "./index.js";
import { readEnvAssignment } from "./updater-logic.js";

/**
 * The compatibility marker the runtime-aware migration entrypoint carries. A Compose file
 * without it cannot run the designated database runtime, so updates and rollbacks onto such a
 * file must be refused while the deployment uses that runtime.
 */
export const RUNTIME_AWARE_COMPOSE_MARKER = "exec pnpm db:deploy:compose-runtime";

/**
 * Runs inside the deployment's own migrate image through `docker compose run`, so Compose
 * resolves the effective merged runtime configuration — the base file's interpolation and any
 * overlay DSN override — into the probe's environment. It reports the runtime login the
 * deployment actually uses, the Compose runtime role, and the database's owner-written
 * activation record. It never prints a DSN or a password, only login names and the verdict.
 */
const ACTIVATION_PROBE_SCRIPT = [
  "const { createRequire } = require('module');",
  "const req = createRequire('/app/packages/db/package.json');",
  "const { Client } = req('pg');",
  "const role = process.env.RAKAZO_COMPOSE_RUNTIME_ROLE || 'unset';",
  "let login = 'unset';",
  "try { login = new URL(process.env.DATABASE_URL || '').username || 'unset'; }",
  "catch { if (process.env.DATABASE_URL) login = 'unreadable'; }",
  "let migration = 'unset';",
  "try { migration = new URL(process.env.DATABASE_MIGRATION_URL || '').username || 'unset'; }",
  "catch { if (process.env.DATABASE_MIGRATION_URL) migration = 'unreadable'; }",
  "const report = (activation) =>",
  "  console.log('login=' + login + ' migration=' + migration + ' role=' + role + ' activation=' + activation);",
  "const urls = [process.env.DATABASE_MIGRATION_URL, process.env.DATABASE_URL]",
  "  .filter((url) => /^postgres(ql)?:\\/\\//.test(url || ''));",
  "(async () => {",
  "  for (const url of urls) {",
  "    const client = new Client({",
  "      connectionString: url,",
  "      connectionTimeoutMillis: 5000,",
  "      statement_timeout: 5000,",
  "    });",
  "    try {",
  "      await client.connect();",
  "      const result = await client.query(",
  "        'SELECT EXISTS (SELECT 1 FROM pg_catalog.pg_db_role_setting s' +",
  "          ' JOIN pg_catalog.pg_database d ON d.oid = s.setdatabase' +",
  "          ' WHERE d.datname = current_database() AND s.setrole = 0 AND EXISTS (' +",
  "            'SELECT 1 FROM unnest(s.setconfig) e' +",
  "            ' WHERE split_part(e, chr(61), 1) = ANY ($1))) AS attested',",
  "        [['rakazo.bot_memory_fresh_runtime_role',",
  "          'rakazo.bot_memory_runtime_role',",
  "          'rakazo.bot_memory_legacy_roles']],",
  "      );",
  "      await client.end();",
  "      report(result.rows[0].attested ? 'activated' : 'legacy');",
  "      process.exit(0);",
  "    } catch {",
  "      // Closing an already-failing connection cannot change the verdict: the next URL or",
  "      // the unreachable report carries the failure, and this probe process exits either way.",
  "      try {",
  "        await client.end();",
  "      } catch {",
  "        // The connection is already failing; this cleanup is best effort.",
  "      }",
  "    }",
  "  }",
  "  report('unreachable');",
  "})();",
].join("\n");

export interface RuntimeAuthorityReport {
  login: string;
  migration: string;
  role: string;
  activation: "activated" | "legacy" | "unreachable" | "unknown";
}

export interface RuntimeAuthority {
  /**
   * Whether this deployment must keep runtime-aware Compose files and binaries: refusing an
   * incompatible transition before the designated credential reaches an old binary.
   */
  designated: boolean;
  report: RuntimeAuthorityReport;
}

const parseReport = (stdout: string): RuntimeAuthorityReport => {
  const line = stdout.trim().split("\n").pop() ?? "";
  const login = /^login=([^ ]*)/.exec(line)?.[1];
  const migration = /(?:^| )migration=([^ ]*)/.exec(line)?.[1];
  const role = /(?:^| )role=([^ ]*)/.exec(line)?.[1];
  const activation = /(?:^| )activation=(activated|legacy|unreachable)/.exec(line)?.[1];
  return {
    login: login ?? "unknown",
    migration: migration ?? "unknown",
    role: role ?? "unknown",
    activation: (activation as RuntimeAuthorityReport["activation"]) ?? "unknown",
  };
};

/** The probe invocation, exported for tests and for the refusal diagnostics. */
export function activationProbeArgv(target: ComposeTarget): ComposeInvocation {
  return composeServiceRunArgv(target, "migrate", ["node", "-e", ACTIVATION_PROBE_SCRIPT]);
}

/**
 * Derives the deployment's runtime authority from its authoritative state rather than from a
 * raw POSTGRES_APP_USER assignment: the effective merged runtime configuration the probe's
 * Compose environment reports, and the database's owner-written activation record. The guard
 * fails closed for an override-based deployment whose database cannot be reached, and — when
 * the probe cannot run at all — falls back to the merged configuration's effective DSN login,
 * so a failed probe can never be mistaken for a legacy answer. It stays open for a legacy
 * deployment (legacy login, legacy record, or a database that simply is not activated), so
 * ordinary legacy upgrades keep working.
 */
export async function resolveRuntimeAuthority(
  envText: string,
  run: UpdaterCommandRunner,
  target: ComposeTarget,
  cwd: string,
): Promise<RuntimeAuthority> {
  const raw = readEnvAssignment(envText, "POSTGRES_APP_USER");
  if (raw && raw !== "rakazo_app") {
    return {
      designated: true,
      report: { login: "unknown", migration: "unknown", role: raw, activation: "unknown" },
    };
  }
  // The migration DSN legitimately names the database owner (POSTGRES_USER, rakazo by
  // default). Any other non-legacy login there is the designated credential in the migration
  // path — an old migration could use it to reopen a retired login — so it designates too.
  // An empty assignment is unset for Compose's ${POSTGRES_USER:-rakazo} interpolation.
  const ownerLogin = readEnvAssignment(envText, "POSTGRES_USER") || "rakazo";
  const isNonLegacyLogin = (login: string): boolean =>
    login !== "unknown" &&
    login !== "unset" &&
    login !== "unreadable" &&
    login !== "rakazo_app";
  // The runtime DSN never legitimately names the owner: the deployment's own login is a
  // migrated role, and an operator putting the owner login in the runtime DSN has already
  // left the supported configuration — failing closed there cannot be laundered by naming
  // the runtime login in POSTGRES_USER.
  const isDesignatedRuntimeLogin = isNonLegacyLogin;
  const isDesignatedMigrationLogin = (login: string): boolean =>
    isNonLegacyLogin(login) && login !== ownerLogin;
  let report: RuntimeAuthorityReport = {
    login: "unknown",
    migration: "unknown",
    role: "unknown",
    activation: "unknown",
  };
  let answered = false;
  try {
    const probe = await run("docker", activationProbeArgv(target).args, {
      cwd,
      timeoutMs: 60_000,
    });
    if (probe.ok) {
      const parsed = parseReport(probe.stdout);
      // The probe answers as one line; a verdict is only present when the activation state is.
      // A partial output (a login without a verdict) is not an answer, so the fallback runs.
      if (parsed.activation !== "unknown") {
        report = parsed;
        answered = true;
      }
    }
  } catch {
    // The probe command itself failing is not a legacy answer; the fallback below decides.
  }
  if (!answered) {
    // The probe could not run — a Compose CLI that rejects the run flags, a missing image, a
    // stopped engine — and that state cannot be told apart from "legacy" by the probe alone.
    // Derive the effective login and runtime role from the merged configuration, which needs
    // no containers, and treat it like an unreachable database: fail closed unless the login
    // is provably legacy.
    const merged = await mergedConfigurationAuthority(run, target, cwd);
    if (merged) {
      report = {
        login: merged.login ?? "unknown",
        migration: merged.migration ?? "unknown",
        role: merged.role ?? "unknown",
        activation: "unreachable",
      };
    }
  }
  const designated =
    (report.role !== "unknown" && report.role !== "unset" && report.role !== "rakazo_app") ||
    report.activation === "activated" ||
    (report.activation === "unreachable" && isDesignatedRuntimeLogin(report.login)) ||
    (report.activation === "unreachable" && isDesignatedMigrationLogin(report.migration));
  return { designated, report };
}

/**
 * The effective runtime login, migration login, and Compose runtime role the deployment's
 * merged configuration would use, read through `docker compose config`: no containers and no
 * database are needed, so it answers exactly when the in-container probe cannot run. The logins
 * mirror the probe's own semantics — the usernames of the runtime DATABASE_URL and the
 * migration DSN — and are taken from any service, so a renamed or absent migrate service
 * cannot hide them. The configuration output carries the interpolated password; it is
 * captured here and never logged or returned.
 */
async function mergedConfigurationAuthority(
  run: UpdaterCommandRunner,
  target: ComposeTarget,
  cwd: string,
): Promise<{ login: string | null; migration: string | null; role: string | null } | null> {
  try {
    const config = await run("docker", composeConfigArgv(target).args, { cwd, timeoutMs: 30_000 });
    if (!config.ok) return null;
    const parsed = JSON.parse(config.stdout) as {
      services?: Record<string, { environment?: Record<string, string> }>;
    };
    let login: string | null = null;
    let migration: string | null = null;
    let role: string | null = null;
    const dsnLogin = (dsn: string): string | null =>
      /^postgres(?:ql)?:\/\//.test(dsn)
        ? (/^postgres(?:ql)?:\/\/([^:@/\s]+)[:@/\s]/.exec(dsn)?.[1] ?? null)
        : null;
    for (const environment of Object.values(parsed.services ?? {})) {
      const values = environment.environment ?? {};
      // Any service running a non-legacy login designates the runtime; a legacy login on some
      // services must not mask a designated one on the rest.
      const runtimeLogin = dsnLogin(values.DATABASE_URL ?? "");
      if (runtimeLogin && runtimeLogin !== "rakazo_app") login = runtimeLogin;
      const migrationLogin = dsnLogin(values.DATABASE_MIGRATION_URL ?? "");
      if (migrationLogin && migrationLogin !== "rakazo_app") migration = migrationLogin;
      const declaredRole = values.RAKAZO_COMPOSE_RUNTIME_ROLE ?? null;
      if (declaredRole && declaredRole !== "rakazo_app") role = declaredRole;
    }
    return { login, migration, role };
  } catch {
    // Compose itself being unavailable leaves the login unknown: nothing can be rolled out
    // without Compose, so the update fails on its own later steps either way.
    return null;
  }
}

/**
 * Whether the deployment's Compose files carry the runtime-aware migration entrypoint, given
 * the resolved designation. Called after the git steps as well, so a checkout that just moved
 * to an older revision is re-checked against the bytes it now has.
 */
export async function composeFilesSupportRuntime(
  composeFiles: readonly string[],
  designated: boolean,
): Promise<boolean> {
  if (!designated) return true;
  for (const file of composeFiles) {
    const source = await readFile(file, "utf8");
    if (source.includes(RUNTIME_AWARE_COMPOSE_MARKER)) return true;
  }
  return false;
}
