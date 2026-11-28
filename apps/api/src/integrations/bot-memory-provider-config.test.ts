import type { Actor } from "@rakazo/contracts";
import { describe, expect, it, vi } from "vitest";
import {
  readBotMemoryProviderConfig,
  saveBotMemoryProviderConfig,
} from "./bot-memory-provider-config.js";

const actor = { userId: "owner", spaceId: "space-a" } as Actor;

function fixture(role: string, bot: { id: string } | null) {
  const prisma = {
    $queryRaw: vi.fn(async () => [{ ready: false }]),
    spaceMember: { findUnique: vi.fn(async () => ({ role })) },
    bot: { findFirst: vi.fn(async () => bot) },
    botMemoryConnection: { findUnique: vi.fn(async () => null) },
  };
  return {
    prisma,
    read: (...args: [typeof prisma, Actor, string]) =>
      readBotMemoryProviderConfig(args[0] as never, args[1], args[2]),
  };
}

describe("readBotMemoryProviderConfig", () => {
  it("does not echo credential fields from stored provider settings", async () => {
    const { prisma, read } = fixture("owner", { id: "bot-a" });
    prisma.botMemoryConnection.findUnique.mockResolvedValueOnce({
      mode: "CUSTOM",
      revision: "revision-a",
      provider: "supermemory",
      secretId: "secret-a",
      settings: { mode: "cloud", apiKey: "synthetic-hidden-key", unknown: "hidden" },
    } as never);
    const response = await read(prisma, actor, "bot-a");
    expect(response).toMatchObject({ configured: true });
    expect(response.settings).toEqual({ mode: "cloud" });
    expect(JSON.stringify(response)).not.toContain("synthetic-hidden-key");
  });

  it("rejects configuration changes without mixed-fleet activation before secrets or probes", async () => {
    const { prisma } = fixture("owner", { id: "bot-a" });
    const prepareConnection = vi.fn();
    const secrets = { load: vi.fn(), put: vi.fn(), delete: vi.fn() };
    await expect(
      saveBotMemoryProviderConfig({ prisma: prisma as never, secrets, prepareConnection }, actor, {
        botId: "bot-a",
        revision: null,
        mode: "CUSTOM",
        defaultMemoryScope: "isolated",
        provider: "supermemory",
        settings: { mode: "cloud" },
        credentials: { apiKey: "synthetic-unused-key" },
      }),
    ).rejects.toThrow("Bot memory connections are not enabled");
    expect(prepareConnection).not.toHaveBeenCalled();
    expect(secrets.load).not.toHaveBeenCalled();
    expect(secrets.put).not.toHaveBeenCalled();
  });

  it("shows a legacy bot's unconfigured provider override as INHERIT", async () => {
    const { prisma, read } = fixture("owner", { id: "bot-a" });
    await expect(read(prisma, actor, "bot-a")).resolves.toMatchObject({
      mode: "INHERIT",
      revision: null,
    });
  });

  it("denies members before retrieving a bot configuration", async () => {
    const { prisma, read } = fixture("member", { id: "bot-a" });
    await expect(read(prisma, actor, "bot-a")).rejects.toThrow();
    expect(prisma.bot.findFirst).not.toHaveBeenCalled();
    expect(prisma.botMemoryConnection.findUnique).not.toHaveBeenCalled();
  });

  it("checks the bot belongs to the authenticated Space before fetching config", async () => {
    const { prisma, read } = fixture("owner", null);
    await expect(read(prisma, actor, "foreign-bot")).rejects.toThrow();
    expect(prisma.bot.findFirst).toHaveBeenCalledWith({
      where: { id: "foreign-bot", spaceId: "space-a", archivedAt: null },
      select: { id: true },
    });
    expect(prisma.botMemoryConnection.findUnique).not.toHaveBeenCalled();
  });
});
