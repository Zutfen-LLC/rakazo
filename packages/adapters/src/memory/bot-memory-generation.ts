import { isDeepStrictEqual } from "node:util";
import type {
  AdapterContext,
  DurableMemoryScope,
  SemanticMemoryProvider,
  SemanticMemoryResponse,
  SemanticMemorySaveRequest,
} from "@rakazo/adapter-kit";
import { deadlineSignal, isCallClientNonce, redactedRanges } from "@rakazo/core";
import type { Prisma, PrismaClient } from "@rakazo/db";
import {
  botMemoryActivationStatus,
  currentDbContext,
  effectiveMemoryScope,
  lockRows,
  runAsSystem,
} from "@rakazo/db";
import { isUnverifiedSenderClientNonce } from "../messaging/intake/message-nonce.js";

export interface BotMemoryGeneration {
  spaceId: string;
  botId: string;
  revision: string;
  provider: string;
  settings: Record<string, string>;
  principalBinding: string;
  defaultScope: string;
  memoryScope: string | null;
  secretId: string;
  ciphertext: string;
  identity: string;
}

export interface BotMemorySaveApproval {
  content: string;
  memoryTargetGeneration: string;
  memoryTargetScope: DurableMemoryScope;
}

const unavailable = {
  ok: false,
  error: "The memory connection is unavailable.",
  failureKind: "unavailable",
} as const;
const uncertain = {
  ok: false,
  error: "The provider outcome is unknown. The request was not retried.",
  failureKind: "uncertain",
} as const;
const unsupported = {
  ok: false,
  error: "Automatic retention and history purge are not supported.",
  failureKind: "unsupported",
} as const;

export function botMemorySaveApprovalMatches(value: unknown, approval: BotMemorySaveApproval) {
  return (
    value !== null &&
    typeof value === "object" &&
    "content" in value &&
    value.content === approval.content &&
    "memoryTargetGeneration" in value &&
    value.memoryTargetGeneration === approval.memoryTargetGeneration &&
    "memoryTargetScope" in value &&
    value.memoryTargetScope === approval.memoryTargetScope
  );
}

type ApprovedSave = (
  request: SemanticMemorySaveRequest,
  context: AdapterContext,
  effectId: string,
) => Promise<SemanticMemoryResponse>;
const approvedSaves = new WeakMap<SemanticMemoryProvider, ApprovedSave>();

export function saveApprovedBotMemory(
  provider: SemanticMemoryProvider,
  request: SemanticMemorySaveRequest,
  context: AdapterContext,
  effectId: string,
): Promise<SemanticMemoryResponse> {
  return approvedSaves.get(provider)?.(request, context, effectId) ?? Promise.resolve(unavailable);
}

export function isNonRetainingMemoryProvider(provider: SemanticMemoryProvider | null | undefined) {
  const capabilities = provider?.describe?.().capabilities;
  return (
    capabilities &&
    "nonRetainingQueries" in capabilities &&
    capabilities.nonRetainingQueries === true
  );
}

async function ownerDirectSource(
  tx: Prisma.TransactionClient,
  spaceId: string,
  botId: string,
  userId: string,
  runId: string,
  fence: number,
) {
  const [source] = await tx.$queryRaw<
    Array<{
      clientNonce: string | null;
      messageId: string;
      memberId: string;
      threadId: string;
    }>
  >`
    SELECT message."clientNonce", message.id AS "messageId", member.id AS "memberId",
      thread.id AS "threadId"
    FROM runs run
    JOIN threads thread ON thread.id = run."threadId" AND thread."spaceId" = run."spaceId"
    JOIN messages message ON message.id = run."sourceMessageId" AND message."threadId" = thread.id
    JOIN space_members member ON member."spaceId" = run."spaceId" AND member."userId" = run."userId"
    WHERE run.id = ${runId} AND run."spaceId" = ${spaceId} AND run."botId" = ${botId}
      AND run."userId" = ${userId} AND run.status = 'running' AND run."leaseFence" = ${fence}
      AND run.trigger IN ('user', 'follow_up') AND run."delegatedFromRunId" IS NULL
      AND thread."botId" = ${botId} AND thread."userId" = ${userId}
      AND thread."groupId" IS NULL AND thread."externalConversationId" IS NULL
      AND thread."helperBotId" IS NULL AND thread."memberBotId" IS NULL
      AND thread."memberUserId" IS NULL AND thread."sideChatOfMessageId" IS NULL
      AND message.role = 'user' AND message."authorUserId" = ${userId}
  `;
  if (
    !source ||
    isUnverifiedSenderClientNonce(source.clientNonce) ||
    isCallClientNonce(source.clientNonce) ||
    source.clientNonce?.startsWith("messaging:")
  )
    return undefined;
  return source;
}

async function hasOutsideSteering(tx: Prisma.TransactionClient, runId: string, userId: string) {
  // A direct run can claim inbound steering without changing its initial trigger.
  const outside = await tx.steeringMessage.findFirst({
    where: {
      runId,
      claimedAt: { not: null },
      OR: [
        { originTrigger: { not: null } },
        { message: { blocks: { array_contains: [{ kind: "channel_message" }] } } },
        { message: { authorUserId: null } },
        { message: { authorUserId: { not: userId } } },
      ],
    },
    select: { id: true },
  });
  return Boolean(outside);
}

/** Fence the saved profile and current requester through the provider operation, not just resolution. */
export function guardBotMemoryProvider(
  prisma: Pick<PrismaClient, "$transaction">,
  bound: BotMemoryGeneration,
  provider: SemanticMemoryProvider,
  credentials: Record<string, string>,
): SemanticMemoryProvider {
  const protectedValues = Object.values(credentials)
    .filter(Boolean)
    .flatMap((value) => [value, encodeURIComponent(value), Buffer.from(value).toString("base64")]);
  const containsCredential = (text: string) => redactedRanges(text, protectedValues).length > 0;
  function hasCredentialEcho(result: unknown) {
    let found = false;
    JSON.stringify(result, (key, value) => {
      found ||= containsCredential(key) || (typeof value === "string" && containsCredential(value));
      return value;
    });
    return found;
  }
  async function invoke<T>(
    context: AdapterContext,
    botId: string,
    scope: DurableMemoryScope,
    effect: (
      tx: Prisma.TransactionClient,
      callContext: AdapterContext,
    ) => Promise<SemanticMemoryResponse<T>>,
  ): Promise<SemanticMemoryResponse<T>> {
    const { runId, userId } = context;
    const tenant = currentDbContext();
    const fence = "memoryRunFence" in context ? context.memoryRunFence : undefined;
    if (
      !runId ||
      typeof fence !== "number" ||
      !Number.isSafeInteger(fence) ||
      fence < 1 ||
      context.spaceId !== bound.spaceId ||
      context.botId !== bound.botId ||
      botId !== bound.botId ||
      (tenant?.kind === "tenant" &&
        (tenant.spaceId !== bound.spaceId || tenant.userId !== userId)) ||
      context.signal.aborted
    )
      return unavailable;
    const signal = deadlineSignal(20_000, context.signal);
    let invoked = false;
    try {
      return await runAsSystem(
        "admit the current bot memory generation for the owner’s direct run",
        () =>
          prisma.$transaction(
            async (tx) => {
              if ((await botMemoryActivationStatus(tx)) !== "ready") return unavailable;
              const directSource = () =>
                ownerDirectSource(tx, bound.spaceId, botId, userId, runId, fence);
              const source = await directSource();
              if (!source) return unavailable;
              const rows = {
                space_members: source.memberId,
                secrets: bound.secretId,
                threads: source.threadId,
                runs: runId,
                messages: source.messageId,
                bots: botId,
                bot_memory_connections: botId,
              };
              const locked = await lockRows(tx, rows, { mode: "share", spaceId: bound.spaceId });
              // Lookups can change while the lock waits. Only trust the exact locked rows.
              if (
                locked.length !== Object.keys(rows).length ||
                !isDeepStrictEqual(await directSource(), source) ||
                (await hasOutsideSteering(tx, runId, userId))
              )
                return unavailable;
              const [bot] = await tx.$queryRaw<Array<{ memoryScope: string | null }>>`
            SELECT "memoryScope" FROM bots WHERE id = ${botId} AND "spaceId" = ${bound.spaceId}
              AND "userId" = ${userId}
          `;
              if (
                !bot ||
                bot.memoryScope !== bound.memoryScope ||
                effectiveMemoryScope(bot.memoryScope, bound.defaultScope) !== scope
              )
                return unavailable;
              const [current] = await tx.$queryRaw<
                Array<{
                  revision: string;
                  provider: string;
                  settings: unknown;
                  principalBinding: string;
                  defaultMemoryScope: string;
                  secretId: string;
                  ciphertext: string;
                }>
              >`
            SELECT c.revision, c.provider, c.settings, c."principalBinding", c."defaultMemoryScope",
              c."secretId", s.ciphertext
            FROM bot_memory_connections c JOIN secrets s ON s.id = c."secretId" AND s."spaceId" = c."spaceId"
            WHERE c."botId" = ${botId} AND c."spaceId" = ${bound.spaceId} AND c.mode = 'CUSTOM'
              AND s.kind = 'bot-memory-provider' AND s."memoryCleanupUntil" IS NULL
          `;
              if (
                !current ||
                current.revision !== bound.revision ||
                current.provider !== bound.provider ||
                current.principalBinding !== bound.principalBinding ||
                current.defaultMemoryScope !== bound.defaultScope ||
                current.secretId !== bound.secretId ||
                current.ciphertext !== bound.ciphertext ||
                !isDeepStrictEqual(current.settings, bound.settings)
              )
                return unavailable;
              if (signal.aborted) return unavailable;
              invoked = true;
              const result = await effect(tx, { ...context, signal });
              return hasCredentialEcho(result) ? uncertain : result;
            },
            { timeout: 30_000 },
          ),
      );
    } catch {
      return invoked ? uncertain : unavailable;
    }
  }

  const guarded: SemanticMemoryProvider = {
    connectionIdentity: bound.identity,
    describe: () => provider.describe(),
    recall: (request, context) =>
      containsCredential(request.query)
        ? Promise.resolve(unavailable)
        : invoke(context, request.botId, request.scope, (_tx, callContext) =>
            provider.recall(request, callContext),
          ),
    save: async () => unsupported,
    purgeHistory: async () => unsupported,
  };
  approvedSaves.set(guarded, (request, context, effectId) =>
    invoke(context, request.botId, request.scope, async (tx, callContext) => {
      if (request.source.kind !== "durable") return unsupported;
      if (containsCredential(request.content)) return unavailable;
      const row = await tx.externalEffect.findUnique({
        where: { id: effectId },
        select: { spaceId: true, runId: true, kind: true, status: true, request: true },
      });
      if (
        row?.spaceId !== bound.spaceId ||
        row.runId !== context.runId ||
        row.kind !== "save_memory" ||
        row.status !== "executing" ||
        !botMemorySaveApprovalMatches(row.request, {
          content: request.content,
          memoryTargetGeneration: bound.identity,
          memoryTargetScope: request.scope,
        }) ||
        callContext.signal.aborted
      )
        return unavailable;
      return provider.save(request, callContext);
    }),
  );
  return guarded;
}
