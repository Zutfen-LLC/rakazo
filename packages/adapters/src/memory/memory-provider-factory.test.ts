import { lookup } from "node:dns/promises";
import { afterEach, describe, expect, it, vi } from "vitest";
import { revalidateLocalServiceSettings } from "../network/local-service-endpoint.js";
import { createMemoryProvider, SpaceMemoryProviderResolver } from "./memory-provider-factory.js";

vi.mock("node:dns/promises", () => ({ lookup: vi.fn() }));

function resolverFor(
  plaintext: string,
  options: {
    provider?: string;
    mode?: "cloud" | "local";
    allowPrivateEndpoint?: boolean;
    baseUrl?: string;
  } = {},
) {
  vi.stubEnv("MCP_ALLOW_PRIVATE_ENDPOINT", options.allowPrivateEndpoint ? "true" : "false");
  const prisma = {
    bot: { findFirst: vi.fn(async () => ({ id: "bot-1", memoryScope: null })) },
    botMemoryConnection: { findUnique: vi.fn(async () => null) },
    spaceMemoryConfig: {
      findUnique: vi.fn(async () => ({
        id: "config-1",
        secretId: "secret-1",
        userId: "config-author",
        provider: options.provider ?? "supermemory",
        settings: {
          mode: options.mode ?? "cloud",
          baseUrl: options.baseUrl ?? "https://api.supermemory.ai",
        },
        defaultMemoryScope: "shared",
        secret: { id: "secret-1", ciphertext: "encrypted" },
      })),
    },
  };
  Object.assign(prisma, {
    $transaction: async (
      work: (tx: {
        $queryRaw: (query: TemplateStringsArray) => Promise<unknown>;
      }) => Promise<unknown>,
    ) =>
      work({
        $queryRaw: async (query) => {
          const statement = query.join("");
          if (statement.includes("FROM bot_memory_connections")) return [];
          if (statement.includes("FROM bots")) return [{ id: "bot-1", memoryScope: null }];
          if (statement.includes("FROM space_memory_configs"))
            return [await prisma.spaceMemoryConfig.findUnique()];
          if (statement.includes("FROM secrets"))
            return [(await prisma.spaceMemoryConfig.findUnique()).secret];
          throw new Error("Unexpected memory resolution query");
        },
      }),
  });
  const secrets = { load: vi.fn(() => plaintext) };
  return {
    resolver: new SpaceMemoryProviderResolver(prisma as never, secrets as never),
    secrets,
    prisma,
  };
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.resetAllMocks();
});

describe("SpaceMemoryProviderResolver", () => {
  it("uses the Space owner's account connection when the Space has none of its own", async () => {
    const { resolver, prisma, secrets } = resolverFor(
      JSON.stringify({
        provider: "supermemory",
        settings: { mode: "cloud", baseUrl: "https://api.supermemory.ai" },
        credentials: { apiKey: "fake-key" },
        defaultMemoryScope: "shared",
      }),
    );
    prisma.spaceMemoryConfig.findUnique.mockResolvedValue(null as never);
    const secret = {
      findFirst: vi.fn(async () => ({
        id: "account-secret",
        ciphertext: "sealed",
        createdAt: new Date(),
      })),
    };
    const spaceMember = {
      findMany: vi.fn(async () => [
        { userId: "member", role: "member" },
        { userId: "owner", role: "owner,admin" },
      ]),
    };
    Object.assign(prisma, { secret, spaceMember });

    expect(await resolver.resolve("space-1", "bot-1")).toMatchObject({ defaultScope: "shared" });
    expect(secret.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          userId: "owner",
          spaceId: null,
          organizationId: null,
          kind: "memory-provider-account",
          memoryCleanupUntil: null,
        },
      }),
    );
    expect(secrets.load).toHaveBeenCalledWith("sealed", "account-secret");
  });
  it("runs without memory when the owner's account record no longer reads as a connection", async () => {
    const { resolver, prisma } = resolverFor("not json");
    prisma.spaceMemoryConfig.findUnique.mockResolvedValue(null as never);
    Object.assign(prisma, {
      secret: {
        findFirst: vi.fn(async () => ({ id: "s", ciphertext: "c", createdAt: new Date() })),
      },
      spaceMember: { findMany: vi.fn(async () => [{ userId: "owner", role: "owner" }]) },
    });
    expect(await resolver.resolve("space-1", "bot-1")).toBeNull();
  });

  it("never resolves provider credentials without a bot identity", async () => {
    const { resolver, secrets } = resolverFor(JSON.stringify({ apiKey: "synthetic-canary" }));
    await expect(Reflect.apply(resolver.resolve, resolver, ["space-1"])).resolves.toBeNull();
    expect(secrets.load).not.toHaveBeenCalled();
  });

  it("keeps a run available when its custom secret cannot be opened without inheriting", async () => {
    const { resolver, prisma, secrets } = resolverFor(
      JSON.stringify({ apiKey: "synthetic-canary" }),
    );
    Object.assign(prisma, {
      bot: { findFirst: vi.fn(async () => ({ id: "bot-1" })) },
      botMemoryConnection: {
        findUnique: vi.fn(async () => ({
          mode: "CUSTOM",
          revision: "current",
          provider: "supermemory",
          settings: { mode: "cloud" },
          secretId: "custom-secret",
          defaultMemoryScope: "isolated",
        })),
      },
      secret: {
        findUnique: vi.fn(async () => ({
          id: "custom-secret",
          kind: "bot-memory-provider",
          spaceId: "space-1",
          ciphertext: "sealed",
        })),
      },
    });
    secrets.load.mockImplementation(() => {
      throw new Error("Synthetic secret service refused access");
    });
    await expect(resolver.resolve("space-1", "bot-1")).resolves.toBeNull();
    expect(prisma.spaceMemoryConfig.findUnique).not.toHaveBeenCalled();
  });

  it("does not load the Space secret for a disabled bot", async () => {
    const { resolver, prisma, secrets } = resolverFor(JSON.stringify({ apiKey: "space-only" }));
    Object.assign(prisma, {
      bot: { findFirst: vi.fn(async () => ({ id: "bot-1", spaceId: "space-1" })) },
      botMemoryConnection: {
        findUnique: vi.fn(async () => ({ mode: "DISABLED", revision: "revision-1" })),
      },
    });
    // Reflect.apply drives the existing resolver with the proposed bot selector at baseline too.
    await expect(
      Reflect.apply(resolver.resolve, resolver, ["space-1", "bot-1"]),
    ).resolves.toBeNull();
    expect(secrets.load).not.toHaveBeenCalled();
  });

  it("refuses a mismatched Space before reading any provider configuration", async () => {
    const { resolver, prisma, secrets } = resolverFor(JSON.stringify({ apiKey: "space-only" }));
    const findConnection = vi.fn();
    const findBot = vi.fn(async () => null);
    Object.assign(prisma, {
      bot: { findFirst: findBot },
      botMemoryConnection: { findUnique: findConnection },
    });
    await expect(resolver.resolve("other-space", "bot-1")).resolves.toBeNull();
    expect(findBot).toHaveBeenCalledWith({
      where: { id: "bot-1", spaceId: "other-space" },
      select: { id: true, memoryScope: true },
    });
    expect(findConnection).not.toHaveBeenCalled();
    expect(prisma.spaceMemoryConfig.findUnique).not.toHaveBeenCalled();
    expect(secrets.load).not.toHaveBeenCalled();
  });

  it("does not inherit after a custom credential has been deleted", async () => {
    const { resolver, prisma, secrets } = resolverFor(JSON.stringify({ apiKey: "space-only" }));
    Object.assign(prisma, {
      bot: { findFirst: vi.fn(async () => ({ id: "bot-1" })) },
      botMemoryConnection: {
        findUnique: vi.fn(async () => ({
          mode: "CUSTOM",
          revision: "revision-1",
          provider: "supermemory",
          settings: { mode: "cloud" },
          secretId: null,
        })),
      },
    });
    await expect(resolver.resolve("space-1", "bot-1")).resolves.toBeNull();
    expect(prisma.spaceMemoryConfig.findUnique).not.toHaveBeenCalled();
    expect(secrets.load).not.toHaveBeenCalled();
  });

  it("combines each bot's custom generation with its verified endpoint and credential", async () => {
    const { resolver, prisma, secrets } = resolverFor(JSON.stringify({ apiKey: "space-only" }));
    Object.assign(prisma, {
      bot: { findFirst: vi.fn(async () => ({ id: "verified" })) },
      botMemoryConnection: {
        findUnique: vi.fn(
          async ({
            where: {
              botId_spaceId: { botId },
            },
          }) => ({
            mode: "CUSTOM",
            revision: `revision-${botId}`,
            defaultMemoryScope: "shared",
            provider: "supermemory",
            settings: { mode: "cloud", baseUrl: "https://api.supermemory.ai" },
            secretId: `secret-${botId}`,
          }),
        ),
      },
      secret: {
        findUnique: vi.fn(async ({ where: { id } }) => ({
          id,
          spaceId: "space-1",
          kind: "bot-memory-provider",
          ciphertext: `ciphertext-${id}`,
        })),
      },
    });
    const [a, b, again] = await Promise.all([
      resolver.resolve("space-1", "a"),
      resolver.resolve("space-1", "b"),
      resolver.resolve("space-1", "a"),
    ]);
    expect(a?.defaultScope).toBe("shared");
    expect(b?.provider.connectionIdentity).toBeTruthy();
    expect(a?.provider.connectionIdentity).not.toBe(b?.provider.connectionIdentity);
    expect(a?.provider.connectionIdentity).toBe(again?.provider.connectionIdentity);
    expect(secrets.load).toHaveBeenCalledTimes(3);
    expect(secrets.load).toHaveBeenCalledWith("ciphertext-secret-a", "secret-a");
    expect(secrets.load).toHaveBeenCalledWith("ciphertext-secret-b", "secret-b");
    expect(prisma.spaceMemoryConfig.findUnique).not.toHaveBeenCalled();
  });

  it("versions cleanup by stored records, without invalidating it for learning options", async () => {
    const { resolver, prisma } = resolverFor(JSON.stringify({ apiKey: "fake-key" }), {
      provider: "hindsight",
    });
    const config = await prisma.spaceMemoryConfig.findUnique();
    const original = (await resolver.resolve("space-1", "bot-1"))!.provider.connectionIdentity;
    expect(original).toBeTruthy();
    expect((await resolver.resolve("space-1", "bot-1"))!.provider.connectionIdentity).toBe(
      original,
    );
    prisma.spaceMemoryConfig.findUnique.mockResolvedValue({
      ...config,
      settings: { ...config.settings, retainConversations: "false" },
    } as typeof config);
    expect((await resolver.resolve("space-1", "bot-1"))!.provider.connectionIdentity).toBe(
      original,
    );
    prisma.spaceMemoryConfig.findUnique.mockResolvedValue({
      ...config,
      secretId: "replacement-secret",
    });
    expect((await resolver.resolve("space-1", "bot-1"))!.provider.connectionIdentity).not.toBe(
      original,
    );
    prisma.spaceMemoryConfig.findUnique.mockResolvedValue({ ...config, id: "different-config" });
    expect((await resolver.resolve("space-2", "bot-1"))!.provider.connectionIdentity).not.toBe(
      original,
    );
  });
  it.each(["honcho", "supermemory", "hindsight"])(
    "disables %s without loading credentials when local DNS revalidation fails",
    async (provider) => {
      vi.mocked(lookup).mockRejectedValue(new Error("DNS unavailable"));
      const { resolver, secrets } = resolverFor(JSON.stringify({ apiKey: "fake-key" }), {
        provider,
        mode: "local",
        baseUrl: "http://memory.example.test:8000",
        allowPrivateEndpoint: true,
      });

      await expect(resolver.resolve("workspace-1", "bot-1")).resolves.toBeNull();
      expect(lookup).toHaveBeenCalled();
      expect(secrets.load).not.toHaveBeenCalled();
    },
  );

  it("gates and revalidates saved local Honcho endpoints like other local providers", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const local = { provider: "honcho", mode: "local" as const };

    const notOwner = resolverFor("honcho-admin-token", {
      ...local,
      baseUrl: "http://10.0.0.8:8000",
      allowPrivateEndpoint: false,
    });
    await expect(notOwner.resolver.resolve("workspace-1", "bot-1")).resolves.toBeNull();
    expect(notOwner.secrets.load).not.toHaveBeenCalled();

    const publicHost = resolverFor("honcho-admin-token", {
      ...local,
      baseUrl: "http://203.0.113.10:8000",
      allowPrivateEndpoint: true,
    });
    await expect(publicHost.resolver.resolve("workspace-1", "bot-1")).resolves.toBeNull();
    expect(publicHost.secrets.load).not.toHaveBeenCalled();

    const missingUrl = resolverFor("honcho-admin-token", {
      ...local,
      baseUrl: "",
      allowPrivateEndpoint: true,
    });
    await expect(missingUrl.resolver.resolve("workspace-1", "bot-1")).resolves.toBeNull();
    expect(missingUrl.secrets.load).not.toHaveBeenCalled();

    const owned = resolverFor(JSON.stringify({ apiKey: "honcho-admin-token" }), {
      ...local,
      baseUrl: "http://10.0.0.8:8000",
      allowPrivateEndpoint: true,
    });
    const configured = await owned.resolver.resolve("workspace-1", "bot-1");
    expect(configured?.provider.describe().id).toBe("honcho");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each([false, undefined])(
    "disables saved local configurations without explicit operator authorization: %s",
    async (allowPrivateEndpoint) => {
      const fetchMock = vi.fn();
      vi.stubGlobal("fetch", fetchMock);
      const { resolver, secrets } = resolverFor("sm_fake_key", {
        mode: "local",
        baseUrl: "http://127.0.0.1:8123/internal-action#",
        allowPrivateEndpoint,
      });

      await expect(resolver.resolve("workspace-1", "bot-1")).resolves.toBeNull();
      expect(secrets.load).not.toHaveBeenCalled();
      expect(fetchMock).not.toHaveBeenCalled();
    },
  );

  it("retains deployment-owner-configured local memory for Space members", async () => {
    const fetchMock = vi.fn().mockResolvedValue(Response.json({ results: [] }));
    vi.stubGlobal("fetch", fetchMock);
    const { resolver } = resolverFor("sm_fake_key", {
      mode: "local",
      baseUrl: "http://localhost:6767/memory/",
      allowPrivateEndpoint: true,
    });
    const configured = await resolver.resolve("workspace-1", "bot-1");
    await configured!.provider.recall(
      { query: "project", scope: "isolated", botId: "bot-1", limit: 1 },
      {
        operationId: "op-1",
        traceId: "trace-1",
        spaceId: "workspace-1",
        userId: "space-member",
        botId: "bot-1",
        signal: new AbortController().signal,
      },
    );
    expect(fetchMock.mock.calls[0]?.[0]).toBe(
      "http://localhost:6767/memory/ns/rakazo%3Abot-1/search",
    );
  });

  it("disables ambiguous persisted URLs even when the deployment owner configured them", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const { resolver } = resolverFor("sm_fake_key", {
      mode: "local",
      baseUrl: "http://127.0.0.1:8123/internal-action#",
      allowPrivateEndpoint: true,
    });
    await expect(resolver.resolve("workspace-1", "bot-1")).resolves.toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("loads generic JSON credential payloads", async () => {
    const { resolver } = resolverFor(JSON.stringify({ apiKey: "sm_json_key" }));

    const configured = await resolver.resolve("workspace-1", "bot-1");

    expect(configured?.provider.describe().id).toBe("supermemory");
    expect(configured?.defaultScope).toBe("shared");
  });

  it("keeps legacy raw Supermemory credentials usable after the schema migration", async () => {
    const { resolver } = resolverFor("sm_legacy_key");

    const configured = await resolver.resolve("workspace-1", "bot-1");

    expect(configured?.provider.describe().id).toBe("supermemory");
  });

  it("revalidates persisted provider endpoints before using decrypted credentials", async () => {
    const { resolver, secrets } = resolverFor("sm_fake_key", {
      mode: "local",
      baseUrl: "http://203.0.113.10:6767",
      allowPrivateEndpoint: true,
    });
    await expect(resolver.resolve("workspace-1", "bot-1")).resolves.toBeNull();
    expect(secrets.load).not.toHaveBeenCalled();

    // Saved before public servers were marked: still private, so a public answer is refused.
    vi.mocked(lookup).mockResolvedValue([{ address: "203.0.113.10", family: 4 }] as never);
    await expect(
      revalidateLocalServiceSettings({ mode: "local", baseUrl: "https://memory.example.com" }),
    ).rejects.toThrow(/private-network/);
    // Saved public: a private answer now is refused, whatever the operator setting.
    vi.mocked(lookup).mockResolvedValue([{ address: "10.0.0.5", family: 4 }] as never);
    await expect(
      revalidateLocalServiceSettings({
        mode: "local",
        baseUrl: "https://memory.example.com",
        endpointTrust: "public",
      }),
    ).rejects.toThrow(/public address/);

    // A public server over plain HTTP never receives the key.
    const refusedFetch = vi.fn();
    vi.stubGlobal("fetch", refusedFetch);
    const cleartext = createMemoryProvider(
      "supermemory",
      { mode: "local", baseUrl: "http://203.0.113.10:6767", endpointTrust: "public" },
      { apiKey: "sm_test_key" },
    );
    const refused = await cleartext.recall(
      { query: "project", scope: "isolated", botId: "bot-1", limit: 1 },
      {
        operationId: "op-1",
        traceId: "trace-1",
        spaceId: "workspace-1",
        userId: "user-1",
        signal: new AbortController().signal,
      },
    );
    expect(refused).toMatchObject({ ok: false, error: expect.stringMatching(/HTTPS/) });
    expect(refusedFetch).not.toHaveBeenCalled();

    const fetchMock = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ results: [] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );
    vi.stubGlobal("fetch", fetchMock);
    const provider = createMemoryProvider(
      "supermemory",
      { mode: "cloud", baseUrl: "https://memory.example.com" },
      { apiKey: "sm_test_key" },
    );

    await provider.recall(
      { query: "project", scope: "isolated", botId: "bot-1", limit: 1 },
      {
        operationId: "op-1",
        traceId: "trace-1",
        spaceId: "workspace-1",
        userId: "user-1",
        signal: new AbortController().signal,
      },
    );

    expect(fetchMock.mock.calls[0]?.[0]).toBe(
      "https://api.supermemory.ai/ns/rakazo%3Abot-1/search",
    );
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });
});
