import type { AdapterContext, BackgroundJobPayloads, JobPublisher } from "@rakazo/adapter-kit";
import { memoryPurgeHistoryJob } from "@rakazo/adapter-kit";
import type { PrismaClient } from "@rakazo/db";
import { getLogger } from "@rakazo/logging";
import type { MemoryProviderResolver } from "./memory-provider-factory.js";

/** Clear removes conversation-derived memory (summaries and learned turns) of the cleared chat's
 * generation, and again of the one before it. clearThread returns the generation from before its
 * increment, so the new chat's turns use the next one and are never purged here. Durable memories
 * remain in their Space-private containers. Failed purges retry through the existing queue when
 * a stable connection identity is available. This remains best effort: the rows are already
 * deleted, and a crash or queue outage before retry publication can leave stale memory. */
export async function purgeClearedConversationMemory(
  deps: {
    prisma: PrismaClient;
    memoryProviders: MemoryProviderResolver;
    jobs: Pick<JobPublisher, "enqueue">;
  },
  context: AdapterContext,
  target:
    | { kind: "bot" | "group-member"; botId: string; threadId: string }
    | { kind: "group"; memberBotIds: string[]; threadId: string },
  historyCompactionGeneration: number,
): Promise<void> {
  if (deps.memoryProviders.removeRetiredHistory) {
    const outcome = await deps.memoryProviders.removeRetiredHistory(context, target);
    if (outcome !== "removed")
      getLogger().warn("Retired semantic history was not confirmed removed", { outcome });
    return;
  }
  // A removed bot's resolver can no longer prove a connection after the bot row is deleted.
  // Callers must capture durable identity before deletion; this helper deliberately fails closed.
  // Group chats only feed memory through learned turns, which are keyed by thread. Each bot may
  // have a different connection, so resolve and apply capability checks independently.
  let botIds: string[];
  if (target.kind === "group") {
    const ranHere = await deps.prisma.run
      .findMany({
        where: { threadId: target.threadId },
        distinct: ["botId"],
        select: { botId: true },
      })
      .catch((error) => {
        // Still purge the current members.
        getLogger().error("listing the bots that ran in a cleared group chat failed", error);
        return [];
      });
    botIds = [...new Set([...target.memberBotIds, ...ranHere.map((run) => run.botId)])];
  } else {
    // A departing member's cleanup must not widen to the other learners in a surviving group.
    botIds = [target.botId];
  }
  await Promise.all(
    botIds.map(async (botId) => {
      const configuredMemory = await deps.memoryProviders
        .resolve(context.spaceId, botId)
        .catch(() => {
          getLogger().error("semantic memory resolution after thread clear failed");
          return null;
        });
      if (!configuredMemory) return;
      if (
        target.kind !== "bot" &&
        configuredMemory.provider.describe().capabilities.purgesByThread !== true
      )
        return;
      const connectionIdentity = configuredMemory.provider.connectionIdentity;
      const request = {
        botId,
        threadId: target.threadId,
        generations: [Math.max(0, historyCompactionGeneration - 1), historyCompactionGeneration],
      };
      try {
        const purged = await configuredMemory.provider.purgeHistory(request, {
          ...context,
          botId,
          operationId: `thread-clear:${target.threadId}`,
        });
        if (!purged.ok) throw new Error("Semantic memory purge failed");
      } catch {
        getLogger().error("semantic memory purge after thread clear failed");
        // Providers without a stable connection identity cannot safely retry after replacement.
        if (!connectionIdentity) return;
        await deps.jobs
          .enqueue(
            memoryPurgeHistoryJob({
              ...request,
              spaceId: context.spaceId,
              userId: context.userId,
              connectionIdentity,
            }),
          )
          .catch((enqueueError) =>
            getLogger().error("semantic memory purge retry could not be queued", enqueueError),
          );
      }
    }),
  );
}

/** The queue retries failures; a revoked or replaced connection must never receive the old purge. */
export async function retryConversationMemoryPurge(
  deps: { memoryProviders: MemoryProviderResolver },
  payload: BackgroundJobPayloads["memory.purge-history"],
): Promise<void> {
  if (deps.memoryProviders.removeRetiredHistory) {
    // Old payloads named a mutable connection hash, not a recorded origin. They cannot authorize cleanup.
    getLogger().warn("Legacy semantic memory cleanup lacks durable origin provenance");
    return;
  }
  const configured = await deps.memoryProviders.resolve(payload.spaceId, payload.botId);
  if (!configured || configured.provider.connectionIdentity !== payload.connectionIdentity) return;
  const operationId = `memory.purge-history:${payload.threadId}:${payload.botId}`;
  try {
    const purged = await configured.provider.purgeHistory(
      { botId: payload.botId, threadId: payload.threadId, generations: payload.generations },
      {
        spaceId: payload.spaceId,
        userId: payload.userId,
        botId: payload.botId,
        operationId,
        traceId: operationId,
        signal: new AbortController().signal,
      },
    );
    if (!purged.ok) throw new Error("Semantic memory purge failed");
  } catch {
    throw new Error("Semantic memory purge failed");
  }
}
