import { purgeClearedConversationMemory } from "@rakazo/adapters";
import type { Actor } from "@rakazo/contracts";
import type { RouterDeps } from "../router.js";
import { computerContext } from "../routes/shared.js";

export async function purgeClearedThreadMemory(
  deps: Pick<RouterDeps, "prisma" | "memoryProviders" | "jobs">,
  actor: Actor,
  target: Parameters<typeof purgeClearedConversationMemory>[2],
  _historyCompactionGeneration: number,
): Promise<void> {
  await purgeClearedConversationMemory(
    deps,
    computerContext(
      actor,
      target.kind === "group" ? (target.memberBotIds[0] ?? "") : target.botId,
      `thread-clear:${target.threadId}`,
    ),
    target,
  );
}
