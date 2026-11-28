import { createHash, randomUUID } from "node:crypto";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import type { BackgroundJob, JobPublisher, SecretStore } from "@rakazo/adapter-kit";
import { asSystem, createDb, effectiveMemoryScope, runAsTenant } from "@rakazo/db";
import { describe, expect, it, vi } from "vitest";
import { resetHindsightBankState } from "../providers/memory/hindsight/hindsight-memory-provider.js";
import type { RunContext } from "../runs/assembly/run-context.js";
import { enqueueConversationRetention } from "../runs/lifecycle/run-complete.js";
import { createBackgroundJobHandlers } from "../runs/wakeups/background-job-handlers.js";
import { SpaceMemoryProviderResolver } from "./memory-provider-factory.js";

const databaseUrl = process.env.DATABASE_URL;
const ownerUrl = process.env.DATABASE_MIGRATION_URL;
const describePostgres =
  process.env.VERIFY_DATABASE && databaseUrl && ownerUrl ? describe : describe.skip;

const apiKey = "synthetic-hindsight-alpha";

/** The run's own view of its memory connection, as run assembly builds it. */
type CapturedConnection = {
  provider: NonNullable<Awaited<ReturnType<SpaceMemoryProviderResolver["resolve"]>>>["provider"];
  connectionIdentity: string;
  scope: "isolated" | "shared";
};

/** The same bank names Hindsight derives from the Space and bot ids. */
function teamBank(spaceId: string): string {
  return `rakazo-${createHash("sha256").update(spaceId).digest("hex")}`;
}

function ownBank(spaceId: string, botId: string): string {
  return `${teamBank(spaceId)}-${createHash("sha256").update(botId).digest("hex")}`;
}

function bankMemoryPath(bank: string): string {
  return `/v1/default/banks/${encodeURIComponent(bank)}/memories`;
}

/**
 * One delayed retention against deterministic PostgreSQL and a controlled HTTP endpoint,
 * exactly as production schedules and executes it: the run's assembly resolves the memory
 * connection, the run's completion enqueues the retention job with what that run saw, and
 * the background job handler later resolves the provider again and submits the turn. A
 * Space that widens its default scope, or a bot that widens its own, between the run and
 * the delayed execution must not widen the authority the queued retention already had.
 */
async function withRetentionFixture(
  exercise: (fixture: {
    ids: { space: string; bot: string; user: string; run: string };
    prisma: ReturnType<typeof createDb>["prisma"];
    resolver: SpaceMemoryProviderResolver;
    /** The run's own view of its memory connection, as run assembly builds it. */
    capture: () => Promise<CapturedConnection>;
    /** The run's completion: enqueue the retention job with the captured connection. */
    schedule: (captured: CapturedConnection) => Promise<BackgroundJob>;
    execute: (job: BackgroundJob) => Promise<void>;
    bankPosts: () => Array<{ bank: "own" | "team" | "other"; body: string }>;
    setSpaceDefaultScope: (scope: "isolated" | "shared") => Promise<void>;
    setBotMemoryScope: (scope: string | null) => Promise<void>;
  }) => Promise<void>,
  options: { spaceDefaultScope?: "isolated" | "shared"; botMemoryScope?: string | null } = {},
) {
  const received: Array<{ method: string; path: string; body: string }> = [];
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (chunk: Buffer) => {
      body += chunk.toString("utf8");
    });
    req.on("end", () => {
      received.push({ method: req.method ?? "", path: req.url ?? "", body });
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(req.url?.includes("/operations/") ? { status: "completed" } : {}));
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  vi.stubEnv("MCP_ALLOW_PRIVATE_ENDPOINT", "true");
  const db = createDb(databaseUrl!, { encryptContent: false });
  const owner = createDb(ownerUrl!, { encryptContent: false });
  const prisma = asSystem(owner.prisma);
  const ids = {
    user: randomUUID(),
    org: randomUUID(),
    space: randomUUID(),
    bot: randomUUID(),
    secret: randomUUID(),
    thread: randomUUID(),
    task: randomUUID(),
    run: randomUUID(),
    sourceMessage: randomUUID(),
    reply: randomUUID(),
  };
  const secrets = {
    load: vi.fn(async () => JSON.stringify({ apiKey })),
  } as unknown as SecretStore;
  const resolver = new SpaceMemoryProviderResolver(db.prisma, secrets);
  const enqueued: BackgroundJob[] = [];
  const jobs = {
    enqueue: vi.fn(async (job: BackgroundJob) => {
      enqueued.push(job);
    }),
    cancel: vi.fn(async () => undefined),
    enqueueIn: vi.fn(async () => undefined),
    enqueueManyIn: vi.fn(async () => undefined),
    cancelIn: vi.fn(async () => undefined),
    close: vi.fn(async () => undefined),
    pendingUntil: vi.fn(async () => ({ until: null })),
    releaseFollowersIn: vi.fn(async () => undefined),
  } as unknown as JobPublisher & { enqueue: (job: BackgroundJob) => Promise<void> };
  const handlers = createBackgroundJobHandlers({
    prisma: db.prisma,
    memoryProviders: resolver,
    jobs,
    workerId: "retention-scope-test",
  } as unknown as Parameters<typeof createBackgroundJobHandlers>[0]);
  const tenant = { spaceId: ids.space, userId: ids.user };
  const botScope = options.botMemoryScope ?? null;
  const capture = async () => {
    const configured = await runAsTenant(tenant, () => resolver.resolve(ids.space, ids.bot));
    expect(configured).not.toBeNull();
    return {
      provider: configured!.provider,
      connectionIdentity: configured!.provider.connectionIdentity!,
      scope: effectiveMemoryScope(botScope, configured!.defaultScope),
    };
  };
  const schedule = async (captured: Awaited<ReturnType<typeof capture>>) => {
    const ctx = {
      runId: ids.run,
      deps: { jobs },
      memory: { semantic: captured.provider, scope: captured.scope },
    } as unknown as RunContext;
    await enqueueConversationRetention(ctx, []);
    const job = enqueued.find((queued) => queued.name === "memory.retain-turn");
    expect(job).toBeDefined();
    return job!;
  };
  const execute = async (job: BackgroundJob) => {
    await handlers["memory.retain-turn"](job.payload as never);
  };
  const team = teamBank(ids.space);
  const bankPosts = () =>
    received
      .filter((request) => request.method === "POST" && request.path.endsWith("/memories"))
      .map((request) => ({
        bank: (request.path === bankMemoryPath(team)
          ? "team"
          : request.path === bankMemoryPath(ownBank(ids.space, ids.bot))
            ? "own"
            : "other") as "own" | "team" | "other",
        body: request.body,
      }));
  try {
    await prisma.user.create({
      data: { id: ids.user, name: "Sam", email: `${ids.user}@rakazo.test` },
    });
    await prisma.organization.create({
      data: { id: ids.org, name: "Test organization", slug: ids.org, createdAt: new Date() },
    });
    await prisma.space.create({
      data: { id: ids.space, organizationId: ids.org, name: ids.space, createdByUserId: ids.user },
    });
    await prisma.bot.create({
      data: {
        id: ids.bot,
        name: "Ada",
        spaceId: ids.space,
        userId: ids.user,
        color: "blue",
        memoryScope: botScope,
      },
    });
    await prisma.secret.create({
      data: {
        id: ids.secret,
        kind: "memory-provider",
        spaceId: ids.space,
        userId: ids.user,
        ciphertext: "fixture-ciphertext",
      },
    });
    await prisma.spaceMemoryConfig.create({
      data: {
        spaceId: ids.space,
        userId: ids.user,
        provider: "hindsight",
        settings: { mode: "local", baseUrl },
        secretId: ids.secret,
        defaultMemoryScope: options.spaceDefaultScope ?? "isolated",
      },
    });
    await prisma.thread.create({
      data: {
        id: ids.thread,
        spaceId: ids.space,
        userId: ids.user,
        botId: ids.bot,
        historyCompactionGeneration: 3,
      },
    });
    await prisma.message.create({
      data: {
        id: ids.sourceMessage,
        threadId: ids.thread,
        seq: 1,
        role: "user",
        blocks: [{ kind: "text", text: "I'm moving to Lisbon." }],
        authorUserId: ids.user,
        searchTokens: [],
      },
    });
    await prisma.message.create({
      data: {
        id: ids.reply,
        threadId: ids.thread,
        seq: 2,
        role: "bot",
        botId: ids.bot,
        runId: ids.run,
        blocks: [{ kind: "text", text: "Which month?" }],
        searchTokens: [],
      },
    });
    await prisma.task.create({
      data: {
        id: ids.task,
        spaceId: ids.space,
        botId: ids.bot,
        threadId: ids.thread,
        userId: ids.user,
        prompt: "fixture",
        status: "done",
      },
    });
    await prisma.run.create({
      data: {
        id: ids.run,
        spaceId: ids.space,
        botId: ids.bot,
        threadId: ids.thread,
        taskId: ids.task,
        userId: ids.user,
        status: "completed",
        trigger: "user",
        sourceMessageId: ids.sourceMessage,
      },
    });
    await exercise({
      ids,
      prisma,
      resolver,
      capture,
      schedule,
      execute,
      bankPosts,
      setSpaceDefaultScope: (scope) =>
        prisma.spaceMemoryConfig
          .update({ where: { spaceId: ids.space }, data: { defaultMemoryScope: scope } })
          .then(() => undefined),
      setBotMemoryScope: (scope) =>
        prisma.bot
          .update({ where: { id: ids.bot }, data: { memoryScope: scope } })
          .then(() => undefined),
    });
  } finally {
    try {
      await prisma.memoryHistoryWrite.deleteMany({ where: { spaceId: ids.space } });
      await prisma.organization.deleteMany({ where: { id: ids.org } });
      await prisma.user.deleteMany({ where: { id: ids.user } });
    } finally {
      vi.unstubAllEnvs();
      await Promise.all([
        db.pool.end(),
        owner.pool.end(),
        new Promise<void>((resolve) => server.close(() => resolve())),
      ]);
    }
  }
}

describePostgres("delayed conversation retention authority", () => {
  it("keeps a turn queued under an isolated scope out of the shared bank after the Space default widens", () =>
    withRetentionFixture(
      async ({ capture, schedule, execute, bankPosts, setSpaceDefaultScope }) => {
        resetHindsightBankState();
        const scheduled = await capture();
        expect(scheduled.scope).toBe("isolated");
        await setSpaceDefaultScope("shared");
        const after = await capture();
        // The connection identity is bound to the connection, not the scope: the identity gate
        // alone cannot notice this change, which is what makes the widening silent.
        expect(after.connectionIdentity).toBe(scheduled.connectionIdentity);
        const job = await schedule(scheduled);
        await execute(job);
        expect(bankPosts()).toEqual([
          { bank: "own", body: expect.stringContaining("I'm moving to Lisbon.") },
        ]);
      },
    ));

  it("retains a turn queued after the change under the new shared configuration", () =>
    withRetentionFixture(
      async ({ capture, schedule, execute, bankPosts, setSpaceDefaultScope }) => {
        resetHindsightBankState();
        await setSpaceDefaultScope("shared");
        const scheduled = await capture();
        expect(scheduled.scope).toBe("shared");
        const job = await schedule(scheduled);
        await execute(job);
        expect(bankPosts()).toEqual([
          { bank: "own", body: expect.stringContaining("I'm moving to Lisbon.") },
          { bank: "team", body: expect.stringContaining("I'm moving to Lisbon.") },
        ]);
      },
    ));

  it("keeps a turn queued under an explicit isolated bot scope out of the shared bank after the bot's scope widens", () =>
    withRetentionFixture(
      async ({ capture, schedule, execute, bankPosts, setBotMemoryScope }) => {
        resetHindsightBankState();
        const scheduled = await capture();
        expect(scheduled.scope).toBe("isolated");
        await setBotMemoryScope("shared");
        const job = await schedule(scheduled);
        await execute(job);
        expect(bankPosts()).toEqual([
          { bank: "own", body: expect.stringContaining("I'm moving to Lisbon.") },
        ]);
      },
      { spaceDefaultScope: "shared", botMemoryScope: "isolated" },
    ));

  it("fails closed when a queued job carries no captured scope", () =>
    withRetentionFixture(
      async ({ ids, capture, execute, bankPosts }) => {
        resetHindsightBankState();
        const { connectionIdentity } = await capture();
        // The payload shape every job enqueued before the captured scope existed carries.
        await execute({
          name: "memory.retain-turn",
          payload: { runId: ids.run, connectionIdentity },
        } as never);
        expect(bankPosts()).toEqual([
          { bank: "own", body: expect.stringContaining("I'm moving to Lisbon.") },
        ]);
      },
      { spaceDefaultScope: "shared" },
    ));
});
