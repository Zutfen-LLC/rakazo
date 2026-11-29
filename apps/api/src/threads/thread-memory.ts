import { purgeClearedConversationMemory } from "@rakazo/adapters";
import type { Actor } from "@rakazo/contracts";
import type { RouterDeps } from "../router.js";
import { computerContext } from "../routes/shared.js";

export function purgeClearedThreadMemory(
  deps: Pick<RouterDeps, "memoryProviders">,
  actor: Actor,
  target: Parameters<typeof purgeClearedConversationMemory>[2],
): Promise<void> {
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
