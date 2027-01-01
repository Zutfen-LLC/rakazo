import { createHash, generateKeyPairSync, randomUUID } from "node:crypto";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { createRouterClient } from "@orpc/server";
import { EncryptedSecretStore } from "@rakazo/adapters";
import type { Actor } from "@rakazo/contracts";
import { asSystem, createDb } from "@rakazo/db";
import { describe, expect, it, vi } from "vitest";
import type { RouterDeps } from "../router.js";
import { createRouter } from "../router.js";

const databaseUrl = process.env.DATABASE_URL;
const ownerUrl = process.env.DATABASE_MIGRATION_URL;
const describePostgres =
  process.env.R01_ACTIVATION_DISPOSABLE_DATABASE_URL && databaseUrl && ownerUrl
    ? describe
    : describe.skip;

describePostgres("principal-bound bot memory configuration", () => {
  it("reserves a principal once across simultaneous bot connects and admits only same-principal rotation", async () => {
    const expected = new URL(process.env.R01_ACTIVATION_DISPOSABLE_DATABASE_URL!);
    if (
      expected.hostname !== "127.0.0.1" ||
      expected.pathname !== "/r01_activation_fixture" ||
      ownerUrl !== expected.href ||
      new URL(databaseUrl!).host !== expected.host ||
      new URL(databaseUrl!).pathname !== expected.pathname ||
      databaseUrl === ownerUrl
    ) {
      throw new Error("The principal test requires its own explicitly named loopback database");
    }
    const tenantId = randomUUID();
    const principalA = randomUUID();
    const principalB = randomUUID();
    const keyA = "engr_synthetic_same_principal_a";
    const keyRotation = "engr_synthetic_same_principal_rotated";
    const keyB = "engr_synthetic_distinct_principal_b";
    const identity = new Map([
      [keyA, principalA],
      [keyRotation, principalA],
      [keyB, principalB],
    ]);
    const { publicKey } = generateKeyPairSync("rsa", {
      modulusLength: 2048,
      publicKeyEncoding: { format: "der", type: "spki" },
      privateKeyEncoding: { format: "pem", type: "pkcs8" },
    });
    const calls: string[] = [];
    const excessKey = "synthetic-privileged-key";
    identity.set(excessKey, principalA);
    const server = createServer((req, res) => {
      calls.push(`${req.method} ${req.url}`);
      const supplied = req.headers.authorization?.replace(/^Bearer /, "") ?? "";
      const principal = identity.get(supplied);
      const respond = (status: number, body: unknown) => {
        res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
        res.end(JSON.stringify(body));
      };
      if (!principal) return respond(401, { detail: "Unauthorized" });
      if (req.url === "/whoami" && req.method === "GET") {
        return respond(200, {
          principal_id: principal,
          tenant_id: tenantId,
          principal_type: "agent",
          scopes: supplied === excessKey ? ["read", "write", "admin"] : ["read", "write"],
          api_key_id: randomUUID(),
          memory_profile: null,
        });
      }
      if (req.url === "/v1/recall/privacy-capability" && req.method === "GET") {
        return respond(200, {
          contract: "semantic-recall-sealed-v1",
          ready: true,
          public_key: publicKey.toString("base64"),
        });
      }
      return respond(404, {});
    });
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", resolve);
    });
    const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    vi.stubEnv("SEMANTIC_MEMORY_TRUSTED_ORIGINS", baseUrl);
    vi.stubEnv("MCP_ALLOW_PRIVATE_ENDPOINT", "true");

    const db = createDb(databaseUrl!, { encryptContent: false });
    const owner = createDb(ownerUrl!, { encryptContent: false });
    const setup = asSystem(owner.prisma);
    const secrets = new EncryptedSecretStore("fixture-only-key");
    const actor: Actor = {
      userId: randomUUID(),
      spaceId: randomUUID(),
      email: `fixture-${tenantId}@rakazo.test`,
      isDeploymentOwner: false,
    };
    const orgId = randomUUID();
    const membershipId = randomUUID();
    const bots = [randomUUID(), randomUUID()] as const;
    const otherSpace = randomUUID();
    const foreignBot = randomUUID();
    const signal = vi.fn();
    const memory = (current: Actor, allowPrivate = true) =>
      createRouterClient(
        createRouter({
          prisma: db.prisma,
          secrets,
          env: { mcpAllowPrivateEndpoint: allowPrivate },
          events: { publishSpaceChange: signal },
        } as unknown as RouterDeps),
        { context: { actor: current, spacePaused: false } },
      ).memory;
    const rpc = memory(actor);
    const configure = (botId: string, apiKey: string, revision: string | null, client = rpc) =>
      client.saveBotProviderConfig({
        mode: "CUSTOM",
        provider: "engram",
        defaultMemoryScope: "isolated",
        revision,
        botId,
        settings: { baseUrl, bindingPrincipal: principalB, bindingTenant: randomUUID(), apiKey },
        credentials: { apiKey },
      });
    const configRow = (botId: string) =>
      setup.botMemoryConnection.findUniqueOrThrow({
        where: { botId_spaceId: { botId, spaceId: actor.spaceId } },
      });
    try {
      await setup.user.create({
        data: { id: actor.userId, name: "Fixture owner", email: actor.email },
      });
      await setup.organization.create({
        data: { id: orgId, name: "Fixture organization", slug: orgId, createdAt: new Date() },
      });
      await setup.member.create({
        data: {
          id: randomUUID(),
          organizationId: orgId,
          userId: actor.userId,
          role: "owner",
          createdAt: new Date(),
        },
      });
      await setup.space.create({
        data: {
          id: actor.spaceId,
          organizationId: orgId,
          name: "Fixture space",
          createdByUserId: actor.userId,
        },
      });
      await setup.spaceMember.create({
        data: {
          id: membershipId,
          spaceId: actor.spaceId,
          organizationId: orgId,
          userId: actor.userId,
          role: "owner",
          createdAt: new Date(),
        },
      });
      await setup.bot.createMany({
        data: bots.map((id) => ({
          id,
          name: id,
          color: "blue",
          spaceId: actor.spaceId,
          userId: actor.userId,
        })),
      });
      await setup.space.create({
        data: {
          id: otherSpace,
          organizationId: orgId,
          name: "Other Space",
          createdByUserId: actor.userId,
        },
      });
      await setup.spaceMember.create({
        data: {
          id: randomUUID(),
          spaceId: otherSpace,
          organizationId: orgId,
          userId: actor.userId,
          role: "owner",
          createdAt: new Date(),
        },
      });
      await setup.bot.create({
        data: {
          id: foreignBot,
          name: "Foreign bot",
          color: "blue",
          spaceId: otherSpace,
          userId: actor.userId,
        },
      });
      await expect(rpc.botProviderConfig({ botId: foreignBot })).rejects.toThrow();
      await expect(configure(foreignBot, keyA, null)).rejects.toThrow();
      await expect(
        memory({ ...actor, spaceId: otherSpace }).botProviderConfig({ botId: foreignBot }),
      ).resolves.toMatchObject({ mode: "INHERIT", revision: null });
      await setup.spaceMember.update({ where: { id: membershipId }, data: { role: "member" } });
      await expect(configure(bots[0], keyA, null)).rejects.toThrow();
      expect(calls).toEqual([]);
      await expect(configRow(bots[0])).rejects.toMatchObject({ code: "P2025" });
      await setup.spaceMember.update({ where: { id: membershipId }, data: { role: "owner" } });
      await expect(
        rpc.connectProvider({
          scope: "space",
          provider: "engram",
          settings: { baseUrl },
          credentials: { apiKey: keyA },
        }),
      ).rejects.toThrow("requires a bot connection");
      await expect(configure(bots[0], keyA, null, memory(actor, false))).rejects.toThrow(
        "This deployment does not allow private memory endpoints.",
      );
      vi.stubEnv("SEMANTIC_MEMORY_TRUSTED_ORIGINS", "");
      await expect(configure(bots[0], keyA, null)).rejects.toThrow("refused authorization");
      vi.stubEnv("SEMANTIC_MEMORY_TRUSTED_ORIGINS", baseUrl);
      expect(calls).toEqual([]);
      await expect(configure(bots[0], excessKey, null)).rejects.toThrow("refused authorization");
      expect(calls).toEqual(["GET /whoami"]);
      await expect(
        rpc.saveBotProviderConfig({
          mode: "CUSTOM",
          provider: "engram",
          defaultMemoryScope: "isolated",
          revision: null,
          botId: bots[0],
          settings: { baseUrl, workspace: keyA },
          credentials: { apiKey: keyA },
        }),
      ).rejects.toThrow("Memory settings must not contain credentials");
      expect(calls).toEqual(["GET /whoami"]);
      const botOnly = expect.objectContaining({ id: "engram", botOnly: true });
      expect(await rpc.providers({ scope: "bot" })).toContainEqual(botOnly);
      expect(await rpc.providers()).not.toContainEqual(botOnly);

      const competing = await Promise.allSettled(bots.map((botId) => configure(botId, keyA, null)));
      expect(competing.filter(({ status }) => status === "fulfilled")).toHaveLength(1);
      const firstBot = bots[competing[0]?.status === "fulfilled" ? 0 : 1];
      const secondBot = bots.find((id) => id !== firstBot)!;
      expect(competing.find(({ status }) => status === "rejected")).toMatchObject({
        reason: { message: "The memory principal is already bound or the connection changed." },
      });
      const first = await rpc.botProviderConfig({ botId: firstBot });
      expect(first).toEqual({
        mode: "CUSTOM",
        revision: expect.any(String),
        provider: "engram",
        settings: { baseUrl },
        defaultMemoryScope: "isolated",
        configured: true,
      });
      const before = await configRow(firstBot);
      expect(before).toMatchObject({
        principalBinding: createHash("sha256")
          .update(JSON.stringify(["engram", `${tenantId}:${principalA}`]))
          .digest("hex"),
        secretId: expect.any(String),
      });
      const callsBeforeStale = calls.length;
      await expect(configure(secondBot, keyB, first.revision)).rejects.toThrow(
        "The memory connection changed",
      );
      expect(calls).toHaveLength(callsBeforeStale);
      await expect(configure(firstBot, keyB, first.revision)).rejects.toThrow(
        "does not belong to this bot",
      );
      expect(await configRow(firstBot)).toEqual(before);
      expect((await configure(secondBot, keyB, null)).configured).toBe(true);
      const unchanged = await rpc.saveBotProviderConfig({
        botId: firstBot,
        revision: first.revision,
        mode: "CUSTOM",
        provider: "engram",
        defaultMemoryScope: "shared",
        settings: { baseUrl },
        credentials: {},
      });
      expect(unchanged.revision).not.toBe(first.revision);
      expect(unchanged.defaultMemoryScope).toBe("shared");
      expect((await configRow(firstBot)).secretId).toBe(before.secretId);
      const rotations = await Promise.allSettled([
        configure(firstBot, keyRotation, unchanged.revision),
        configure(firstBot, keyRotation, unchanged.revision),
      ]);
      const won = rotations.filter((result) => result.status === "fulfilled");
      expect(won).toHaveLength(1);
      expect(rotations.find(({ status }) => status === "rejected")).toMatchObject({
        reason: { message: "The memory connection changed. Open its settings again." },
      });
      const rotated = won[0]!.value;
      expect(
        await setup.secret.count({
          where: {
            spaceId: actor.spaceId,
            kind: "bot-memory-provider",
            memoryCleanupUntil: null,
          },
        }),
      ).toBe(2);
      const after = await configRow(firstBot);
      expect(after.principalBinding).toBe(before.principalBinding);
      expect(after.secretId).not.toBe(before.secretId);
      expect(rotated.revision).not.toBe(unchanged.revision);
      expect(
        await setup.secret.findUniqueOrThrow({ where: { id: before.secretId! } }),
      ).toMatchObject({
        id: before.secretId,
        memoryCleanupUntil: expect.any(Date),
      });
      // The exact outgoing credential must be locked before the connection is rewritten.
      const disable = () =>
        rpc.saveBotProviderConfig({
          botId: firstBot,
          revision: rotated.revision,
          mode: "DISABLED",
        });
      const secretBeforeWait = await setup.secret.findUniqueOrThrow({
        where: { id: after.secretId! },
      });
      const holder = await owner.pool.connect();
      let pending: Promise<PromiseSettledResult<Awaited<ReturnType<typeof disable>>>[]> | undefined;
      try {
        await holder.query("BEGIN");
        await holder.query("SELECT id FROM secrets WHERE id = $1 FOR NO KEY UPDATE", [
          after.secretId,
        ]);
        const {
          rows: [backend],
        } = await holder.query<{ pid: number }>("SELECT pg_backend_pid() AS pid");
        pending = Promise.allSettled([disable()]);
        const waitingQuery = await vi.waitFor(async () => {
          const { rows } = await owner.pool.query<{ query: string }>(
            `SELECT query FROM pg_stat_activity
             WHERE $1 = ANY(pg_blocking_pids(pid)) AND datname = current_database()
               AND usename = $2 AND wait_event_type = 'Lock' AND query ~* '(from|update) "?secrets"?'`,
            [backend!.pid, new URL(databaseUrl!).username],
          );
          expect(rows).toHaveLength(1);
          return rows[0]!.query;
        });
        expect(waitingQuery).toContain('FROM "secrets"');
        await holder.query("UPDATE secrets SET ciphertext = $1 WHERE id = $2", [
          "fixture-only-replacement",
          after.secretId,
        ]);
        await holder.query("COMMIT");
      } finally {
        await holder.query("ROLLBACK");
        holder.release();
        await pending;
      }
      expect(await pending).toMatchObject([
        {
          status: "rejected",
          reason: { message: "The memory credential changed. Open its settings again." },
        },
      ]);
      expect(await configRow(firstBot)).toEqual(after);
      await setup.secret.update({
        where: { id: secretBeforeWait.id },
        data: { ciphertext: secretBeforeWait.ciphertext },
      });
      const disabled = await disable();
      expect(disabled).toMatchObject({ mode: "DISABLED", configured: false });
      expect(await configRow(firstBot)).toMatchObject({
        principalBinding: before.principalBinding,
        secretId: null,
      });
      expect(
        await setup.secret.findUniqueOrThrow({ where: { id: after.secretId! } }),
      ).toMatchObject({
        id: after.secretId,
        memoryCleanupUntil: expect.any(Date),
      });
      expect(
        calls.every(
          (call) => call === "GET /whoami" || call === "GET /v1/recall/privacy-capability",
        ),
      ).toBe(true);
      expect(signal.mock.calls).toEqual(Array.from({ length: 5 }, () => [actor.spaceId, "memory"]));
    } finally {
      vi.unstubAllEnvs();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await Promise.all([db.pool.end(), owner.pool.end()]);
    }
  });
});
