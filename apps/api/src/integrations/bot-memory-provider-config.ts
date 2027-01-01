import { randomUUID } from "node:crypto";
import type { SecretStore } from "@rakazo/adapter-kit";
import {
  botMemoryConnectionInput,
  botMemoryPublicSettings,
  loadMemoryProviderCredentials,
  MemoryProviderPrivateEndpointRequiredError,
  memoryProviderPrincipalBinding,
  toStringRecord,
} from "@rakazo/adapters";
import type { Actor, RpcInput } from "@rakazo/contracts";
import { ClientError, redactedRanges } from "@rakazo/core";
import type { PrismaClient } from "@rakazo/db";
import {
  botMemoryActivationStatus,
  IsolationError,
  isUniqueViolation,
  Prisma,
  requireSpaceOwner,
  withTransactionRetry,
} from "@rakazo/db";
import { getLogger } from "@rakazo/logging";

type ConfigDb = Pick<PrismaClient, "bot" | "botMemoryConnection" | "spaceMember">;
type BotMemorySelection = RpcInput<"memory/saveBotProviderConfig">;
const BOT_SECRET_KIND = "bot-memory-provider";

async function authorize(db: ConfigDb, actor: Actor, botId: string) {
  await requireSpaceOwner(db, actor);
  const bot = await db.bot.findFirst({
    where: { id: botId, spaceId: actor.spaceId, archivedAt: null },
    select: { id: true },
  });
  if (!bot) throw new IsolationError();
  return { botId_spaceId: { botId, spaceId: actor.spaceId } };
}

const publicConfigSelect = {
  mode: true,
  revision: true,
  provider: true,
  settings: true,
  defaultMemoryScope: true,
  secretId: true,
} as const;

type PublicConfigRow = Prisma.BotMemoryConnectionGetPayload<{ select: typeof publicConfigSelect }>;

function toPublicConfig(row: PublicConfigRow | null) {
  const mode: BotMemorySelection["mode"] =
    row?.mode === "CUSTOM" ? "CUSTOM" : row?.mode === "DISABLED" ? "DISABLED" : "INHERIT";
  return {
    mode,
    revision: row?.revision ?? null,
    provider: mode === "CUSTOM" ? (row?.provider ?? null) : null,
    settings:
      mode === "CUSTOM" && row?.provider
        ? botMemoryPublicSettings(row.provider, toStringRecord(row.settings))
        : {},
    defaultMemoryScope:
      row?.defaultMemoryScope === "shared" ? ("shared" as const) : ("isolated" as const),
    configured: mode === "CUSTOM" && Boolean(row?.provider && row.secretId),
  };
}

export async function readBotMemoryProviderConfig(db: ConfigDb, actor: Actor, botId: string) {
  const where = await authorize(db, actor, botId);
  return toPublicConfig(
    await db.botMemoryConnection.findUnique({ where, select: publicConfigSelect }),
  );
}

interface BotMemoryProviderConfigDeps {
  prisma: PrismaClient;
  env?: { mcpAllowPrivateEndpoint?: boolean };
  secrets: Pick<SecretStore, "put" | "load" | "delete">;
  botMemoryActivationReady?: (db: Pick<PrismaClient, "$queryRaw">) => Promise<boolean>;
}

export async function databaseActivationReady(
  db: Pick<PrismaClient, "$queryRaw">,
): Promise<boolean> {
  return (await botMemoryActivationStatus(db)) === "ready";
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

type ConnectionSnapshot = Prisma.BotMemoryConnectionGetPayload<{
  include: { secret: true };
}> | null;

function checkSnapshot(
  current: ConnectionSnapshot,
  initial: ConnectionSnapshot,
  revision: string | null,
) {
  checkRevision(current?.revision, revision);
  if (
    current?.secretId !== initial?.secretId ||
    current?.secret?.ciphertext !== initial?.secret?.ciphertext ||
    current?.secret?.kind !== initial?.secret?.kind ||
    current?.secret?.spaceId !== initial?.secret?.spaceId ||
    current?.secret?.memoryCleanupUntil?.getTime() !==
      initial?.secret?.memoryCleanupUntil?.getTime()
  ) {
    throw new ClientError("CONFLICT", "The memory credential changed. Open its settings again.");
  }
}

async function lockAuthority(
  tx: Prisma.TransactionClient,
  actor: Actor,
  botId: string,
  write: boolean,
) {
  const [membership] = await tx.$queryRaw<Array<{ id: string }>>`
    SELECT id FROM space_members WHERE "spaceId" = ${actor.spaceId}
      AND "userId" = ${actor.userId} FOR SHARE
  `;
  if (!membership) throw new IsolationError();
  await requireSpaceOwner(tx, actor);
  const [locked] = await tx.$queryRaw<Array<{ id: string }>>`
    SELECT id FROM bots WHERE id = ${botId} AND "spaceId" = ${actor.spaceId}
      AND "archivedAt" IS NULL ${write ? Prisma.sql`FOR NO KEY UPDATE` : Prisma.sql`FOR SHARE`}
  `;
  if (!locked) throw new IsolationError();
}

function assertNoCredentialEcho(
  settings: Record<string, string>,
  credentials: Record<string, string>,
) {
  const variants = Object.values(credentials)
    .map((value) => value.trim())
    .filter(Boolean)
    .flatMap((value) => [value, encodeURIComponent(value), Buffer.from(value).toString("base64")]);
  if (Object.values(settings).some((value) => redactedRanges(value, variants).length > 0)) {
    throw new ClientError("BAD_REQUEST", "Memory settings must not contain credentials.");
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
    const { adapter, settings, credentials: entered } = botMemoryConnectionInput(input);
    assertNoCredentialEcho(settings, entered);
    const classified = adapter.classifySettings
      ? await adapter.classifySettings(settings)
      : settings;
    const allowPrivateEndpoint = deps.env?.mcpAllowPrivateEndpoint === true;
    if (!allowPrivateEndpoint && adapter.requiresPrivateEndpoint(classified)) {
      throw new ClientError(
        "FORBIDDEN",
        "This deployment does not allow private memory endpoints.",
      );
    }
    const secret = existing?.secret;
    const sameTarget =
      existing?.provider === input.provider &&
      adapter.credentialTarget(toStringRecord(existing.settings)) ===
        adapter.credentialTarget(classified);
    const reusable =
      sameTarget && secret?.spaceId === actor.spaceId && secret.kind === BOT_SECRET_KIND;
    const reuse = reusable && Object.keys(entered).length === 0;
    let credentials = entered;
    if (reuse) {
      credentials = await loadMemoryProviderCredentials(deps.secrets, input.provider, secret).catch(
        () => {
          throw new ClientError("BAD_REQUEST", "The saved memory credential could not be opened.");
        },
      );
    }
    assertNoCredentialEcho(settings, credentials);
    const prepared = await adapter.prepare(classified, credentials, { allowPrivateEndpoint });
    assertNoCredentialEcho(prepared.settings, { ...credentials, ...prepared.credentials });
    if (!allowPrivateEndpoint && adapter.requiresPrivateEndpoint(prepared.settings)) {
      throw new ClientError(
        "FORBIDDEN",
        "This deployment does not allow private memory endpoints.",
      );
    }
    const principalBinding = memoryProviderPrincipalBinding(input.provider, prepared.settings);
    const unchanged =
      reuse &&
      Object.keys(prepared.credentials).length === Object.keys(credentials).length &&
      Object.entries(credentials).every(([key, value]) => prepared.credentials[key] === value);
    return {
      provider: input.provider,
      ...prepared,
      principalBinding,
      reusedSecretId: unchanged ? secret.id : undefined,
    };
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
            await lockAuthority(tx, actor, input.botId, false);
            await requireActivation(deps, tx);
            const current = await tx.botMemoryConnection.findUnique({
              where,
              include: { secret: true },
            });
            checkSnapshot(current, existing, input.revision);
            if (
              current?.secret?.kind === BOT_SECRET_KIND &&
              current.secret.spaceId === actor.spaceId
            ) {
              const [secret] = await tx.$queryRaw<Array<{ ciphertext: string }>>`
        SELECT ciphertext FROM secrets WHERE id = ${current.secretId} AND "spaceId" = ${actor.spaceId}
          AND kind = ${BOT_SECRET_KIND} AND "memoryCleanupUntil" IS NULL FOR SHARE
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
      ? await deps.secrets
          .put(JSON.stringify(prepared.credentials), {
            operationId,
            traceId: operationId,
            spaceId: actor.spaceId,
            userId: actor.userId,
            botId: input.botId,
            signal: new AbortController().signal,
          })
          .catch(() => {
            throw new ClientError(
              "SERVICE_UNAVAILABLE",
              "The memory credential could not be stored.",
            );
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
  let committed: Parameters<typeof toPublicConfig>[0];
  try {
    committed = await withTransactionRetry(() =>
      deps.prisma.$transaction(
        async (tx) => {
          await lockAuthority(tx, actor, input.botId, true);
          await requireActivation(deps, tx);
          const current = await tx.botMemoryConnection.findUnique({
            where,
            include: { secret: true },
          });
          checkSnapshot(current, existing, input.revision);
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
                kind: BOT_SECRET_KIND,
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
            select: publicConfigSelect,
          });
          const old = current?.secret;
          if (
            old?.kind === BOT_SECRET_KIND &&
            old.spaceId === actor.spaceId &&
            old.id !== selectedSecretId
          ) {
            // Keep the original credential ID for captured history cleanup, not for live requests.
            await tx.$executeRaw`
              UPDATE secrets SET "memoryCleanupUntil" = LEAST("memoryCleanupUntil", CURRENT_TIMESTAMP + interval '24 hours')
              WHERE id = ${old.id} AND "spaceId" = ${actor.spaceId} AND kind = ${BOT_SECRET_KIND}
            `;
          }
          return row;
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
  return toPublicConfig(committed);
}
