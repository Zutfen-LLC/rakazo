import { generateKeyPairSync, randomBytes, randomUUID } from "node:crypto";
import type { ServerResponse } from "node:http";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { createRouterClient } from "@orpc/server";
import {
  EncryptedSecretStore,
  GraphileJobPublisher,
  provisionBotMemory,
  retryBotMemoryRetirement,
} from "@rakazo/adapters";
import type { Actor } from "@rakazo/contracts";
import { BOT_COLORS } from "@rakazo/contracts";
import type { PrismaClient } from "@rakazo/db";
import { asSystem, createDb, createThreadEvents, runAsTenant } from "@rakazo/db";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { RouterDeps } from "../router.js";
import { createRouter } from "../router.js";

const databaseUrl = process.env.DATABASE_URL;
const ownerUrl = process.env.DATABASE_MIGRATION_URL;
const enabled = process.env.VERIFY_DATABASE && databaseUrl && ownerUrl && databaseUrl !== ownerUrl;
const TOKEN = `engapp_${"A".repeat(22)}_${"b".repeat(43)}`;

interface FakeAgent {
  principal: string;
  generation: number;
  state: "ready" | "claimed";
  key: string;
  inactive?: boolean;
}

/** Engram's provisioning and identity routes, holding just enough state to be retried against. */
class FakeEngram {
  readonly tenant = randomUUID();
  readonly agents = new Map<string, FakeAgent>();
  readonly nicknames: string[] = [];
  readonly fenced = new Set<string>();
  seats = 10;
  revoked = false;
  loseNextClaim = false;
  wrongIdentity = false;
  reactivations = 0;
  retirementStatus = 204;
  refusedLatePuts = 0;
  private putGate?: { arrived: () => void; release: Promise<void> };
  readonly url: Promise<string>;
  private readonly publicKey = generateKeyPairSync("rsa", {
    modulusLength: 2048,
    publicKeyEncoding: { format: "der", type: "spki" },
    privateKeyEncoding: { format: "pem", type: "pkcs8" },
  }).publicKey.toString("base64");
  private readonly server = createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => {
      body += chunk;
    });
    req.on("end", () => {
      const bearer = req.headers.authorization?.replace(/^Bearer /, "") ?? "";
      const route = () =>
        this.route(req.method!, req.url!, bearer, body ? JSON.parse(body) : {}, res);
      if (req.method === "PUT" && this.putGate) {
        const gate = this.putGate;
        this.putGate = undefined;
        gate.arrived();
        void gate.release.then(route);
      } else route();
    });
  });

  constructor() {
    this.url = new Promise((resolve) => {
      this.server.listen(0, "127.0.0.1", () =>
        resolve(`http://127.0.0.1:${(this.server.address() as AddressInfo).port}`),
      );
    });
  }

  async close() {
    this.server.closeAllConnections();
    await new Promise((resolve) => this.server.close(resolve));
  }

  pauseNextPut() {
    let signalArrival!: () => void;
    let release!: () => void;
    const arrived = new Promise<void>((resolve) => {
      signalArrival = resolve;
    });
    this.putGate = {
      arrived: signalArrival,
      release: new Promise<void>((resolve) => {
        release = resolve;
      }),
    };
    return { arrived, release };
  }

  private route(
    method: string,
    url: string,
    bearer: string,
    body: Record<string, unknown>,
    res: ServerResponse,
  ) {
    const respond = (status: number, answer: unknown) => {
      res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
      res.end(JSON.stringify(answer));
    };
    if (url === "/whoami") {
      const agent = [...this.agents.values()].find(
        ({ key, inactive }) => !inactive && key === bearer,
      );
      if (!agent) return respond(401, {});
      return respond(200, {
        principal_id: this.wrongIdentity ? randomUUID() : agent.principal,
        tenant_id: this.tenant,
        principal_type: "agent",
        scopes: ["read", "write"],
        api_key_id: randomUUID(),
        memory_profile: null,
      });
    }
    if (url === "/v1/recall/privacy-capability") {
      return respond(200, {
        contract: "semantic-recall-sealed-v1",
        ready: true,
        public_key: this.publicKey,
      });
    }
    const used = [...this.agents.values()].filter((agent) => !agent.inactive).length;
    const capacity = {
      state: "active",
      allocated: used,
      reserved: 0,
      available: Math.max(0, this.seats - used),
      limit: this.seats,
    };
    if (bearer !== TOKEN || this.revoked) {
      return respond(401, { code: "APPLICATION_GRANT_INVALID", recovery: null });
    }
    if (url.endsWith("/v1/connection")) {
      return respond(200, {
        schema_version: "1",
        application_key: "rakazo",
        tenant_id: this.tenant,
        core_origin: `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`,
        capacity,
      });
    }
    const [externalId = "", action] = url.split("/agents/")[1]!.split("/").map(decodeURIComponent);
    let agent = this.agents.get(externalId);
    if (action === "retire") {
      if (this.retirementStatus === 503) return respond(503, {});
      this.fenced.add(externalId);
      if (this.retirementStatus === 202) return respond(202, {});
      if (agent) agent.inactive = true;
      return respond(204, null);
    }
    if (method === "PUT") {
      if (this.fenced.has(externalId)) {
        this.refusedLatePuts += 1;
        return respond(409, { code: "AGENT_RETIRED" });
      }
      this.nicknames.push(String(body.nickname));
      if (!agent && used >= this.seats) {
        return respond(409, { code: "AGENT_CAPACITY_EXHAUSTED", recovery: "Free one.", capacity });
      }
      agent ??= { principal: randomUUID(), generation: 1, state: "ready", key: this.newKey() };
      this.agents.set(externalId, agent);
    }
    if (!agent) return respond(404, { code: "AGENT_NOT_FOUND" });

    if (
      action === "reactivate" &&
      agent.inactive &&
      agent.generation === body.expected_generation
    ) {
      this.reactivations += 1;
      agent.inactive = false;
      agent.generation += 1;
      Object.assign(agent, { state: "ready", key: this.newKey() });
    }
    if (action === "rotate") {
      agent.generation += 1;
      Object.assign(agent, { state: "ready", key: this.newKey() });
    }
    if (action === "credential") {
      if (agent.state !== "ready") return respond(409, { code: "CREDENTIAL_UNAVAILABLE" });
      agent.state = "claimed";
      if (this.loseNextClaim) {
        this.loseNextClaim = false;
        return void res.destroy();
      }
      return respond(200, { key: agent.key, generation: agent.generation, shown_once: true });
    }
    return respond(200, {
      external_id: externalId,
      status: agent.inactive ? "inactive" : "active",
      credential: {
        generation: agent.generation,
        state: agent.inactive ? "unavailable" : agent.state,
      },
      operation: { kind: "provision", status: "succeeded" },
      identity: { tenant_id: this.tenant, principal_id: agent.principal },
    });
  }

  private newKey() {
    return `eng_synthetic_${randomBytes(16).toString("hex")}`;
  }
}

describe.skipIf(!enabled)("automatic bot memory (PostgreSQL)", () => {
  const suffix = randomBytes(4).toString("hex");
  const orgId = `provision-org-${suffix}`;
  const ownerId = `provision-owner-${suffix}`;
  const memberId = `provision-member-${suffix}`;
  let app: ReturnType<typeof createDb>;
  let owner: ReturnType<typeof createDb>;
  let system: PrismaClient;
  let engram: FakeEngram;
  let baseUrl: string;
  let spaceId: string;

  let jobs: GraphileJobPublisher;
  const secrets = new EncryptedSecretStore("fixture-only-key");
  const deps = () =>
    ({
      prisma: app.prisma,
      secrets,
      env: { mcpAllowPrivateEndpoint: true },
      events: createThreadEvents(app.prisma),
      jobs,
      botMemoryActivationReady: async () => true,
    }) as unknown as RouterDeps;
  const as = (userId: string) =>
    createRouterClient(createRouter(deps()), {
      context: {
        actor: {
          userId,
          spaceId,
          email: `${userId}@example.test`,
          isDeploymentOwner: false,
        } satisfies Actor,
        spacePaused: false,
      },
    });
  const connect = (autoProvision = true) =>
    as(ownerId).memory.connectProvisioning({ portalOrigin: baseUrl, token: TOKEN, autoProvision });
  const create = (name: string, provisionMemory?: boolean) =>
    as(ownerId).bots.create({ name, color: BOT_COLORS[0]!, notifyOnFinish: true, provisionMemory });
  const settled = (botId: string) =>
    vi.waitFor(
      async () => {
        const setup = await as(ownerId).memory.botProvisioning({ botId });
        expect(setup.status).not.toBe("pending");
        return setup;
      },
      { timeout: 10_000, interval: 50 },
    );
  const connection = (botId: string) =>
    system.botMemoryConnection.findUniqueOrThrow({
      where: { botId_spaceId: { botId, spaceId } },
    });
  const setupRow = (botId: string) =>
    system.botMemoryProvisioning.findUniqueOrThrow({
      where: { botId_spaceId: { botId, spaceId } },
    });

  beforeAll(async () => {
    vi.stubEnv("MCP_ALLOW_PRIVATE_ENDPOINT", "true");
    app = createDb(databaseUrl!, { encryptContent: false });
    jobs = new GraphileJobPublisher(app.pool);
    owner = createDb(ownerUrl!, { encryptContent: false });
    system = asSystem(owner.prisma);
    await system.organization.create({
      data: { id: orgId, name: "Fixture", slug: orgId, createdAt: new Date() },
    });
    for (const [userId, role] of [
      [ownerId, "owner"],
      [memberId, "member"],
    ] as const) {
      await system.user.create({
        data: { id: userId, name: userId, email: `${userId}@example.test` },
      });
      await system.member.create({
        data: { id: randomUUID(), organizationId: orgId, userId, role, createdAt: new Date() },
      });
    }
  });

  beforeEach(async () => {
    vi.spyOn(jobs, "enqueueIn");
    await engram?.close();
    engram = new FakeEngram();
    baseUrl = await engram.url;
    vi.stubEnv("SEMANTIC_MEMORY_TRUSTED_ORIGINS", baseUrl);
    spaceId = randomUUID();
    await system.space.create({
      data: { id: spaceId, organizationId: orgId, name: "Fixture", createdByUserId: ownerId },
    });
    for (const [userId, role] of [
      [ownerId, "owner"],
      [memberId, "member"],
    ] as const) {
      await system.spaceMember.create({
        data: {
          id: randomUUID(),
          spaceId,
          organizationId: orgId,
          userId,
          role,
          createdAt: new Date(),
        },
      });
    }
  });

  afterAll(async () => {
    vi.unstubAllEnvs();
    await engram?.close();
    await jobs?.close();
    await Promise.all([app?.pool.end(), owner?.pool.end()]);
  });

  it("gives each new bot its own private identity that survives a rename", async () => {
    expect(await connect()).toEqual({ portalOrigin: baseUrl, autoProvision: true });
    const [first, second] = [await create("First"), await create("Second")];
    expect(await settled(first.id)).toMatchObject({ status: "connected" });
    expect(await settled(second.id)).toMatchObject({ status: "connected" });
    const rows = [await connection(first.id), await connection(second.id)];
    expect(new Set(rows.map((row) => row.principalBinding)).size).toBe(2);
    expect(new Set(rows.map((row) => row.secretId)).size).toBe(2);
    expect(rows.every((row) => row.defaultMemoryScope === "isolated")).toBe(true);

    await as(ownerId).bots.update({ botId: first.id, name: "Renamed" });
    await as(ownerId).memory.provisionBot({ botId: first.id });
    await settled(first.id);
    expect(engram.agents.size).toBe(2);
    expect((await connection(first.id)).principalBinding).toBe(rows[0]!.principalBinding);

    const visible = JSON.stringify([
      await as(ownerId).memory.provisioning(),
      await as(ownerId).memory.botProviderConfig({ botId: first.id }),
      await as(ownerId).memory.botProvisioning({ botId: first.id }),
      vi.mocked(jobs.enqueueIn).mock.calls.map((call) => call[1]),
    ]);
    expect(visible).not.toContain(TOKEN);
    expect(visible).not.toContain("eng_synthetic_");
  });

  it("recovers a lost credential with the same identity", async () => {
    await connect();
    engram.loseNextClaim = true;
    const bot = await create("Interrupted");
    expect(await settled(bot.id)).toMatchObject({ status: "unavailable", available: true });
    expect(await connection(bot.id)).toMatchObject({ mode: "DISABLED", secretId: null });
    const [agent] = engram.agents.values();
    const principal = agent!.principal;

    const target = { spaceId, botId: bot.id };
    const tenant = { spaceId, userId: ownerId };
    const attempts = await Promise.allSettled(
      [0, 1, 2].map(() => runAsTenant(tenant, () => provisionBotMemory(deps(), target))),
    );
    expect(attempts.filter((attempt) => attempt.status === "fulfilled").length).toBeGreaterThan(0);
    expect(await settled(bot.id)).toMatchObject({ status: "connected" });
    expect(engram.agents.size).toBe(1);
    expect(agent).toMatchObject({ principal, generation: 2 });
  });

  it("does not reactivate an administratively disabled agent on background setup", async () => {
    await connect();
    engram.loseNextClaim = true;
    const bot = await create("Paused by administrator");
    expect(await settled(bot.id)).toMatchObject({ status: "unavailable" });
    const [agent] = engram.agents.values();
    agent!.inactive = true;
    await runAsTenant({ spaceId, userId: ownerId }, () =>
      provisionBotMemory(deps(), { spaceId, botId: bot.id }),
    );
    expect(engram.reactivations).toBe(0);
    const inactive = await settled(bot.id);
    expect(inactive).toMatchObject({ status: "denied", reason: "agent_inactive" });
    expect(await connection(bot.id)).toMatchObject({ mode: "DISABLED", secretId: null });
    const { principal } = agent!;
    const input = { botId: bot.id, reconnectChallenge: inactive.reconnectChallenge };
    expect(input.reconnectChallenge).toBeTruthy();
    await expect(as(memberId).memory.provisionBot(input)).rejects.toThrow();
    await as(ownerId).memory.provisionBot(input);
    expect(await settled(bot.id)).toMatchObject({ status: "connected" });
    expect(agent).toMatchObject({ principal, generation: 2, inactive: false });
    expect(engram.agents.size).toBe(1);
    agent!.inactive = true;
    await expect(as(ownerId).memory.provisionBot(input)).rejects.toThrow("memory setup changed");
    expect(engram.reactivations).toBe(1);
    expect(agent!.inactive).toBe(true);
  });

  it("retires automatic memory on permanent removal but not on archive", async () => {
    await connect();
    engram.seats = 1;
    const bot = await create("Retire");
    expect(await settled(bot.id)).toMatchObject({ status: "connected" });
    const [agent] = engram.agents.values();
    const { principal, key } = agent!;
    await as(ownerId).bots.archive({ botId: bot.id });
    expect(agent!.inactive).not.toBe(true);
    await as(ownerId).bots.restore({ botId: bot.id });
    expect((await connection(bot.id)).mode).toBe("CUSTOM");
    const current = await connection(bot.id);
    const managed = {
      id: randomUUID(),
      spaceId,
      userId: ownerId,
      botId: bot.id,
      threadId: bot.threadId,
      generation: 0,
      provider: "engram",
      secretId: current.secretId!,
      secretKind: "bot-memory-provider",
      secretVersion: randomUUID(),
      settings: { bindingTenant: engram.tenant, bindingPrincipal: principal },
    };
    const otherId = randomUUID();
    await system.memoryHistoryWrite.createMany({
      data: [
        managed,
        {
          ...managed,
          id: otherId,
          settings: { bindingTenant: engram.tenant, bindingPrincipal: randomUUID() },
        },
      ],
    });
    await as(ownerId).bots.remove({ botId: bot.id, deleteMemories: true });
    await vi.waitFor(() => expect(agent).toMatchObject({ principal, inactive: true }));
    const origins = await system.memoryHistoryWrite.findMany({
      where: { id: { in: [managed.id, otherId] } },
    });
    expect(Object.fromEntries(origins.map(({ id, cleanupState }) => [id, cleanupState]))).toEqual({
      [managed.id]: "live",
      [otherId]: "pending",
    });
    expect(
      (await fetch(`${baseUrl}/whoami`, { headers: { authorization: `Bearer ${key}` } })).status,
    ).toBe(401);
    expect(await settled((await create("Seat reused")).id)).toMatchObject({ status: "connected" });
  });

  it("keeps a durable retirement pending through an outage and until revocation is confirmed", async () => {
    await connect();
    engram.seats = 1;
    const bot = await create("Needs retirement retry");
    await settled(bot.id);
    const [agent] = engram.agents.values();
    const read = () => system.botMemoryRetirement.findUniqueOrThrow({ where: { botId: bot.id } });
    const retry = () =>
      retryBotMemoryRetirement({ prisma: app.prisma, secretStore: secrets }, bot.id);
    engram.retirementStatus = 503;
    await as(ownerId).bots.remove({ botId: bot.id, deleteMemories: false });
    expect(await system.bot.findUnique({ where: { id: bot.id } })).toBeNull();
    expect((await read()).retiredAt).toBeNull();
    const backup = await owner.pool.query("SELECT key FROM graphile_worker.jobs WHERE key = $1", [
      `memory.retire-bot:${bot.id}`,
    ]);
    expect(backup.rowCount).toBe(1);
    await expect(retry()).rejects.toMatchObject({ held: true });
    engram.retirementStatus = 202;
    await expect(retry()).rejects.toMatchObject({ held: true });
    expect((await read()).retiredAt).toBeNull();
    expect(agent!.inactive).not.toBe(true);
    const waiting = await create("Seat still held");
    expect(await settled(waiting.id)).toMatchObject({ status: "capacity_exhausted" });
    engram.retirementStatus = 204;
    await retry();
    expect((await read()).retiredAt).toBeInstanceOf(Date);
    await expect(retry()).resolves.toBeUndefined();
    expect(agent!.inactive).toBe(true);
  });

  it("fences a provisioning PUT that arrives after the bot is permanently removed", async () => {
    await connect();
    const put = engram.pauseNextPut();
    try {
      const bot = await create("Provisioning during deletion");
      await put.arrived;
      const { externalId } = await setupRow(bot.id);
      expect(engram.agents.has(externalId)).toBe(false);
      await as(ownerId).bots.remove({ botId: bot.id, deleteMemories: false });
      await vi.waitFor(async () => {
        const retirement = await system.botMemoryRetirement.findUnique({
          where: { botId: bot.id },
        });
        expect(retirement?.retiredAt).toBeInstanceOf(Date);
      });
      put.release();
      await vi.waitFor(() => expect(engram.refusedLatePuts).toBe(1));
      expect(engram.agents.size).toBe(0);
    } finally {
      put.release();
    }
  });

  it("connects nothing when the credential answers as another identity", async () => {
    await connect();
    engram.wrongIdentity = true;
    const bot = await create("Impostor");
    expect(await settled(bot.id)).toMatchObject({ status: "denied", reason: "identity_mismatch" });
    expect(await connection(bot.id)).toMatchObject({ mode: "DISABLED", secretId: null });
  });

  it("does not retire a manually connected identity on permanent removal", async () => {
    await connect(false);
    const bot = await create("Manual identity");
    const manual: FakeAgent = {
      principal: randomUUID(),
      generation: 1,
      state: "claimed",
      key: "eng_synthetic_manual",
    };
    engram.agents.set("manual", manual);
    await as(ownerId).memory.saveBotProviderConfig({
      botId: bot.id,
      revision: null,
      mode: "CUSTOM",
      provider: "engram",
      defaultMemoryScope: "isolated",
      settings: { baseUrl },
      credentials: { apiKey: manual.key },
    });
    await as(ownerId).bots.remove({ botId: bot.id, deleteMemories: false });
    expect(await system.botMemoryRetirement.findUnique({ where: { botId: bot.id } })).toBeNull();
    expect(manual.inactive).not.toBe(true);
    expect(engram.fenced.size).toBe(0);
  });

  it("saves the bot without memory when seats run out, then connects it on retry", async () => {
    await connect();
    engram.seats = 1;
    await settled((await create("Seated")).id);
    const bot = await create("Waiting");
    expect(await settled(bot.id)).toMatchObject({ status: "capacity_exhausted", reason: "active" });
    expect(await connection(bot.id)).toMatchObject({ mode: "DISABLED", secretId: null });

    engram.seats = 2;
    expect(await as(ownerId).memory.provisionBot({ botId: bot.id })).toMatchObject({
      status: "pending",
    });
    expect(await settled(bot.id)).toMatchObject({ status: "connected" });
  });

  it("leaves other bots alone and replaces a manual connection only when asked", async () => {
    const bot = await create("Manual");
    expect(await as(ownerId).memory.botProvisioning({ botId: bot.id })).toMatchObject({
      available: false,
      status: "none",
    });
    await connect(false);
    const untouched = await create("Untouched");
    expect(engram.agents.size).toBe(0);

    const manual = { principal: randomUUID(), generation: 1, state: "claimed" as const };
    engram.agents.set("manual", { ...manual, key: "eng_synthetic_manual" });
    await as(ownerId).memory.saveBotProviderConfig({
      botId: bot.id,
      revision: null,
      mode: "CUSTOM",
      provider: "engram",
      defaultMemoryScope: "isolated",
      settings: { baseUrl },
      credentials: { apiKey: "eng_synthetic_manual" },
    });
    const before = await connection(bot.id);
    await expect(as(ownerId).memory.provisionBot({ botId: bot.id })).rejects.toThrow(
      "already has its own memory connection",
    );
    expect(await connection(bot.id)).toEqual(before);

    await as(ownerId).memory.provisionBot({ botId: bot.id, replaceExisting: true });
    expect(await settled(bot.id)).toMatchObject({ status: "connected", replacesExisting: false });
    expect((await connection(bot.id)).principalBinding).not.toBe(before.principalBinding);
    await expect(connection(untouched.id)).rejects.toMatchObject({ code: "P2025" });
  });

  it("keeps the connection with owners and stops when it is refused or removed", async () => {
    await connect();
    await expect(as(memberId).memory.provisioning()).rejects.toThrow();
    await expect(as(memberId).memory.disconnectProvisioning()).rejects.toThrow();
    const kept = await create("Kept");
    await settled(kept.id);
    const before = await connection(kept.id);

    engram.revoked = true;
    const refused = await create("Refused");
    expect(await settled(refused.id)).toMatchObject({ status: "denied", reason: "grant_invalid" });
    await expect(connect()).rejects.toThrow("refused this connection token");

    const row = await system.spaceMemoryProvisioning.findUniqueOrThrow({ where: { spaceId } });
    await as(ownerId).memory.disconnectProvisioning();
    expect(await as(ownerId).memory.provisioning()).toBeNull();
    expect(await system.secret.findUnique({ where: { id: row.secretId } })).toBeNull();
    expect(await connection(kept.id)).toEqual(before);
    await expect(create("Asked", true)).rejects.toThrow("Connect this Space to Engram first");
    expect((await setupRow(kept.id)).externalId).toBe(
      `${row.installationId}.${spaceId}.${kept.id}`,
    );
  });
});
