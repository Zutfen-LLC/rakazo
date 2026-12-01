import { Client } from "pg";
import type { PrismaClient } from "../generated/prisma/client.js";
import { Prisma } from "../generated/prisma/client.js";

// Read only owner-written catalog settings. Session, connection and role-wide
// GUCs are not deployment attestations. NULL requests the actual session login.
const activationSql = (runtime: string | null) => Prisma.sql`
  WITH request AS (SELECT ${runtime}::text AS login), deployment AS (
    SELECT
      max(split_part(setting, '=', 2)) FILTER (WHERE defaults.setrole = 0
        AND split_part(setting, '=', 1) = 'rakazo.bot_memory_runtime_role') AS cutover,
      max(split_part(setting, '=', 2)) FILTER (WHERE defaults.setrole = 0
        AND split_part(setting, '=', 1) = 'rakazo.bot_memory_legacy_roles') AS legacy,
      max(split_part(setting, '=', 2)) FILTER (WHERE defaults.setrole = grants.oid
        AND split_part(setting, '=', 1) = 'rakazo.bot_memory_fresh_runtime_role') AS fresh
    FROM pg_catalog.pg_database db
    JOIN pg_catalog.pg_db_role_setting defaults ON defaults.setdatabase = db.oid
    CROSS JOIN LATERAL unnest(defaults.setconfig) entry(setting)
    LEFT JOIN pg_catalog.pg_roles grants ON grants.rolname = 'rakazo_app'
    WHERE db.datname = current_database()
  ), retired AS (
    SELECT trim(raw) AS login FROM deployment, unnest(string_to_array(legacy, ',')) role(raw)
  )
  SELECT fresh IS NOT NULL OR cutover IS NOT NULL OR legacy IS NOT NULL AS attested,
    CASE
      WHEN fresh IS NULL AND (cutover IS NULL OR NOT EXISTS (SELECT 1 FROM retired))
        THEN 'cutover-required'
      WHEN fresh IS NOT NULL AND (fresh <> 'rakazo_runtime' OR cutover IS NOT NULL OR legacy IS NOT NULL)
        THEN 'conflicting-attestation'
      WHEN coalesce(fresh, cutover) IS DISTINCT FROM coalesce(request.login, session_user::text)
        THEN 'wrong-runtime'
      WHEN fresh IS NOT NULL AND (grants.oid IS NULL OR grants.rolcanlogin OR grants.rolsuper
        OR grants.rolbypassrls OR grants.rolcreatedb OR grants.rolcreaterole OR grants.rolreplication
        OR EXISTS (SELECT 1 FROM pg_catalog.pg_stat_activity WHERE usesysid = grants.oid))
        THEN 'unsafe-grants-role'
      WHEN EXISTS (
        SELECT 1 FROM retired LEFT JOIN pg_catalog.pg_roles role ON role.rolname = retired.login
        WHERE role.oid IS NULL OR role.rolcanlogin
          OR EXISTS (SELECT 1 FROM pg_catalog.pg_stat_activity WHERE usesysid = role.oid)
      ) THEN 'legacy-not-retired'
      WHEN runtime.oid IS NULL THEN 'runtime-missing'
      WHEN NOT runtime.rolcanlogin OR runtime.rolsuper OR runtime.rolbypassrls OR runtime.rolcreaterole
        OR (fresh IS NOT NULL AND (runtime.rolcreatedb OR runtime.rolreplication
          OR NOT pg_catalog.pg_has_role(runtime.oid, grants.oid, 'USAGE')
          OR pg_catalog.pg_has_role(runtime.oid, db.datdba, 'MEMBER')))
        THEN 'unsafe-runtime'
      ELSE 'ready'
    END AS status
  FROM deployment CROSS JOIN request
  JOIN pg_catalog.pg_database db ON db.datname = current_database()
  LEFT JOIN pg_catalog.pg_roles grants ON grants.rolname = 'rakazo_app'
  LEFT JOIN pg_catalog.pg_roles runtime ON runtime.rolname = coalesce(request.login, session_user::text)
`;

const instructions = {
  ready: "ready",
  "cutover-required": "No activation record. On an existing database, follow the operator cutover.",
  "conflicting-attestation":
    "Database activation records conflict. Review the installation provenance.",
  "wrong-runtime":
    "The app login differs from the database's designated runtime. Check the Compose runtime setting.",
  "unsafe-grants-role":
    "The fresh-install grants role is not grants-only or has open sessions. Inspect role custody.",
  "legacy-not-retired":
    "A declared legacy role is missing, still has LOGIN, or has open sessions. Verify retirement and the fleet inventory.",
  "runtime-missing":
    "The designated runtime role does not exist. Run the supported migration command.",
  "unsafe-runtime":
    "The designated runtime role is not an eligible least-privilege login. Check its attributes and grants.",
} as const;

type ActivationStatus = keyof typeof instructions;
type ActivationRow = { attested: boolean; status: ActivationStatus };

export async function botMemoryActivationStatus(db: Pick<PrismaClient, "$queryRaw">) {
  const [row] = await db.$queryRaw<ActivationRow[]>(activationSql(null));
  return row?.status ?? "cutover-required";
}

export function botMemoryActivationMessage(status: ActivationStatus) {
  return status === "ready"
    ? instructions.ready
    : `${instructions[status]} See docs/memory-lifecycle.md#activation-and-code-rollback.`;
}

/** Check before migration/queue DDL and again before provisioning role credentials. */
export async function assertBotMemoryRuntime(
  owner: Client,
  runtimeUrl: string,
  composeRuntime?: string,
) {
  const target = new URL(runtimeUrl);
  const login = decodeURIComponent(target.username);
  if (composeRuntime !== undefined && !/^[a-z_][a-z0-9_]{0,62}$/.test(composeRuntime)) {
    throw new Error("POSTGRES_APP_USER must be a lower-case SQL login name.");
  }
  if (composeRuntime !== undefined && login !== composeRuntime) {
    throw new Error("The Compose runtime setting does not match DATABASE_URL.");
  }
  const sql = activationSql(login);
  const {
    rows: [row],
  } = await owner.query<ActivationRow>(sql.text, sql.values);
  const requiresAttestation = composeRuntime !== undefined && composeRuntime !== "rakazo_app";
  if (!row?.attested && !requiresAttestation) return false;
  const status = row?.status ?? "cutover-required";
  // A first deployment may create the designated role. A NOLOGIN role, by
  // contrast, can have been explicitly retired and must not be resurrected.
  if (status !== "ready" && status !== "runtime-missing") {
    throw new Error(botMemoryActivationMessage(status));
  }
  if (!target.password)
    throw new Error("The designated runtime requires a password in DATABASE_URL.");
  return true;
}

export async function checkBotMemoryRuntimeBeforeMigration(
  ownerUrl: string,
  runtimeUrl: string,
  composeRuntime?: string,
) {
  const owner = new Client({ connectionString: ownerUrl });
  await owner.connect();
  try {
    if (await assertBotMemoryRuntime(owner, runtimeUrl, composeRuntime)) {
      const runtime = new URL(runtimeUrl);
      const migration = new URL(ownerUrl);
      if (decodeURIComponent(runtime.password) === decodeURIComponent(migration.password)) {
        throw new Error("Use different runtime and migration database passwords.");
      }
    }
  } finally {
    await owner.end();
  }
}
