import { purgeClearedConversationMemory } from "@rakazo/adapters";
import type { Actor } from "@rakazo/contracts";
import { bestEffort } from "@rakazo/logging";
import type { RouterDeps } from "../router.js";
import { computerContext } from "../routes/shared.js";

export function purgeClearedThreadMemory(
  deps: Pick<RouterDeps, "memoryProviders">,
  actor: Actor,
  target: Parameters<typeof purgeClearedConversationMemory>[2],
) {
  return purgeClearedConversationMemory(
    deps,
    computerContext(
      actor,
      target.kind === "group" ? (target.memberBotIds[0] ?? "") : target.botId,
      `thread-clear:${target.threadId}`,
    ),
    target,
  );
}

/** The selected profile does not describe or authorize any prior provider's cleanup. */
export async function clearedThreadMemoryReport(
  deps: Pick<RouterDeps, "memoryProviders" | "prisma">,
  actor: Actor,
  target: Parameters<typeof purgeClearedConversationMemory>[2],
  outcome: Awaited<ReturnType<typeof purgeClearedConversationMemory>>,
) {
  if (target.kind !== "bot" || !deps.memoryProviders?.hasNonRetainingProfile) return undefined;
  const nonRetaining = await bestEffort(
    "describe cleared memory profile",
    deps.memoryProviders.hasNonRetainingProfile(actor.spaceId, target.botId),
  );
  if (!nonRetaining) return undefined;
  const legacyUnresolved = await bestEffort(
    "check historical memory obligations",
    deps.prisma.legacyMemoryHistoryCleanup.count({
      where: { spaceId: actor.spaceId, botId: target.botId, threadId: target.threadId },
    }),
  );
  return {
    profile: "non_retaining_queries",
    automaticRemoteHistoryWritten: false,
    deliberateMemoriesRetained: true,
    auditMetadataRetained: true,
    remotePurgePerformed: false,
    priorProviderCleanup:
      legacyUnresolved === 0 && outcome === "no_origin"
        ? "no_recorded_origin"
        : legacyUnresolved === 0 && outcome === "removed"
          ? "confirmed"
          : "not_confirmed",
  } as const;
}
