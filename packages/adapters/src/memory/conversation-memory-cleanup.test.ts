import { describe, expect, it, vi } from "vitest";
import {
  purgeClearedConversationMemory,
  retryConversationMemoryPurge,
} from "./conversation-memory-cleanup.js";

const context = {
  spaceId: "space-1",
  userId: "user-1",
  botId: "bot-1",
  traceId: "clear",
  operationId: "clear",
  signal: new AbortController().signal,
};
const target = { kind: "bot", botId: "bot-1", threadId: "deleted-thread" } as const;

describe("purgeClearedConversationMemory", () => {
  it("does not substitute a current provider when retirement authority is unavailable", async () => {
    const purgeHistory = vi.fn();
    const resolve = vi.fn(async () => ({ provider: { purgeHistory } }));
    await purgeClearedConversationMemory(
      { memoryProviders: { resolve } as never },
      context,
      target,
    );
    expect(resolve).not.toHaveBeenCalled();
    expect(purgeHistory).not.toHaveBeenCalled();
  });

  it("keeps the local clear committed when its direct cleanup attempt cannot finish", async () => {
    const resolve = vi.fn();
    const removeRetiredHistory = vi.fn().mockRejectedValue(new Error("store unavailable"));
    await expect(
      purgeClearedConversationMemory(
        { memoryProviders: { resolve, removeRetiredHistory } },
        context,
        target,
      ),
    ).resolves.toBeUndefined();
    expect(removeRetiredHistory).toHaveBeenCalledExactlyOnceWith(context, target);
    expect(resolve).not.toHaveBeenCalled();
  });
});

it("preserves a legacy target as unknown without copying the identity or reissuing a purge", async () => {
  const createMany = vi.fn();
  await retryConversationMemoryPurge(
    { prisma: { legacyMemoryHistoryCleanup: { createMany } } as never },
    {
      spaceId: "space-1",
      userId: "user-1",
      botId: "bot-1",
      threadId: "deleted-thread",
      generations: [2, 3, 3],
      connectionIdentity: "old-connection-assertion",
    },
  );
  expect(createMany).toHaveBeenCalledExactlyOnceWith({
    data: [
      { spaceId: "space-1", botId: "bot-1", threadId: "deleted-thread", generation: 2 },
      { spaceId: "space-1", botId: "bot-1", threadId: "deleted-thread", generation: 3 },
    ],
    skipDuplicates: true,
  });
});
