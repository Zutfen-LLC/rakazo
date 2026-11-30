import { generateKeyPairSync, randomUUID } from "node:crypto";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { EncryptedSecretStore, SpaceMemoryProviderResolver } from "@rakazo/adapters";
import type { Actor } from "@rakazo/contracts";
import { asSystem, createDb, runAsTenant } from "@rakazo/db";
import { describe, expect, it, vi } from "vitest";
import {
  readBotMemoryProviderConfig,
  saveBotMemoryProviderConfig,
} from "./bot-memory-provider-config.js";

const databaseUrl = process.env.DATABASE_URL;
const ownerUrl = process.env.DATABASE_MIGRATION_URL;
const describePostgres =
  process.env.VERIFY_DATABASE && databaseUrl && ownerUrl ? describe : describe.skip;

describePostgres("principal-bound bot memory configuration", () => {
  it("reserves a principal once across simultaneous bot connects and admits only same-principal rotation", async () => {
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
    const calls = { sealed: 0, unexpected: 0 };
    const server = createServer((req, res) => {
      const principal = identity.get(req.headers.authorization?.replace(/^Bearer /, "") ?? "");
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
          scopes: ["read", "write"],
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
      if (req.url === "/v1/recall/privacy/v1" && req.method === "POST") {
        calls.sealed += 1;
        req.resume();
        return respond(200, {
          recall_log_id: randomUUID(),
          receipt_status: "disabled",
          receipt_id: null,
          working_set: "",
          item_count: 0,
          byte_count: 0,
          omitted_count: 0,
          items: [],
          recall_profile: "legacy",
        });
      }
      calls.unexpected += 1;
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
      email: "fixture@rakazo.test",
      isDeploymentOwner: false,
    };
    const orgId = randomUUID();
    const bots = [randomUUID(), randomUUID()] as const;
    const deps = {
      prisma: db.prisma,
      secrets,
      env: { mcpAllowPrivateEndpoint: true },
      botMemoryActivationReady: async () => true,
    };
    const scoped = <T>(work: () => Promise<T>) => runAsTenant(actor, work);
    const configure = (botId: string, apiKey: string, revision: string | null) =>
      scoped(() =>
        saveBotMemoryProviderConfig(deps, actor, {
          mode: "CUSTOM",
          provider: "engram",
          defaultMemoryScope: "isolated",
          revision,
          botId,
          settings: { baseUrl, bindingPrincipal: principalB, bindingTenant: randomUUID() },
          credentials: { apiKey },
        }),
      );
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
          id: randomUUID(),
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
      const competing = await Promise.allSettled(bots.map((botId) => configure(botId, keyA, null)));
      expect(competing.filter(({ status }) => status === "fulfilled")).toHaveLength(1);
      const firstBot = bots[competing[0]?.status === "fulfilled" ? 0 : 1];
      const secondBot = bots.find((id) => id !== firstBot)!;
      const refused = competing.find(({ status }) => status === "rejected");
      expect(refused).toMatchObject({
        reason: { message: "The memory principal is already bound or the connection changed." },
      });
      const first = await scoped(() => readBotMemoryProviderConfig(db.prisma, actor, firstBot));
      expect(first).toMatchObject({ mode: "CUSTOM", configured: true, settings: { baseUrl } });
      expect(JSON.stringify(first).includes(keyA)).toBe(false);
      expect(JSON.stringify(first).includes(principalA)).toBe(false);
      expect(JSON.stringify(first).includes(principalB)).toBe(false);
      const second = await configure(secondBot, keyB, null);
      expect(second.configured).toBe(true);
      const resolver = new SpaceMemoryProviderResolver(db.prisma, secrets);
      const before = await scoped(() => resolver.resolve(actor.spaceId, firstBot));
      expect(before).not.toBeNull();
      const ctx = {
        ...actor,
        botId: firstBot,
        operationId: "fixture",
        traceId: "fixture",
        signal: new AbortController().signal,
      };
      const recall = (connection: NonNullable<typeof before>) =>
        scoped(() =>
          connection.provider.recall(
            {
              query: "Synthetic harmless fixture query",
              botId: firstBot,
              limit: 3,
              scope: "isolated",
            },
            ctx,
          ),
        );
      await expect(recall(before!)).resolves.toMatchObject({ ok: true });
      await expect(configure(firstBot, keyB, first.revision)).rejects.toThrow(
        "does not belong to this bot",
      );
      const rotated = await configure(firstBot, keyRotation, first.revision);
      await expect(recall(before!)).resolves.toMatchObject({ ok: false });
      expect(calls.sealed).toBe(1);
      const after = await scoped(() => resolver.resolve(actor.spaceId, firstBot));
      expect(after).not.toBeNull();
      await expect(recall(after!)).resolves.toMatchObject({ ok: true });
      identity.delete(keyRotation);
      await expect(recall(after!)).resolves.toMatchObject({ ok: false, failureKind: "denied" });
      expect(calls).toEqual({ sealed: 2, unexpected: 0 });
      expect(rotated.revision).not.toBe(first.revision);
    } finally {
      vi.unstubAllEnvs();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await Promise.all([db.pool.end(), owner.pool.end()]);
    }
  });
});
