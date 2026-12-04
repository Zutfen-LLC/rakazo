import type { Actor } from "@rakazo/contracts";
import { describe, expect, it, vi } from "vitest";
import {
  readBotMemoryProviderConfig,
  saveBotMemoryProviderConfig,
} from "./bot-memory-provider-config.js";
import { persistMemoryProviderConfig } from "./memory-provider-config.js";

const actor = { userId: "owner", spaceId: "space-a" } as Actor;

function fixture(role: string, bot: { id: string } | null) {
  const prisma = {
    $queryRaw: vi.fn(async () => [{ ready: false }]),
    spaceMember: { findUnique: vi.fn(async () => ({ role })) },
    spaceMemoryConfig: { findUnique: vi.fn(async () => null) },
    accountMemoryProvider: { findUnique: vi.fn(async () => null) },
    bot: { findFirst: vi.fn(async () => bot) },
    botMemoryConnection: { findUnique: vi.fn(async () => null) },
  };
  return {
    prisma,
    read: (...args: [typeof prisma, Actor, string]) =>
      readBotMemoryProviderConfig(args[0] as never, args[1], args[2]),
  };
}

describe("bot-only memory providers", () => {
  it("rejects a Space default before processing credentials or making a probe", async () => {
    const { prisma } = fixture("owner", { id: "bot-a" });
    const classifySettings = vi.fn();
    const prepareConnection = vi.fn();
    const secrets = { load: vi.fn(), put: vi.fn(), delete: vi.fn() };
    await expect(
      persistMemoryProviderConfig(
        { prisma: prisma as never, secrets, classifySettings, prepareConnection },
        actor,
        {
          provider: "engram",
          settings: { baseUrl: "https://memory.example.test" },
          credentials: { apiKey: "synthetic-never-sent" },
          defaultMemoryScope: "isolated",
        },
      ),
    ).rejects.toThrow("only be connected to an individual bot");
    expect(classifySettings).not.toHaveBeenCalled();
    expect(prepareConnection).not.toHaveBeenCalled();
    expect(secrets.put).not.toHaveBeenCalled();
  });
});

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

  it("does not probe a saved credential revoked before the setup transaction starts", async () => {
    const { prisma } = fixture("owner", { id: "bot-a" });
    const existing = {
      mode: "CUSTOM",
      revision: "revision-before",
      provider: "supermemory",
      secretId: "secret-a",
      settings: { mode: "cloud" },
      secret: {
        id: "secret-a",
        kind: "bot-memory-provider",
        spaceId: actor.spaceId,
        ciphertext: "sealed-fixture",
      },
    };
    prisma.botMemoryConnection.findUnique.mockResolvedValueOnce(existing as never);
    const tx = {
      ...prisma,
      $queryRaw: vi.fn(async () => [{ id: "bot-a" }]),
      botMemoryConnection: {
        findUnique: vi.fn(async () => ({
          mode: "DISABLED",
          revision: "revision-after",
          secretId: null,
          secret: null,
        })),
      },
    };
    Object.assign(prisma, { $transaction: (work: (tx: unknown) => Promise<unknown>) => work(tx) });
    const secrets = {
      load: vi.fn(async () => JSON.stringify({ apiKey: "synthetic-fixture-key" })),
      put: vi.fn(async () => ({
        id: "unused-fixture",
        ciphertext: "sealed-fixture",
        ref: "sealed-fixture",
      })),
      delete: vi.fn(),
    };
    const prepareConnection = vi.fn(async () => ({
      provider: "supermemory",
      settings: { mode: "cloud" },
      credentials: { apiKey: "synthetic-fixture-key" },
    }));
    await expect(
      saveBotMemoryProviderConfig(
        {
          prisma: prisma as never,
          secrets,
          prepareConnection,
          botMemoryActivationReady: async () => true,
        },
        actor,
        {
          botId: "bot-a",
          revision: "revision-before",
          mode: "CUSTOM",
          provider: "supermemory",
          settings: { mode: "cloud" },
          credentials: {},
          defaultMemoryScope: "shared",
        },
      ),
    ).rejects.toThrow("The memory connection changed");
    expect(secrets.load).not.toHaveBeenCalled();
    expect(prepareConnection).not.toHaveBeenCalled();
    expect(secrets.put).not.toHaveBeenCalled();
  });

  it("keeps the original secret generation on a same-target settings-only edit", async () => {
    const { prisma } = fixture("owner", { id: "bot-a" });
    const existing = {
      mode: "CUSTOM",
      revision: "revision-before",
      provider: "supermemory",
      secretId: "secret-a",
      settings: { mode: "cloud" },
      defaultMemoryScope: "isolated",
      secret: {
        id: "secret-a",
        kind: "bot-memory-provider",
        spaceId: actor.spaceId,
        ciphertext: "sealed-fixture",
      },
    };
    prisma.botMemoryConnection.findUnique.mockResolvedValueOnce(existing as never);
    const upsert = vi.fn(async ({ update }) => ({ ...existing, ...update }));
    const tx = {
      ...prisma,
      $queryRaw: vi.fn(async (sql: TemplateStringsArray) =>
        sql.join("").includes("FROM secrets") ? [existing.secret] : [{ id: "bot-a" }],
      ),
      botMemoryConnection: { findUnique: vi.fn(async () => existing), upsert },
    };
    Object.assign(prisma, { $transaction: (work: (tx: unknown) => Promise<unknown>) => work(tx) });
    const secrets = {
      load: vi.fn(async () => JSON.stringify({ apiKey: "synthetic-fixture-key" })),
      put: vi.fn(),
      delete: vi.fn(),
    };
    const prepareConnection = vi.fn(async (input) => ({
      provider: input.provider,
      settings: input.settings,
      credentials: input.credentials,
    }));
    await expect(
      saveBotMemoryProviderConfig(
        {
          prisma: prisma as never,
          secrets,
          prepareConnection,
          botMemoryActivationReady: async () => true,
        },
        actor,
        {
          botId: "bot-a",
          revision: "revision-before",
          mode: "CUSTOM",
          provider: "supermemory",
          settings: { mode: "cloud" },
          credentials: {},
          defaultMemoryScope: "shared",
        },
      ),
    ).resolves.toMatchObject({ mode: "CUSTOM", defaultMemoryScope: "shared" });
    expect(upsert).toHaveBeenCalledWith(
      expect.objectContaining({ update: expect.objectContaining({ secretId: existing.secretId }) }),
    );
    expect(secrets.put).not.toHaveBeenCalled();
    expect(secrets.delete).not.toHaveBeenCalled();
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
