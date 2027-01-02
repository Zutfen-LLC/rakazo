import { randomUUID } from "node:crypto";
import type { SecretStore } from "@rakazo/adapter-kit";
import type { Actor, RpcInput } from "@rakazo/contracts";
import { ClientError, redactedRanges } from "@rakazo/core";
import type { PrismaClient } from "@rakazo/db";
import {
  botMemoryActivationStatus,
  IsolationError,
  isUniqueViolation,
  lockRows,
  Prisma,
  requireSpaceOwner,
  transaction,
} from "@rakazo/db";
import { getLogger } from "@rakazo/logging";
import { MemoryProviderPrivateEndpointRequiredError } from "../providers/memory/serenity/serenity-memory-provider.js";
import {
  botMemoryConnectionInput,
  botMemoryPublicSettings,
} from "./bot-memory-connection-input.js";
import {
  loadMemoryProviderCredentials,
  memoryProviderPrincipalBinding,
  toStringRecord,
} from "./memory-provider-factory.js";

type ConfigDb = Pick<PrismaClient, "bot" | "botMemoryConnection" | "spaceMember">;
type BotMemorySelection = RpcInput<"memory/saveBotProviderConfig">;
const BOT_SECRET_KIND = "bot-memory-provider";
export const MEMORY_IDENTITY_MISMATCH = "MEMORY_IDENTITY_MISMATCH";

/** What an automatic setup already knows about the identity behind the credential it received. */
interface ExpectedMemoryIdentity {
  principalBinding: string;
  /** A Space owner agreed to move this bot off the identity it was bound to. */
  replaceBound: boolean;
  /** Records the setup with the connection it made, so neither is saved without the other. */
  record: (tx: Prisma.TransactionClient, revision: string) => Promise<unknown>;
}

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

type ConnectionSnapshot = Prisma.BotMemoryConnectionGetPayload<{
  include: { secret: true };
}> | null;

function connectionChanged() {
  return new ClientError("CONFLICT", "The memory connection changed. Open its settings again.");
}

function checkRevision(actual: string | null | undefined, expected: string | null) {
  if ((actual ?? null) !== expected) throw connectionChanged();
}

function credentialChanged() {
  return new ClientError("CONFLICT", "The memory credential changed. Open its settings again.");
}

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
    throw credentialChanged();
  }
}

async function lockConfig(
  tx: Prisma.TransactionClient,
  deps: BotMemoryProviderConfigDeps,
  actor: Actor,
  input: BotMemorySelection,
  initial: ConnectionSnapshot,
  mode: "share" | "noKeyUpdate",
) {
  const { spaceId, userId } = actor;
  const { botId, revision } = input;
  // Resolve the lock key without making an authorization decision from an unlocked row.
  const [membership] = await tx.spaceMember.findMany({
    where: { spaceId, userId },
    select: { id: true },
  });
  const [memberId] = await lockRows(
    tx,
    { space_members: membership?.id },
    { mode: "share", spaceId },
  );
  if (!memberId) throw new IsolationError();
  if (!(await tx.spaceMember.count({ where: { id: memberId, spaceId, userId } }))) {
    throw new IsolationError();
  }
  await requireSpaceOwner(tx, actor);

  const options = { mode, spaceId };
  const [secretId] = await lockRows(tx, { secrets: initial?.secretId }, options);
  const [lockedBotId] = await lockRows(tx, { bots: botId }, options);
  if (
    !lockedBotId ||
    !(await tx.bot.findFirst({
      where: { id: lockedBotId, spaceId, archivedAt: null },
      select: { id: true },
    }))
  )
    throw new IsolationError();
  // The bot lock also serializes saves when there is not yet a connection row.
  const [connectionId] = await lockRows(tx, { bot_memory_connections: botId }, options);
  await requireActivation(deps, tx);
  const current = await tx.botMemoryConnection.findUnique({
    where: { botId_spaceId: { botId, spaceId } },
    include: { secret: true },
  });
  checkSnapshot(current, initial, revision);
  if (connectionId !== current?.botId) throw connectionChanged();
  const secret = current?.secret;
  if (
    secret?.kind === BOT_SECRET_KIND &&
    secret.spaceId === spaceId &&
    (secret.id !== secretId || (mode === "share" && secret.memoryCleanupUntil !== null))
  ) {
    throw credentialChanged();
  }
  return current;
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
  expected?: ExpectedMemoryIdentity,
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
    if (expected && principalBinding !== expected.principalBinding) {
      throw new ClientError(
        "FORBIDDEN",
        "The memory service answered for a different identity.",
        MEMORY_IDENTITY_MISMATCH,
      );
    }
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
  expected?: ExpectedMemoryIdentity,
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
      ? await transaction(
          deps.prisma,
          async (tx) => {
            const current = await lockConfig(tx, deps, actor, input, existing, "share");
            return prepareBotConnection(deps, actor, input, current, expected);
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
    committed = await transaction(
      deps.prisma,
      async (tx) => {
        const current = await lockConfig(tx, deps, actor, input, existing, "noKeyUpdate");
        if (
          prepared?.principalBinding &&
          current?.principalBinding &&
          current.principalBinding !== prepared.principalBinding &&
          !expected?.replaceBound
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
        await expected?.record(tx, row.revision);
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
      { serializable: true },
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
