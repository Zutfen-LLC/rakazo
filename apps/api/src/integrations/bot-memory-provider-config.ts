import { randomUUID } from "node:crypto";
import {
  assertMemoryProviderSettings,
  classifyMemoryProviderSettings,
  loadMemoryProviderCredentials,
  MemoryProviderPrivateEndpointRequiredError,
  memoryProviderCredentialTarget,
  memoryProviderDescriptors,
  memoryProviderPrincipalBinding,
  memoryProviderRequiresPrivateEndpoint,
  prepareMemoryProviderConnection,
  toStringRecord,
} from "@rakazo/adapters";
import type { Actor } from "@rakazo/contracts";
import { ClientError } from "@rakazo/core";
import type { PrismaClient } from "@rakazo/db";
import {
  IsolationError,
  isUniqueViolation,
  Prisma,
  requireSpaceOwner,
  withTransactionRetry,
} from "@rakazo/db";
import { getLogger } from "@rakazo/logging";
import type { MemoryProviderConfigDeps } from "./memory-provider-config.js";

type ConfigDb = Pick<PrismaClient, "bot" | "botMemoryConnection" | "spaceMember">;
type BotMemorySelection = { botId: string; revision: string | null } & (
  | { mode: "INHERIT" | "DISABLED" }
  | {
      mode: "CUSTOM";
      provider: string;
      settings: Record<string, string>;
      credentials: Record<string, string>;
      defaultMemoryScope: "isolated" | "shared";
    }
);

async function authorize(db: ConfigDb, actor: Actor, botId: string) {
  await requireSpaceOwner(db, actor);
  const bot = await db.bot.findFirst({
    where: { id: botId, spaceId: actor.spaceId, archivedAt: null },
    select: { id: true },
  });
  if (!bot) throw new IsolationError();
  return { botId_spaceId: { botId, spaceId: actor.spaceId } };
}

function safeSettings(provider: string, values: Record<string, string>) {
  const descriptor = memoryProviderDescriptors().find((entry) => entry.id === provider);
  return Object.fromEntries(
    (descriptor?.fields ?? []).flatMap((field) =>
      field.kind !== "secret" && Object.hasOwn(values, field.key)
        ? [[field.key, values[field.key]!]]
        : [],
    ),
  );
}

function toPublicConfig(row: Awaited<ReturnType<ConfigDb["botMemoryConnection"]["findUnique"]>>) {
  const mode: BotMemorySelection["mode"] =
    row?.mode === "CUSTOM" ? "CUSTOM" : row?.mode === "DISABLED" ? "DISABLED" : "INHERIT";
  return {
    mode,
    revision: row?.revision ?? null,
    provider: mode === "CUSTOM" ? (row?.provider ?? null) : null,
    settings:
      mode === "CUSTOM" && row?.provider
        ? safeSettings(row.provider, toStringRecord(row.settings))
        : {},
    defaultMemoryScope:
      row?.defaultMemoryScope === "shared" ? ("shared" as const) : ("isolated" as const),
    configured: mode === "CUSTOM" && Boolean(row?.provider && row.secretId),
  };
}

export async function readBotMemoryProviderConfig(db: ConfigDb, actor: Actor, botId: string) {
  const where = await authorize(db, actor, botId);
  return toPublicConfig(await db.botMemoryConnection.findUnique({ where }));
}

interface BotMemoryProviderConfigDeps extends MemoryProviderConfigDeps {
  botMemoryActivationReady?: (db: Pick<PrismaClient, "$queryRaw">) => Promise<boolean>;
}

export async function databaseActivationReady(
  db: Pick<PrismaClient, "$queryRaw">,
): Promise<boolean> {
  // Read database-owner defaults, not per-session settings that a login can set for itself.
  const rows = await db.$queryRaw<Array<{ ready: boolean }>>`
    WITH deployment AS (
      SELECT
        max(split_part(setting, '=', 2)) FILTER
          (WHERE split_part(setting, '=', 1) = 'rakazo.bot_memory_runtime_role') AS runtime,
        max(split_part(setting, '=', 2)) FILTER
          (WHERE split_part(setting, '=', 1) = 'rakazo.bot_memory_legacy_roles') AS legacy
      FROM pg_catalog.pg_db_role_setting defaults
      JOIN pg_catalog.pg_database database ON database.oid = defaults.setdatabase
      CROSS JOIN LATERAL unnest(defaults.setconfig) entry(setting)
      WHERE defaults.setrole = 0 AND database.datname = current_database()
    ), retired AS (
      SELECT trim(raw) AS login
      FROM deployment, unnest(string_to_array(legacy, ',')) role(raw)
    )
    SELECT coalesce(
      deployment.runtime = session_user::text
      AND EXISTS (SELECT 1 FROM retired)
      AND EXISTS (
        SELECT 1 FROM pg_catalog.pg_roles
        WHERE rolname = session_user AND rolcanlogin
          AND NOT rolsuper AND NOT rolbypassrls AND NOT rolcreaterole
      )
      AND NOT EXISTS (
        SELECT 1 FROM retired
        LEFT JOIN pg_catalog.pg_roles role ON role.rolname = retired.login
        WHERE role.oid IS NULL OR role.rolcanlogin
          OR EXISTS (SELECT 1 FROM pg_catalog.pg_stat_activity activity WHERE activity.usesysid = role.oid)
      ), false
    ) AS ready FROM deployment
  `;
  return rows[0]?.ready === true;
}

async function requireActivation(
  deps: BotMemoryProviderConfigDeps,
  db: Pick<PrismaClient, "$queryRaw">,
) {
  if (!(await (deps.botMemoryActivationReady ?? databaseActivationReady)(db))) {
    throw new ClientError(
      "CONFLICT",
      "Bot memory connections are not enabled for this deployment.",
    );
  }
}

function checkRevision(actual: string | null | undefined, expected: string | null) {
  if ((actual ?? null) !== expected) {
    throw new ClientError("CONFLICT", "The memory connection changed. Open its settings again.");
  }
}

async function prepareBotConnection(
  deps: BotMemoryProviderConfigDeps,
  actor: Actor,
  input: Extract<BotMemorySelection, { mode: "CUSTOM" }>,
  existing: {
    provider: string | null;
    settings: unknown;
    secret: { id: string; ciphertext: string; kind: string; spaceId: string | null } | null;
  } | null,
) {
  try {
    const descriptor = memoryProviderDescriptors().find((entry) => entry.id === input.provider);
    if (!descriptor) throw new ClientError("BAD_REQUEST", "Unknown memory provider.");
    const settings = safeSettings(input.provider, input.settings);
    const secretFields = new Set(
      descriptor.fields.filter((field) => field.kind === "secret").map((field) => field.key),
    );
    const entered = Object.fromEntries(
      Object.entries(input.credentials).filter(
        ([key, value]) => secretFields.has(key) && value.length > 0,
      ),
    );
    assertMemoryProviderSettings(input.provider, settings);
    const classified = await (deps.classifySettings ?? classifyMemoryProviderSettings)(
      input.provider,
      settings,
    );
    const allowPrivateEndpoint = deps.env?.mcpAllowPrivateEndpoint === true;
    if (
      !allowPrivateEndpoint &&
      memoryProviderRequiresPrivateEndpoint(input.provider, classified)
    ) {
      throw new ClientError(
        "FORBIDDEN",
        "This deployment does not allow private memory endpoints.",
      );
    }
    const secret = existing?.secret;
    const sameTarget =
      existing?.provider === input.provider &&
      memoryProviderCredentialTarget(input.provider, toStringRecord(existing.settings)) ===
        memoryProviderCredentialTarget(input.provider, classified);
    const reusable =
      sameTarget && secret?.spaceId === actor.spaceId && secret.kind === "bot-memory-provider";
    const reuse = reusable && Object.keys(entered).length === 0;
    let credentials = entered;
    if (reuse) {
      credentials = await loadMemoryProviderCredentials(deps.secrets, input.provider, secret);
    }
    const prepared = await (deps.prepareConnection ?? prepareMemoryProviderConnection)({
      provider: input.provider,
      settings: classified,
      credentials,
      allowPrivateEndpoint,
    });
    if (
      !allowPrivateEndpoint &&
      memoryProviderRequiresPrivateEndpoint(prepared.provider, prepared.settings)
    ) {
      throw new ClientError(
        "FORBIDDEN",
        "This deployment does not allow private memory endpoints.",
      );
    }
    const principalBinding = memoryProviderPrincipalBinding(prepared.provider, prepared.settings);
    const unchanged =
      reuse &&
      Object.keys(prepared.credentials).length === Object.keys(credentials).length &&
      Object.entries(credentials).every(([key, value]) => prepared.credentials[key] === value);
    return { ...prepared, principalBinding, reusedSecretId: unchanged ? secret.id : undefined };
  } catch (error) {
    if (error instanceof ClientError) throw error;
    if (error instanceof MemoryProviderPrivateEndpointRequiredError) {
      throw new ClientError(
        "FORBIDDEN",
        "This deployment does not allow private memory endpoints.",
      );
    }
    throw new ClientError("BAD_REQUEST", "Memory provider connection failed.");
  }
}

export async function saveBotMemoryProviderConfig(
  deps: BotMemoryProviderConfigDeps,
  actor: Actor,
  input: BotMemorySelection,
) {
  const where = await authorize(deps.prisma, actor, input.botId);
  await requireActivation(deps, deps.prisma);
  const existing = await deps.prisma.botMemoryConnection.findUnique({
    where,
    include: { secret: true },
  });
  checkRevision(existing?.revision, input.revision);
  const operationId = "bot-memory-provider-config";
  const prepared =
    input.mode === "CUSTOM"
      ? await deps.prisma.$transaction(
          async (tx) => {
            await authorize(tx, actor, input.botId);
            const [locked] = await tx.$queryRaw<Array<{ id: string }>>`
      SELECT id FROM bots WHERE id = ${input.botId} AND "spaceId" = ${actor.spaceId} FOR SHARE
    `;
            if (!locked) throw new IsolationError();
            const current = await tx.botMemoryConnection.findUnique({
              where,
              include: { secret: true },
            });
            checkRevision(current?.revision, input.revision);
            if (
              current?.secretId !== existing?.secretId ||
              current?.secret?.ciphertext !== existing?.secret?.ciphertext
            ) {
              throw new ClientError(
                "CONFLICT",
                "The memory credential changed. Open its settings again.",
              );
            }
            if (
              current?.secret?.kind === "bot-memory-provider" &&
              current.secret.spaceId === actor.spaceId
            ) {
              const [secret] = await tx.$queryRaw<Array<{ ciphertext: string }>>`
        SELECT ciphertext FROM secrets WHERE id = ${current.secretId} AND "spaceId" = ${actor.spaceId}
          AND kind = 'bot-memory-provider' AND "memoryCleanupUntil" IS NULL FOR SHARE
      `;
              if (!secret || secret.ciphertext !== current.secret.ciphertext) {
                throw new ClientError(
                  "CONFLICT",
                  "The memory credential changed. Open its settings again.",
                );
              }
            }
            return prepareBotConnection(deps, actor, input, current);
          },
          { timeout: 45_000 },
        )
      : null;
  const stored =
    prepared && !prepared.reusedSecretId
      ? await deps.secrets.put(JSON.stringify(prepared.credentials), {
          operationId,
          traceId: operationId,
          spaceId: actor.spaceId,
          userId: actor.userId,
          botId: input.botId,
          signal: new AbortController().signal,
        })
      : null;
  const selectedSecretId = stored?.id ?? prepared?.reusedSecretId ?? null;
  async function removeRemote(secret: { id: string; ciphertext: string }) {
    try {
      await deps.secrets.delete(secret.ciphertext, secret.id);
    } catch {
      getLogger().warn("Bot memory provider secret could not be removed");
    }
  }
  let committed: {
    row: Parameters<typeof toPublicConfig>[0];
    replaced: { id: string; ciphertext: string } | null;
  };
  try {
    committed = await withTransactionRetry(() =>
      deps.prisma.$transaction(
        async (tx) => {
          await authorize(tx, actor, input.botId);
          await tx.$queryRaw`SELECT id FROM bots WHERE id = ${input.botId} AND "spaceId" = ${actor.spaceId} FOR NO KEY UPDATE`;
          await requireActivation(deps, tx);
          const current = await tx.botMemoryConnection.findUnique({
            where,
            include: { secret: true },
          });
          checkRevision(current?.revision, input.revision);
          if (
            current?.secretId !== existing?.secretId ||
            current?.secret?.ciphertext !== existing?.secret?.ciphertext
          ) {
            throw new ClientError(
              "CONFLICT",
              "The memory credential changed. Open its settings again.",
            );
          }
          if (
            prepared?.principalBinding &&
            current?.principalBinding &&
            current.principalBinding !== prepared.principalBinding
          ) {
            throw new ClientError(
              "CONFLICT",
              "The credential does not belong to this bot's bound principal.",
            );
          }
          if (stored) {
            await tx.secret.create({
              data: {
                id: stored.id,
                kind: "bot-memory-provider",
                ciphertext: stored.ciphertext,
                userId: actor.userId,
                spaceId: actor.spaceId,
              },
            });
          }
          const values = {
            mode: input.mode,
            revision: randomUUID(),
            provider: prepared?.provider ?? null,
            settings: prepared?.settings ?? Prisma.DbNull,
            // Keep the reservation across disconnect, inheritance and provider changes.
            ...(prepared?.principalBinding ? { principalBinding: prepared.principalBinding } : {}),
            secretId: selectedSecretId,
            defaultMemoryScope: input.mode === "CUSTOM" ? input.defaultMemoryScope : "isolated",
          };
          const row = await tx.botMemoryConnection.upsert({
            where,
            create: { ...where.botId_spaceId, ...values },
            update: values,
          });
          const old = current?.secret;
          const replaced =
            old?.kind === "bot-memory-provider" &&
            old.spaceId === actor.spaceId &&
            old.id !== selectedSecretId
              ? old
              : null;
          if (replaced)
            await tx.secret.deleteMany({
              where: { id: replaced.id, spaceId: actor.spaceId, kind: "bot-memory-provider" },
            });
          return { row, replaced };
        },
        { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
      ),
    );
  } catch (error) {
    if (stored) await removeRemote(stored);
    if (prepared?.principalBinding && isUniqueViolation(error)) {
      throw new ClientError(
        "CONFLICT",
        "The memory principal is already bound or the connection changed.",
      );
    }
    throw error;
  }
  if (committed.replaced) await removeRemote(committed.replaced);
  return toPublicConfig(committed.row);
}
