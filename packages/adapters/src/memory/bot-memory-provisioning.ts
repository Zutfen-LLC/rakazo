import { randomUUID } from "node:crypto";
import type { BackgroundJobPayloads, JobPublisher, SecretStore } from "@rakazo/adapter-kit";
import {
  memoryProvisionBotJob,
  memoryProvisionBotJobKey,
  RetryJobLaterError,
} from "@rakazo/adapter-kit";
import type { Actor, BotMemoryProvisioning, MemoryProvisioning, RpcInput } from "@rakazo/contracts";
import { ClientError, pollUntil } from "@rakazo/core";
import type { Prisma, PrismaClient, ThreadEvents } from "@rakazo/db";
import {
  IsolationError,
  LeaseHeldError,
  lockRows,
  requireSpaceOwner,
  runAsSystem,
  runAsTenant,
  transaction,
  withLease,
} from "@rakazo/db";
import { bestEffort, getLogger } from "@rakazo/logging";
import {
  EngramFailure,
  normalizeOrigin,
  pinEngramOrigin,
} from "../providers/memory/engram/engram-client.js";
import type { ProvisionedAgent } from "../providers/memory/engram/engram-provisioning-client.js";
import {
  EngramProvisioningRefusal,
  engramProvisioningClient,
  validProvisioningToken,
} from "../providers/memory/engram/engram-provisioning-client.js";
import { finishSecretCleanup, recordSecretCleanup } from "../secrets/secret-cleanup.js";
import {
  databaseActivationReady,
  MEMORY_IDENTITY_MISMATCH,
  saveBotMemoryProviderConfig,
} from "./bot-memory-provider-config.js";
import { memoryProviderPrincipalBinding } from "./memory-provider-factory.js";

const GRANT_KIND = "memory-provisioning-grant";
const SETUP_TIMEOUT_MS = 30_000;
const SETUP_POLL_MS = 750;
const LEASE_MS = 90_000;
const BACKUP_MS = 2 * 60_000;
const RETRY_MS = 15_000;

type Target = BackgroundJobPayloads["memory.provision-bot"];
type Outcome = { status: Exclude<BotMemoryProvisioning["status"], "none">; reason?: string | null };
type InactiveIdentity = { generation: number; principalId: string };
type Reconnect = InactiveIdentity & { revision: string; secretId: string; userId: string };

class AgentInactive extends EngramProvisioningRefusal {
  constructor(readonly identity?: InactiveIdentity) {
    super("denied", "agent_inactive");
  }
}

interface BotMemoryProvisioningDeps {
  prisma: PrismaClient;
  secrets: SecretStore;
  jobs: JobPublisher;
  events?: Pick<ThreadEvents, "publishSpaceChange">;
  env?: { mcpAllowPrivateEndpoint?: boolean };
  botMemoryActivationReady?: typeof databaseActivationReady;
}

function toPublic(row: { portalOrigin: string; autoProvision: boolean }): MemoryProvisioning {
  return { portalOrigin: row.portalOrigin, autoProvision: row.autoProvision };
}

function activationReady(
  deps: Pick<BotMemoryProvisioningDeps, "prisma" | "botMemoryActivationReady">,
) {
  return (deps.botMemoryActivationReady ?? databaseActivationReady)(deps.prisma);
}

export async function readMemoryProvisioning(
  deps: Pick<BotMemoryProvisioningDeps, "prisma" | "botMemoryActivationReady">,
  actor: Actor,
): Promise<MemoryProvisioning | null> {
  await requireSpaceOwner(deps.prisma, actor);
  if (!(await activationReady(deps))) {
    throw new ClientError("NOT_FOUND", "Bot memory connections are not enabled here.");
  }
  const row = await deps.prisma.spaceMemoryProvisioning.findUnique({
    where: { spaceId: actor.spaceId },
  });
  return row && toPublic(row);
}

export async function connectMemoryProvisioning(
  deps: BotMemoryProvisioningDeps,
  actor: Actor,
  input: RpcInput<"memory/connectProvisioning">,
): Promise<MemoryProvisioning> {
  await requireSpaceOwner(deps.prisma, actor);
  if (!(await activationReady(deps))) {
    throw new ClientError(
      "CONFLICT",
      "Bot memory connections are not enabled for this deployment.",
    );
  }
  if (!validProvisioningToken(input.token)) {
    throw new ClientError("BAD_REQUEST", "Paste the whole connection token from Engram.");
  }
  const verified = await verifyConnection(deps, input).catch((error: unknown) => {
    if (error instanceof EngramProvisioningRefusal && error.kind === "denied") {
      throw new ClientError("FORBIDDEN", "Engram refused this connection token.");
    }
    if (error instanceof ClientError) throw error;
    if (error instanceof EngramFailure && error.kind !== "unavailable") {
      throw new ClientError(
        "FORBIDDEN",
        "This deployment does not trust that Engram address. An operator must allow it first.",
      );
    }
    throw new ClientError("SERVICE_UNAVAILABLE", "Engram could not be reached. Try again later.");
  });
  const installationId = await runAsSystem("reuse this installation's memory identity prefix", () =>
    deps.prisma.spaceMemoryProvisioning.findFirst({
      orderBy: { createdAt: "asc" },
      select: { installationId: true },
    }),
  );
  const stored = await deps.secrets.put(input.token, {
    operationId: GRANT_KIND,
    traceId: GRANT_KIND,
    spaceId: actor.spaceId,
    userId: actor.userId,
    signal: new AbortController().signal,
  });
  const { row, replaced } = await transaction(deps.prisma, async (tx) => {
    await lockRows(tx, { spaces: actor.spaceId });
    await requireSpaceOwner(tx, actor);
    const previous = await tx.spaceMemoryProvisioning.findUnique({
      where: { spaceId: actor.spaceId },
      include: { secret: true },
    });
    await tx.secret.create({
      data: {
        id: stored.id,
        kind: GRANT_KIND,
        ciphertext: stored.ciphertext,
        userId: actor.userId,
        spaceId: actor.spaceId,
      },
    });
    const values = {
      ...verified,
      connectedByUserId: actor.userId,
      autoProvision: input.autoProvision,
      secretId: stored.id,
    };
    const row = await tx.spaceMemoryProvisioning.upsert({
      where: { spaceId: actor.spaceId },
      create: {
        spaceId: actor.spaceId,
        installationId: installationId?.installationId ?? randomUUID(),
        ...values,
      },
      update: values,
    });
    if (previous) await dropGrant(deps, tx, previous.secret);
    return { row, replaced: previous?.secret };
  });
  if (replaced) await finishSecretCleanup(deps, grantCleanup(replaced));
  return toPublic(row);
}

async function verifyConnection(
  deps: BotMemoryProvisioningDeps,
  input: { portalOrigin: string; token: string },
) {
  const portalOrigin = originOf(input.portalOrigin);
  const connection = await engramProvisioningClient({
    portalOrigin,
    token: input.token,
  }).connection();
  if (!connection.tenant_id || !connection.core_origin) {
    throw new ClientError("CONFLICT", "Finish setting up the Engram account, then connect again.");
  }
  const serviceOrigin = originOf(connection.core_origin);
  await pinEngramOrigin(serviceOrigin, {
    allowPrivateEndpoint: deps.env?.mcpAllowPrivateEndpoint === true,
  });
  return {
    portalOrigin,
    serviceOrigin,
    tenantId: connection.tenant_id.toLowerCase(),
    applicationKey: connection.application_key,
  };
}

function originOf(value: string): string {
  try {
    return normalizeOrigin(value);
  } catch {
    throw new ClientError("BAD_REQUEST", "Enter the Engram address, such as https://example.com.");
  }
}

type Grant = { id: string; ciphertext: string };
const grantCleanup = ({ id, ciphertext }: Grant) => ({
  kind: "secret_tables" as const,
  recordId: id,
  ref: ciphertext,
});

async function dropGrant(
  deps: BotMemoryProvisioningDeps,
  tx: Prisma.TransactionClient,
  grant: Grant,
) {
  await tx.secret.deleteMany({ where: { id: grant.id, kind: GRANT_KIND } });
  await recordSecretCleanup(deps, tx, grantCleanup(grant));
}

export async function updateMemoryProvisioning(
  deps: Pick<BotMemoryProvisioningDeps, "prisma">,
  actor: Actor,
  input: RpcInput<"memory/updateProvisioning">,
): Promise<MemoryProvisioning> {
  await requireSpaceOwner(deps.prisma, actor);
  const [row] = await deps.prisma.spaceMemoryProvisioning.updateManyAndReturn({
    where: { spaceId: actor.spaceId },
    data: { autoProvision: input.autoProvision },
  });
  if (!row) throw notConnected();
  return toPublic(row);
}

/** Bots already set up keep their own credentials and memories. */
export async function disconnectMemoryProvisioning(
  deps: BotMemoryProvisioningDeps,
  actor: Actor,
): Promise<{ ok: true }> {
  await requireSpaceOwner(deps.prisma, actor);
  const removed = await transaction(deps.prisma, async (tx) => {
    const row = await tx.spaceMemoryProvisioning.findUnique({
      where: { spaceId: actor.spaceId },
      include: { secret: true },
    });
    if (!row) return null;
    await tx.spaceMemoryProvisioning.delete({ where: { spaceId: actor.spaceId } });
    await tx.botMemoryProvisioning.updateMany({
      where: { spaceId: actor.spaceId, status: { in: ["pending", "unavailable"] } },
      data: { status: "denied", reason: "grant_invalid" },
    });
    await dropGrant(deps, tx, row.secret);
    return row.secret;
  });
  if (removed) await finishSecretCleanup(deps, grantCleanup(removed));
  return { ok: true };
}

function notConnected() {
  return new ClientError("PRECONDITION_FAILED", "Connect this Space to Engram first.");
}

async function readSetup(
  db: Pick<
    Prisma.TransactionClient,
    "spaceMemoryProvisioning" | "botMemoryProvisioning" | "botMemoryConnection"
  >,
  { spaceId, botId }: Target,
) {
  const where = { botId_spaceId: { botId, spaceId } };
  const connection = await db.spaceMemoryProvisioning.findUnique({ where: { spaceId } });
  const setup = await db.botMemoryProvisioning.findUnique({ where });
  const current = await db.botMemoryConnection.findUnique({ where });
  const ours = Boolean(setup && setup.connectionRevision === current?.revision);
  return {
    connection,
    setup,
    current,
    ours,
    byHand: !ours && Boolean(current?.mode === "CUSTOM" || current?.principalBinding),
  };
}

function readSetupSnapshot(prisma: PrismaClient, target: Target) {
  // A successful save advances both revisions atomically. Don't compare across that commit.
  return transaction(prisma, (tx) => readSetup(tx, target), { isolationLevel: "RepeatableRead" });
}

function publicSetup(found: Awaited<ReturnType<typeof readSetup>>): BotMemoryProvisioning {
  const challenge = found.ours ? found.setup!.reconnectChallenge?.split(":") : undefined;
  return {
    available: Boolean(found.connection),
    status: found.ours ? (found.setup!.status as BotMemoryProvisioning["status"]) : "none",
    reason: found.ours ? found.setup!.reason : null,
    replacesExisting: found.byHand,
    ...(challenge &&
      challenge[3] === found.connection?.secretId && {
        reconnectChallenge: challenge[0],
      }),
  };
}

async function authorizeBot(prisma: PrismaClient, actor: Actor, botId: string) {
  await requireSpaceOwner(prisma, actor);
  const bot = await prisma.bot.findFirst({
    where: { id: botId, spaceId: actor.spaceId, archivedAt: null },
    select: { id: true },
  });
  if (!bot) throw new IsolationError();
}

export async function readBotMemoryProvisioning(
  prisma: PrismaClient,
  actor: Actor,
  botId: string,
): Promise<BotMemoryProvisioning> {
  await authorizeBot(prisma, actor, botId);
  return publicSetup(await readSetupSnapshot(prisma, { spaceId: actor.spaceId, botId }));
}

/**
 * Records the setup with its backup job. Until it succeeds the bot has no external memory: it is
 * disconnected here, in the same transaction, so it never falls back to the Space's shared one.
 */
async function recordSetup(
  deps: BotMemoryProvisioningDeps,
  tx: Prisma.TransactionClient,
  target: Target,
  replaceExisting: boolean,
  reconnectChallenge?: string,
) {
  const { spaceId, botId } = target;
  const where = { botId_spaceId: target };
  await lockRows(tx, { bots: botId, bot_memory_connections: botId }, { spaceId });
  if (
    !(await tx.bot.findFirst({
      where: { id: botId, spaceId, archivedAt: null },
      select: { id: true },
    }))
  ) {
    throw new IsolationError();
  }
  const found = await readSetup(tx, target);
  if (!found.connection) throw notConnected();
  const [nonce, generation, principalId, secretId] =
    found.setup?.reconnectChallenge?.split(":") ?? [];
  if (
    reconnectChallenge !== undefined &&
    (!found.ours ||
      reconnectChallenge !== nonce ||
      !principalId ||
      secretId !== found.connection.secretId)
  ) {
    throw new ClientError("CONFLICT", "Engram memory setup changed. Open its settings again.");
  }
  if (found.byHand && !replaceExisting) {
    throw new ClientError(
      "CONFLICT",
      "This bot already has its own memory connection. Confirm that Engram should replace it.",
    );
  }
  const revision = randomUUID();
  if (found.current?.mode === "CUSTOM") {
    await tx.botMemoryConnection.update({ where, data: { revision } });
  } else {
    const disconnected = { mode: "DISABLED", revision };
    await tx.botMemoryConnection.upsert({
      where,
      create: { spaceId, botId, ...disconnected },
      update: disconnected,
    });
  }
  const values = {
    status: "pending",
    reason: null,
    connectionRevision: revision,
    replaceExisting: found.byHand ? replaceExisting : (found.setup?.replaceExisting ?? false),
    reconnectChallenge: null,
  };
  await tx.botMemoryProvisioning.upsert({
    where,
    create: {
      spaceId,
      botId,
      externalId: `${found.connection.installationId}.${spaceId}.${botId}`,
      portalOrigin: found.connection.portalOrigin,
      tenantId: found.connection.tenantId,
      applicationKey: found.connection.applicationKey,
      ...values,
    },
    update: values,
  });
  await deps.jobs.enqueueIn(tx, memoryProvisionBotJob(target, new Date(Date.now() + BACKUP_MS)));
  return reconnectChallenge === undefined
    ? undefined
    : {
        revision,
        generation: Number(generation),
        principalId: principalId!,
        secretId: secretId!,
      };
}

/** What bot creation adds to its own transaction, or undefined when this bot needs no setup. */
export async function botMemorySetupOnCreate(
  deps: BotMemoryProvisioningDeps,
  actor: Actor,
  requested: boolean | undefined,
): Promise<((tx: Prisma.TransactionClient, botId: string) => Promise<void>) | undefined> {
  if (requested === false) return undefined;
  const connection = await deps.prisma.spaceMemoryProvisioning.findUnique({
    where: { spaceId: actor.spaceId },
    select: { autoProvision: true },
  });
  if (requested && !connection) throw notConnected();
  if (!connection || (!requested && !connection.autoProvision)) return undefined;
  if (!connection.autoProvision) await requireSpaceOwner(deps.prisma, actor);
  return async (tx, botId) => {
    await recordSetup(deps, tx, { spaceId: actor.spaceId, botId }, false);
  };
}

export async function requestBotMemoryProvisioning(
  deps: BotMemoryProvisioningDeps,
  actor: Actor,
  input: RpcInput<"memory/provisionBot">,
): Promise<BotMemoryProvisioning> {
  await authorizeBot(deps.prisma, actor, input.botId);
  const target = { spaceId: actor.spaceId, botId: input.botId };
  const approval = await transaction(deps.prisma, async (tx) => {
    await requireSpaceOwner(tx, actor);
    return recordSetup(deps, tx, target, input.replaceExisting ?? false, input.reconnectChallenge);
  });
  // Approval belongs only to this live request; no queued job can replay it.
  startBotMemoryProvisioning(deps, target, approval && { ...approval, userId: actor.userId });
  return publicSetup(await readSetupSnapshot(deps.prisma, target));
}

/** After the commit: set the bot up now. The backup job only matters if this process dies. */
export function startBotMemoryProvisioning(
  deps: BotMemoryProvisioningDeps,
  target: Target,
  reconnect?: Reconnect,
): void {
  void (async () => {
    const tenant = await memoryProvisioningTenant(deps.prisma, target.spaceId);
    if (!tenant) return;
    const settled = await runAsTenant(tenant, () => provisionBotMemory(deps, target, reconnect));
    if (settled) await deps.jobs.cancel(memoryProvisionBotJobKey(target.botId));
    else await deps.jobs.enqueue(memoryProvisionBotJob(target, new Date(Date.now() + RETRY_MS)));
  })().catch((error: unknown) => {
    if (error instanceof LeaseHeldError) return;
    getLogger().error("bot memory setup failed; its backup job will retry", error);
  });
}

/** Setup acts for the owner who connected the Space, so it stops once they lose that role. */
export async function memoryProvisioningTenant(prisma: PrismaClient, spaceId: string) {
  const row = await runAsSystem("find who connected a Space to its memory service", () =>
    prisma.spaceMemoryProvisioning.findUnique({
      where: { spaceId },
      select: { connectedByUserId: true },
    }),
  );
  return row && { spaceId, userId: row.connectedByUserId };
}

export async function retryBotMemoryProvisioning(
  deps: BotMemoryProvisioningDeps,
  target: Target,
): Promise<void> {
  const settled = await provisionBotMemory(deps, target).catch((error: unknown) => {
    if (error instanceof LeaseHeldError) throw new RetryJobLaterError(LEASE_MS, { cause: error });
    throw error;
  });
  if (!settled) throw new Error("Bot memory setup is not finished");
}

/** One attempt by one process. Resolves false when a later attempt could still succeed alone. */
export async function provisionBotMemory(
  deps: BotMemoryProvisioningDeps,
  target: Target,
  reconnect?: Reconnect,
): Promise<boolean> {
  return withLease(
    deps.prisma,
    memoryProvisionBotJobKey(target.botId),
    { ttlMs: LEASE_MS },
    async ({ signal }) => {
      const found = await readSetupSnapshot(deps.prisma, target);
      const { connection, setup } = found;
      if (!connection || !setup || !found.ours || setup.status === "connected") return true;
      if (
        setup.reconnectChallenge ||
        (reconnect && reconnect.revision !== setup.connectionRevision)
      )
        return true;
      const bot = await deps.prisma.bot.findFirst({
        where: { id: target.botId, spaceId: target.spaceId, archivedAt: null },
        select: { name: true },
      });
      if (!bot) return true;
      const where = {
        ...target,
        connectionRevision: setup.connectionRevision,
      };
      try {
        const connectedBy = { spaceId: target.spaceId, userId: connection.connectedByUserId };
        await requireSpaceOwner(deps.prisma, connectedBy).catch(() => {
          throw new EngramProvisioningRefusal("denied", "grant_invalid");
        });
        const grant = await deps.prisma.secret.findUniqueOrThrow({
          where: { id: connection.secretId },
        });
        const client = engramProvisioningClient({
          portalOrigin: connection.portalOrigin,
          token: await deps.secrets.load(grant.ciphertext, grant.id),
          signal,
        });
        if (
          (setup.portalOrigin && setup.portalOrigin !== connection.portalOrigin) ||
          (setup.tenantId && setup.tenantId !== connection.tenantId)
        )
          throw wrongIdentity();
        const remote =
          !setup.applicationKey || !connection.applicationKey ? await client.connection() : null;
        if (remote && remote.tenant_id?.toLowerCase() !== connection.tenantId)
          throw wrongIdentity();
        const applicationKey = remote?.application_key ?? connection.applicationKey;
        if (!applicationKey || (setup.applicationKey && setup.applicationKey !== applicationKey)) {
          throw wrongIdentity();
        }
        if (!setup.applicationKey) {
          if (found.current?.principalBinding && !setup.replaceExisting) {
            const existing = await client.status(setup.externalId);
            if (
              existing.external_id !== setup.externalId ||
              !existing.identity ||
              principalBindingOf(existing.identity) !== found.current.principalBinding
            )
              throw wrongIdentity();
          }
          // A delete racing this backfill either captures the binding or prevents the PUT.
          await transaction(deps.prisma, async (tx) => {
            await lockRows(tx, { bots: target.botId }, { spaceId: target.spaceId });
            const stamped = await tx.botMemoryProvisioning.updateMany({
              where: { ...where, applicationKey: null },
              data: {
                applicationKey,
                tenantId: connection.tenantId,
                portalOrigin: connection.portalOrigin,
              },
            });
            if (!stamped.count) throw new ClientError("CONFLICT", "Engram memory setup changed.");
          });
        }
        const { identity, apiKey } = await obtainCredential(
          client,
          setup.externalId,
          bot.name,
          signal,
          (agent) => {
            if (agent.external_id !== setup.externalId) throw wrongIdentity();
            if (
              agent.identity &&
              (agent.identity.tenant_id.toLowerCase() !== connection.tenantId ||
                (found.current?.principalBinding &&
                  !setup.replaceExisting &&
                  principalBindingOf(agent.identity) !== found.current.principalBinding))
            )
              throw wrongIdentity();
          },
          reconnect && {
            ...reconnect,
            authorize: async () => {
              await requireSpaceOwner(deps.prisma, {
                spaceId: target.spaceId,
                userId: reconnect.userId,
              });
              const current = await readSetupSnapshot(deps.prisma, target);
              if (
                !current.ours ||
                current.setup?.connectionRevision !== reconnect.revision ||
                current.connection?.secretId !== reconnect.secretId
              ) {
                throw new ClientError("CONFLICT", "Engram memory setup changed.");
              }
              signal.throwIfAborted();
            },
          },
        );
        if (identity.tenant_id.toLowerCase() !== connection.tenantId) throw wrongIdentity();
        await saveBotMemoryProviderConfig(
          deps,
          {
            ...connectedBy,
            email: "",
            isDeploymentOwner: false,
          },
          {
            botId: target.botId,
            revision: setup.connectionRevision,
            mode: "CUSTOM",
            provider: "engram",
            settings: { baseUrl: connection.serviceOrigin },
            credentials: { apiKey },
            defaultMemoryScope: "isolated",
          },
          {
            principalBinding: principalBindingOf(identity),
            replaceBound: setup.replaceExisting,
            record: async (tx, connectionRevision) => {
              const saved = await tx.botMemoryProvisioning.updateMany({
                where,
                data: {
                  status: "connected",
                  reason: null,
                  replaceExisting: false,
                  reconnectChallenge: null,
                  connectionRevision,
                  principalId: identity.principal_id.toLowerCase(),
                },
              });
              if (!saved.count) throw new ClientError("CONFLICT", "Engram memory setup changed.");
            },
          },
        );
        return true;
      } catch (error) {
        signal.throwIfAborted();
        const outcome = outcomeOf(error);
        getLogger().warn("bot memory setup did not finish", {
          "memory.status": outcome.status,
          "memory.reason": outcome.reason ?? "none",
        });
        await deps.prisma.botMemoryProvisioning.updateMany({
          where,
          data: {
            status: outcome.status,
            reason: outcome.reason ?? null,
            reconnectChallenge:
              error instanceof AgentInactive && error.identity
                ? `${randomUUID()}:${error.identity.generation}:${error.identity.principalId}:${connection.secretId}`
                : null,
          },
        });
        return outcome.status !== "unavailable";
      } finally {
        await bestEffort(
          "announce bot memory setup",
          deps.events?.publishSpaceChange?.(target.spaceId, "memory"),
        );
      }
    },
  );
}

/**
 * Brings the identity to a credential this process can claim. A value that was claimed or expired
 * before it was stored here is gone for good, so it is replaced: never a second identity.
 */
async function obtainCredential(
  client: ReturnType<typeof engramProvisioningClient>,
  externalId: string,
  nickname: string,
  signal: AbortSignal,
  verify: (agent: ProvisionedAgent) => void,
  reconnect?: InactiveIdentity & { authorize: () => Promise<void> },
) {
  const agent = reconnect
    ? await client.status(externalId)
    : await client.provision(externalId, nickname);
  verify(agent);
  const { generation, state } = agent.credential;
  if (agent.status === "inactive") {
    if (!agent.identity) throw wrongIdentity();
    if (
      reconnect?.generation !== generation ||
      reconnect.principalId !== agent.identity.principal_id
    ) {
      throw inactiveAgent(agent);
    }
    await reconnect.authorize();
    await client.change(externalId, "reactivate", generation);
  } else if (agent.status === "deactivating") {
    throw new AgentInactive();
  } else if (reconnect) {
    throw new ClientError("CONFLICT", "Engram memory setup changed.");
  } else if (agent.status === "active" && (state === "claimed" || state === "unavailable")) {
    await client.change(externalId, "rotate", generation);
  }
  const ready: ProvisionedAgent = await pollUntil(
    async () => {
      const current = await client.status(externalId);
      verify(current);
      if (current.status === "inactive") throw inactiveAgent(current);
      if (current.status === "deactivating") throw new AgentInactive();
      if (current.status === "active" && current.credential.state === "ready") return current;
      const operation = current.operation?.status;
      if (operation !== "pending" && operation !== "retrying") {
        throw new EngramProvisioningRefusal("unavailable");
      }
      return null;
    },
    {
      intervalMs: SETUP_POLL_MS,
      timeoutMs: SETUP_TIMEOUT_MS,
      signal,
      waitingFor: "the memory service to prepare a credential",
    },
  );
  if (!ready.identity || ready.external_id !== externalId) throw wrongIdentity();
  const apiKey = await client.claim(externalId, ready.credential.generation);
  return { identity: ready.identity, apiKey };
}

function inactiveAgent(agent: ProvisionedAgent) {
  return new AgentInactive(
    (agent.identity && {
      generation: agent.credential.generation,
      principalId: agent.identity.principal_id,
    }) ||
      undefined,
  );
}

function principalBindingOf(identity: NonNullable<ProvisionedAgent["identity"]>) {
  return memoryProviderPrincipalBinding("engram", {
    bindingTenant: identity.tenant_id.toLowerCase(),
    bindingPrincipal: identity.principal_id.toLowerCase(),
  })!;
}

function wrongIdentity() {
  return new ClientError("FORBIDDEN", "Unexpected memory identity.", MEMORY_IDENTITY_MISMATCH);
}

function outcomeOf(error: unknown): Outcome {
  if (error instanceof EngramProvisioningRefusal) {
    if (error.kind === "capacity") return { status: "capacity_exhausted", reason: error.reason };
    if (error.kind === "denied") return { status: "denied", reason: error.reason };
    return { status: "unavailable", reason: error.reason };
  }
  if (error instanceof ClientError) {
    if (error.code === MEMORY_IDENTITY_MISMATCH) {
      return { status: "denied", reason: "identity_mismatch" };
    }
    if (error.kind === "CONFLICT") return { status: "denied", reason: "connection_changed" };
    if (error.kind === "FORBIDDEN") return { status: "denied", reason: "refused" };
  }
  return { status: "unavailable" };
}
