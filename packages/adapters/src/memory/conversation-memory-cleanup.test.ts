import { createHash } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { createHindsightProvider } from "../providers/memory/hindsight/hindsight-memory-provider.js";
import {
  purgeClearedConversationMemory,
  retryConversationMemoryPurge,
} from "./conversation-memory-cleanup.js";
import type { MemoryProviderResolver } from "./memory-provider-factory.js";

const payload = {
  spaceId: "space-1",
  userId: "user-1",
  botId: "bot-1",
  threadId: "deleted-thread",
  generations: [2, 3],
  connectionIdentity: "original-connection",
};

function fixture(connectionIdentity = payload.connectionIdentity) {
  const purgeHistory = vi.fn(async (_request: unknown, _context: unknown) => ({
    ok: true as boolean,
    error: "provider unavailable",
  }));
  const resolve = vi.fn(async () => ({ provider: { connectionIdentity, purgeHistory } }));
  const deps = { memoryProviders: { resolve } as unknown as MemoryProviderResolver };
  return { deps, purgeHistory, resolve };
}

describe("purgeClearedConversationMemory", () => {
  it("does not substitute a current provider when retirement authority is unavailable", async () => {
    const { purgeHistory, resolve } = fixture();
    await purgeClearedConversationMemory(
      { prisma: {} as never, memoryProviders: { resolve } as never, jobs: { enqueue: vi.fn() } },
      { ...payload, operationId: "clear", traceId: "clear", signal: new AbortController().signal },
      { kind: "bot", botId: payload.botId, threadId: payload.threadId },
      3,
    );
    expect(resolve).not.toHaveBeenCalled();
    expect(purgeHistory).not.toHaveBeenCalled();
  });

  it("purges each group's learner only with its own connection, including a past participant", async () => {
    const { purgeHistory: activePurge } = fixture("active-connection");
    const { purgeHistory: pastPurge } = fixture("past-connection");
    const resolve = vi.fn(async (_spaceId: string, botId?: string) => ({
      provider: {
        connectionIdentity: botId === "past" ? "past-connection" : "active-connection",
        describe: () => ({ capabilities: { purgesByThread: true } }),
        purgeHistory: botId === "past" ? pastPurge : activePurge,
      },
    }));
    const enqueue = vi.fn();
    const prisma = { run: { findMany: vi.fn(async () => [{ botId: "past" }]) } };
    await purgeClearedConversationMemory(
      { prisma: prisma as never, memoryProviders: { resolve } as never, jobs: { enqueue } },
      { ...payload, operationId: "clear", traceId: "clear", signal: new AbortController().signal },
      { kind: "group", memberBotIds: ["active"], threadId: "group" },
      3,
    );
    expect(resolve.mock.calls).toEqual([
      ["space-1", "active"],
      ["space-1", "past"],
    ]);
    expect(activePurge).toHaveBeenCalledExactlyOnceWith(
      { botId: "active", threadId: "group", generations: [2, 3] },
      expect.objectContaining({ spaceId: "space-1", botId: "active" }),
    );
    expect(pastPurge).toHaveBeenCalledExactlyOnceWith(
      { botId: "past", threadId: "group", generations: [2, 3] },
      expect.objectContaining({ spaceId: "space-1", botId: "past" }),
    );
  });
});

describe("retryConversationMemoryPurge", () => {
  it("purges captured generations after deletion without looking up the old thread or run", async () => {
    const { deps, purgeHistory, resolve } = fixture();
    await retryConversationMemoryPurge(deps, payload);
    expect(resolve).toHaveBeenCalledWith(payload.spaceId, payload.botId);
    expect(purgeHistory).toHaveBeenCalledWith(
      { botId: payload.botId, threadId: payload.threadId, generations: [2, 3] },
      expect.objectContaining({
        spaceId: payload.spaceId,
        userId: payload.userId,
        botId: payload.botId,
      }),
    );
  });

  it("retries a pre-upgrade purge bound to the saved trailing-slash URL", async () => {
    const baseUrl = "http://127.0.0.1:8888/";
    const legacy = createHash("sha256")
      .update(JSON.stringify(["version-1", baseUrl]))
      .digest("hex");
    const provider = createHindsightProvider({ mode: "local", baseUrl }, {}, "version-1");
    const { deps, purgeHistory } = fixture(provider.connectionIdentity);
    await retryConversationMemoryPurge(deps, { ...payload, connectionIdentity: legacy });
    expect(purgeHistory).toHaveBeenCalledTimes(1);
  });

  it("never sends the old purge through a replacement connection", async () => {
    const { deps, purgeHistory } = fixture("replacement-connection");
    await retryConversationMemoryPurge(deps, payload);
    expect(purgeHistory).not.toHaveBeenCalled();
  });

  it("throws incomplete cleanup so the native queue retries it", async () => {
    const { deps, purgeHistory } = fixture();
    purgeHistory.mockResolvedValueOnce({ ok: false, error: "provider unavailable" });
    await expect(retryConversationMemoryPurge(deps, payload)).rejects.toThrow(
      "Semantic memory purge failed",
    );
    await expect(retryConversationMemoryPurge(deps, payload)).resolves.toBeUndefined();
    expect(purgeHistory).toHaveBeenCalledTimes(2);
  });
});
