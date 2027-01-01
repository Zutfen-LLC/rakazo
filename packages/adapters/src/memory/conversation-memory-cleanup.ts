import type { AdapterContext, BackgroundJobPayloads } from "@rakazo/adapter-kit";
import type { PrismaClient } from "@rakazo/db";
import { getLogger } from "@rakazo/logging";
import type { HistoryCleanupResult, HistoryCleanupTarget } from "./memory-history-origin.js";
import type { MemoryProviderResolver } from "./memory-provider-factory.js";

export type HistoryMemoryResolver = MemoryProviderResolver & {
  removeRetiredHistory?: (
    context: AdapterContext,
    target: HistoryCleanupTarget,
  ) => Promise<HistoryCleanupResult>;
};

/** After a clear commits, try the retirement directly. The committed origin and backup job
 * retain authority if this process fails. Current settings never authorize a purge. */
export async function purgeClearedConversationMemory(
  deps: { memoryProviders: HistoryMemoryResolver },
  context: AdapterContext,
  target: Exclude<HistoryCleanupTarget, { kind: "origin" }>,
): Promise<HistoryCleanupResult> {
  try {
    const outcome =
      (await deps.memoryProviders.removeRetiredHistory?.(context, target)) ?? "unknown";
    if (outcome !== "removed" && outcome !== "no_origin")
      getLogger().warn("Retired semantic history was not confirmed removed", { outcome });
    return outcome;
  } catch {
    getLogger().warn("Retired semantic history was not confirmed removed", { outcome: "retry" });
    return "retry";
  }
}

/** Compatibility handler for old payloads. A connection hash is not historical origin proof. */
export async function retryConversationMemoryPurge(
  deps: { prisma: Pick<PrismaClient, "legacyMemoryHistoryCleanup"> },
  payload: BackgroundJobPayloads["memory.purge-history"],
): Promise<void> {
  await deps.prisma.legacyMemoryHistoryCleanup.createMany({
    data: [...new Set(payload.generations)].map((generation) => ({
      spaceId: payload.spaceId,
      botId: payload.botId,
      threadId: payload.threadId,
      generation,
    })),
    skipDuplicates: true,
  });
  getLogger().warn("Legacy semantic memory cleanup lacks durable origin provenance");
}

/** The deletion and thread triggers retire the exact rows even if this fast path never runs. */
export async function purgeDeletedBotMemory(
  deps: Parameters<typeof purgeClearedConversationMemory>[0],
  context: AdapterContext,
  botId: string,
  deletion: {
    groupMemory: { threadId: string; botIds: string[] }[];
    groupMemberMemory: { id: string }[];
    directMemory: { id: string } | null;
  },
): Promise<void> {
  const targets: Exclude<HistoryCleanupTarget, { kind: "origin" }>[] = [
    ...deletion.groupMemory.map(({ threadId, botIds }) => ({
      kind: "group" as const,
      threadId,
      memberBotIds: botIds,
    })),
    ...deletion.groupMemberMemory.map(({ id }) => ({
      kind: "group-member" as const,
      botId,
      threadId: id,
    })),
    ...(deletion.directMemory
      ? [{ kind: "bot" as const, botId, threadId: deletion.directMemory.id }]
      : []),
  ];
  await Promise.all(targets.map((target) => purgeClearedConversationMemory(deps, context, target)));
}
