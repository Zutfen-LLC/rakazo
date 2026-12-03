import { createHash, randomUUID } from "node:crypto";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import type { BackgroundJob, JobPublisher, SecretStore } from "@rakazo/adapter-kit";
import { deferred } from "@rakazo/core/test-async";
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
 * the delayed execution must not widen the authority the queued retention already had; a
 * narrowing in the same window must equally revoke the shared authority the turn captured,
 * so the effective outbound scope never exceeds either the captured or the current one.
 */
async function withRetentionFixture(
  exercise: (fixture: {
    ids: { space: string; bot: string; user: string; run: string; secret: string; thread: string };
    prisma: ReturnType<typeof createDb>["prisma"];
    resolver: SpaceMemoryProviderResolver;
    /** The run's own view of its memory connection, as run assembly builds it. */
    capture: () => Promise<CapturedConnection>;
    /** The run's completion: enqueue the retention job with the captured connection. */
    schedule: (captured: CapturedConnection) => Promise<BackgroundJob>;
    execute: (job: BackgroundJob) => Promise<void>;
    cleanOriginAfterRestart: (originId: string) => Promise<string>;
    bankPosts: () => Array<{ bank: "own" | "team" | "other"; body: string }>;
    /** Every request the recording endpoint received, including operation status checks. */
    requests: () => Array<{ method: string; path: string; body: string }>;
    /** The pending job the handler re-enqueued after the last execution, if any. */
    pendingJob: () => BackgroundJob | undefined;
    /**
     * Deterministic interleave points inside the delayed execution. `afterResolve` runs between
     * the handler's provider resolution and the rest of the execution; `atWatchdog` runs when
     * the pre-submission watchdog is enqueued, between the scope decision and the dispatch.
     */
    interleave: {
      afterResolve: (fn: (() => Promise<void>) | null) => void;
      atWatchdog: (fn: (() => Promise<void>) | null) => void;
    };
    /** Holds the next outbound memory POST so a concurrent restriction can race the dispatch. */
    holdNextMemoryPost: () => { arrived: Promise<void>; release: () => void };
    /** Waits until an UPDATE touching the named table is observed blocked on a row lock. */
    awaitBlockedUpdate: (table: string) => Promise<void>;
    setSpaceDefaultScope: (scope: "isolated" | "shared") => Promise<void>;
    setBotMemoryScope: (scope: string | null) => Promise<void>;
  }) => Promise<void>,
  options: {
    spaceDefaultScope?: "isolated" | "shared";
    botMemoryScope?: string | null;
    accountFallback?: boolean;
  } = {},
) {
  const received: Array<{ method: string; path: string; body: string }> = [];
  /**
   * Holds the response of the next outbound memory POST open so the guarded admission it
   * belongs to keeps its row locks while a concurrent restriction races against the dispatch.
   */
  let dispatchHold: { onArrived: () => void; awaitRelease: () => Promise<void> } | null = null;
  const holdNextMemoryPost = () => {
    const arrival = deferred<void>();
    const release = deferred<void>();
    dispatchHold = {
      onArrived: () => arrival.resolve(),
      awaitRelease: () => release.promise,
    };
    return { arrived: arrival.promise, release: () => release.resolve() };
  };
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (chunk: Buffer) => {
      body += chunk.toString("utf8");
    });
    req.on("end", () => {
      received.push({ method: req.method ?? "", path: req.url ?? "", body });
      void (async () => {
        const hold =
          req.method === "POST" && (req.url ?? "").endsWith("/memories") ? dispatchHold : null;
        if (hold) {
          dispatchHold = null;
          hold.onArrived();
          await hold.awaitRelease();
        }
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify(
            req.url?.includes("/operations/") ? { status: "completed" } : { items: [] },
          ),
        );
      })();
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
    load: vi.fn(async (ciphertext: string) =>
      JSON.stringify(
        options.accountFallback
          ? {
              provider: "hindsight",
              settings: { mode: "local", baseUrl },
              credentials: {
                apiKey: ciphertext === "fixture-ciphertext" ? apiKey : "synthetic-replacement-key",
              },
              defaultMemoryScope: "isolated",
            }
          : { apiKey },
      ),
    ),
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
  const executionHooks: {
    afterResolve: (() => Promise<void>) | null;
    atWatchdog: (() => Promise<void>) | null;
  } = { afterResolve: null, atWatchdog: null };
  const interleave = {
    /** Runs after the handler resolved its provider, before the rest of the execution. */
    afterResolve: (fn: (() => Promise<void>) | null) => {
      executionHooks.afterResolve = fn;
    },
    /**
     * Runs when the pre-submission watchdog is enqueued: after the scope decision, before the
     * outbound dispatch. Landing a restriction here is the tightest admission-boundary race.
     */
    atWatchdog: (fn: (() => Promise<void>) | null) => {
      executionHooks.atWatchdog = fn;
    },
  };
  const hookedResolver = {
    resolve: async (spaceId: string, botId: string) => {
      const configured = await resolver.resolve(spaceId, botId);
      if (executionHooks.afterResolve) await executionHooks.afterResolve();
      return configured;
    },
  } as unknown as SpaceMemoryProviderResolver;
  const hookedJobs = {
    enqueue: async (job: BackgroundJob) => {
      if (
        executionHooks.atWatchdog &&
        job.name === "memory.retain-turn" &&
        (job.payload as { pending?: { unconfirmed?: boolean } })?.pending?.unconfirmed === true
      ) {
        await executionHooks.atWatchdog();
      }
      await jobs.enqueue(job);
    },
    cancel: async () => undefined,
    enqueueIn: async () => undefined,
    enqueueManyIn: async () => undefined,
    cancelIn: async () => undefined,
    close: async () => undefined,
    pendingUntil: async () => ({ until: null }),
    releaseFollowersIn: async () => undefined,
  } as unknown as JobPublisher;
  const handlers = createBackgroundJobHandlers({
    prisma: db.prisma,
    memoryProviders: hookedResolver,
    jobs: hookedJobs,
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
  const requests = () => received.map((request) => ({ ...request }));
  const pendingJob = () =>
    [...enqueued]
      .reverse()
      .find(
        (job) =>
          job.name === "memory.retain-turn" &&
          Boolean((job.payload as { pending?: unknown }).pending),
      );
  /**
   * The guarded admission holds FOR SHARE row locks from before its outbound dispatch until it
   * commits, so a restriction UPDATE racing that dispatch blocks on those locks. Observing the
   * blocked statement in pg_stat_activity proves the dispatch really was already admitted.
   */
  const awaitBlockedUpdate = (table: string) =>
    vi.waitFor(
      async () => {
        const blocked = await prisma.$queryRaw<Array<{ pid: number }>>`
          SELECT pid FROM pg_stat_activity
          WHERE pid <> pg_backend_pid()
            AND state = 'active'
            AND wait_event_type = 'Lock'
            AND query ILIKE '%update%'
            AND query ILIKE ${`%${table}%`}
        `;
        expect(blocked.length, `No blocked UPDATE touching ${table} was observed`).toBeGreaterThan(
          0,
        );
      },
      { timeout: 5_000, interval: 25 },
    );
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
        kind: options.accountFallback ? "memory-provider-account" : "memory-provider",
        spaceId: options.accountFallback ? null : ids.space,
        userId: ids.user,
        ciphertext: "fixture-ciphertext",
      },
    });
    if (options.accountFallback) {
      const createdAt = new Date();
      await prisma.member.create({
        data: {
          id: randomUUID(),
          organizationId: ids.org,
          userId: ids.user,
          role: "owner",
          createdAt,
        },
      });
      await prisma.spaceMember.create({
        data: {
          id: randomUUID(),
          organizationId: ids.org,
          spaceId: ids.space,
          userId: ids.user,
          role: "owner",
          createdAt,
        },
      });
    } else {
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
    }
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
      cleanOriginAfterRestart: async (originId) => {
        const restarted = createDb(databaseUrl!, { encryptContent: false });
        try {
          const resolver = new SpaceMemoryProviderResolver(restarted.prisma, secrets);
          return await runAsTenant(tenant, () =>
            resolver.removeRetiredHistory(
              {
                ...tenant,
                botId: ids.bot,
                operationId: "account-origin-cleanup",
                traceId: "account-origin-cleanup",
                signal: AbortSignal.timeout(10_000),
              },
              { kind: "origin", originId },
            ),
          );
        } finally {
          await restarted.pool.end();
        }
      },
      bankPosts,
      requests,
      pendingJob,
      interleave,
      holdNextMemoryPost,
      awaitBlockedUpdate,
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
  it("retains a delayed turn under the exact inherited account credential", () =>
    withRetentionFixture(
      async ({ capture, schedule, execute, bankPosts, prisma, ids }) => {
        resetHindsightBankState();
        await execute(await schedule(await capture()));
        expect(bankPosts()).toEqual([
          { bank: "own", body: expect.stringContaining("I'm moving to Lisbon.") },
        ]);
        const origin = await prisma.memoryHistoryWrite.findFirst({
          where: { spaceId: ids.space, botId: ids.bot, threadId: ids.thread },
        });
        expect(origin).toMatchObject({
          secretId: ids.secret,
          secretKind: "memory-provider-account",
          accountSecretOwnerId: ids.user,
        });
        const stored = await prisma.secret.findUnique({ where: { id: ids.secret } });
        expect(stored).toMatchObject({ userId: ids.user, spaceId: null, organizationId: null });
      },
      { accountFallback: true },
    ));

  it("does not redirect a delayed account-origin turn to a replacement credential", () =>
    withRetentionFixture(
      async ({ capture, schedule, execute, bankPosts, prisma, ids }) => {
        resetHindsightBankState();
        const captured = await capture();
        const job = await schedule(captured);
        await prisma.secret.delete({ where: { id: ids.secret } });
        await prisma.secret.create({
          data: {
            id: randomUUID(),
            kind: "memory-provider-account",
            userId: ids.user,
            ciphertext: "fixture-replacement-ciphertext",
          },
        });
        expect((await capture()).connectionIdentity).not.toBe(captured.connectionIdentity);
        await execute(job);
        expect(bankPosts()).toEqual([]);
      },
      { accountFallback: true },
    ));

  it.each(["active", "retired", "revoked", "former-owner"] as const)(
    "uses only its recorded account origin for cleanup after restart (%s)",
    (state) =>
      withRetentionFixture(
        async ({ capture, schedule, execute, cleanOriginAfterRestart, requests, prisma, ids }) => {
          resetHindsightBankState();
          await execute(await schedule(await capture()));
          const { id } = await prisma.memoryHistoryWrite.findFirstOrThrow({
            where: { spaceId: ids.space, botId: ids.bot, threadId: ids.thread },
            select: { id: true },
          });
          if (state === "retired") {
            await prisma.secret.update({
              where: { id: ids.secret },
              data: { memoryCleanupUntil: new Date(Date.now() + 60_000) },
            });
            await prisma.secret.create({
              data: {
                id: randomUUID(),
                kind: "memory-provider-account",
                userId: ids.user,
                ciphertext: "new-ciphertext",
              },
            });
          } else if (state === "revoked") {
            await prisma.secret.delete({ where: { id: ids.secret } });
          } else if (state === "former-owner") {
            await prisma.spaceMember.update({
              where: { spaceId_userId: { spaceId: ids.space, userId: ids.user } },
              data: { role: "member" },
            });
          }
          await prisma.thread.update({
            where: { id: ids.thread },
            data: { historyCompactionGeneration: { increment: 1 } },
          });
          if (state === "active" || state === "retired") {
            expect(await cleanOriginAfterRestart(id)).toBe("removed");
            expect(requests().filter(({ method }) => method === "DELETE")).toHaveLength(2);
          } else {
            const before = requests();
            expect(await cleanOriginAfterRestart(id)).toBe("blocked");
            expect(requests()).toEqual(before);
          }
        },
        { accountFallback: true },
      ),
  );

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

/**
 * The inverse transition: a turn the run scheduled under shared authority must not keep writing
 * to the shared bank after the Space default or the bot's own scope narrows. The captured scope
 * is a ceiling on the delayed write, not a grant that survives revocation, and the effective
 * outbound scope is re-resolved from the current rows at the admission boundary.
 */
describePostgres("delayed retention scope revocation", () => {
  it("keeps a turn under an unchanged isolated configuration in the bot's own bank", () =>
    withRetentionFixture(async ({ capture, schedule, execute, bankPosts }) => {
      resetHindsightBankState();
      const scheduled = await capture();
      expect(scheduled.scope).toBe("isolated");
      const job = await schedule(scheduled);
      await execute(job);
      expect(bankPosts()).toEqual([
        { bank: "own", body: expect.stringContaining("I'm moving to Lisbon.") },
      ]);
    }));

  it("keeps a turn queued under a shared Space default out of the shared bank after the Space default narrows", () =>
    withRetentionFixture(
      async ({ capture, schedule, execute, bankPosts, setSpaceDefaultScope }) => {
        resetHindsightBankState();
        const scheduled = await capture();
        expect(scheduled.scope).toBe("shared");
        await setSpaceDefaultScope("isolated");
        const job = await schedule(scheduled);
        await execute(job);
        expect(bankPosts()).toEqual([
          { bank: "own", body: expect.stringContaining("I'm moving to Lisbon.") },
        ]);
      },
      { spaceDefaultScope: "shared" },
    ));

  it("keeps a turn out of the shared bank when the Space default narrows after the job is enqueued", () =>
    withRetentionFixture(
      async ({ capture, schedule, execute, bankPosts, setSpaceDefaultScope }) => {
        resetHindsightBankState();
        const scheduled = await capture();
        const job = await schedule(scheduled);
        await setSpaceDefaultScope("isolated");
        await execute(job);
        expect(bankPosts()).toEqual([
          { bank: "own", body: expect.stringContaining("I'm moving to Lisbon.") },
        ]);
      },
      { spaceDefaultScope: "shared" },
    ));

  it("keeps a turn queued under an explicit shared bot scope out of the shared bank after the bot scope narrows", () =>
    withRetentionFixture(
      async ({ capture, schedule, execute, bankPosts, setBotMemoryScope }) => {
        resetHindsightBankState();
        const scheduled = await capture();
        expect(scheduled.scope).toBe("shared");
        await setBotMemoryScope("isolated");
        const job = await schedule(scheduled);
        await execute(job);
        expect(bankPosts()).toEqual([
          { bank: "own", body: expect.stringContaining("I'm moving to Lisbon.") },
        ]);
      },
      { spaceDefaultScope: "isolated", botMemoryScope: "shared" },
    ));

  it("keeps a turn out of the shared bank when the bot scope narrows after the job is enqueued", () =>
    withRetentionFixture(
      async ({ capture, schedule, execute, bankPosts, setBotMemoryScope }) => {
        resetHindsightBankState();
        const scheduled = await capture();
        const job = await schedule(scheduled);
        await setBotMemoryScope("isolated");
        await execute(job);
        expect(bankPosts()).toEqual([
          { bank: "own", body: expect.stringContaining("I'm moving to Lisbon.") },
        ]);
      },
      { spaceDefaultScope: "isolated", botMemoryScope: "shared" },
    ));

  it("refuses a Space default restriction that lands after the provider resolution and retries narrowed", () =>
    withRetentionFixture(
      async ({ capture, schedule, execute, bankPosts, interleave, setSpaceDefaultScope }) => {
        resetHindsightBankState();
        const scheduled = await capture();
        expect(scheduled.scope).toBe("shared");
        const job = await schedule(scheduled);
        interleave.afterResolve(() => setSpaceDefaultScope("isolated"));
        // The admission fence refuses the drifted authority instead of submitting under it.
        await expect(execute(job)).rejects.toThrow();
        // A retried submission re-resolves the connection under the narrowed authority.
        await execute(job);
        expect(bankPosts()).toEqual([
          { bank: "own", body: expect.stringContaining("I'm moving to Lisbon.") },
        ]);
      },
      { spaceDefaultScope: "shared" },
    ));

  it("refuses a bot scope restriction that lands after the provider resolution and retries narrowed", () =>
    withRetentionFixture(
      async ({ capture, schedule, execute, bankPosts, interleave, setBotMemoryScope }) => {
        resetHindsightBankState();
        const scheduled = await capture();
        expect(scheduled.scope).toBe("shared");
        const job = await schedule(scheduled);
        interleave.afterResolve(() => setBotMemoryScope("isolated"));
        await expect(execute(job)).rejects.toThrow();
        await execute(job);
        expect(bankPosts()).toEqual([
          { bank: "own", body: expect.stringContaining("I'm moving to Lisbon.") },
        ]);
      },
      { spaceDefaultScope: "isolated", botMemoryScope: "shared" },
    ));

  it("narrows a submission whose Space default restricts between the scope decision and the dispatch", () =>
    withRetentionFixture(
      async ({ capture, schedule, execute, bankPosts, interleave, setSpaceDefaultScope }) => {
        resetHindsightBankState();
        const scheduled = await capture();
        const job = await schedule(scheduled);
        interleave.atWatchdog(() => setSpaceDefaultScope("isolated"));
        await expect(execute(job)).rejects.toThrow();
        await execute(job);
        expect(bankPosts()).toEqual([
          { bank: "own", body: expect.stringContaining("I'm moving to Lisbon.") },
        ]);
      },
      { spaceDefaultScope: "shared" },
    ));

  it("narrows a submission whose bot scope restricts between the scope decision and the dispatch", () =>
    withRetentionFixture(
      async ({ capture, schedule, execute, bankPosts, interleave, setBotMemoryScope }) => {
        resetHindsightBankState();
        const scheduled = await capture();
        const job = await schedule(scheduled);
        interleave.atWatchdog(() => setBotMemoryScope("isolated"));
        await expect(execute(job)).rejects.toThrow();
        await execute(job);
        expect(bankPosts()).toEqual([
          { bank: "own", body: expect.stringContaining("I'm moving to Lisbon.") },
        ]);
      },
      { spaceDefaultScope: "isolated", botMemoryScope: "shared" },
    ));

  it("blocks a concurrent Space default restriction behind the admitted dispatch and narrows later submissions", () =>
    withRetentionFixture(
      async ({
        capture,
        schedule,
        execute,
        bankPosts,
        holdNextMemoryPost,
        awaitBlockedUpdate,
        setSpaceDefaultScope,
      }) => {
        resetHindsightBankState();
        const scheduled = await capture();
        const job = await schedule(scheduled);
        const gate = holdNextMemoryPost();
        const admitted = execute(job);
        // The guarded admission holds its row locks from before the outbound POST until commit.
        await gate.arrived;
        const restriction = setSpaceDefaultScope("isolated");
        await awaitBlockedUpdate("space_memory_configs");
        gate.release();
        await admitted;
        await restriction;
        // The already-admitted write keeps its admission-time authority: both banks.
        expect(bankPosts()).toEqual([
          { bank: "own", body: expect.stringContaining("I'm moving to Lisbon.") },
          { bank: "team", body: expect.stringContaining("I'm moving to Lisbon.") },
        ]);
        // A new submission after the restriction stays in the bot's own bank.
        await execute(job);
        expect(bankPosts()).toEqual([
          { bank: "own", body: expect.stringContaining("I'm moving to Lisbon.") },
          { bank: "team", body: expect.stringContaining("I'm moving to Lisbon.") },
          { bank: "own", body: expect.stringContaining("I'm moving to Lisbon.") },
        ]);
      },
      { spaceDefaultScope: "shared" },
    ));

  it("blocks a concurrent bot scope restriction behind the admitted dispatch and narrows later submissions", () =>
    withRetentionFixture(
      async ({
        capture,
        schedule,
        execute,
        bankPosts,
        holdNextMemoryPost,
        awaitBlockedUpdate,
        setBotMemoryScope,
      }) => {
        resetHindsightBankState();
        const scheduled = await capture();
        const job = await schedule(scheduled);
        const gate = holdNextMemoryPost();
        const admitted = execute(job);
        await gate.arrived;
        const restriction = setBotMemoryScope("isolated");
        await awaitBlockedUpdate('"bots"');
        gate.release();
        await admitted;
        await restriction;
        expect(bankPosts()).toEqual([
          { bank: "own", body: expect.stringContaining("I'm moving to Lisbon.") },
          { bank: "team", body: expect.stringContaining("I'm moving to Lisbon.") },
        ]);
        await execute(job);
        expect(bankPosts()).toEqual([
          { bank: "own", body: expect.stringContaining("I'm moving to Lisbon.") },
          { bank: "team", body: expect.stringContaining("I'm moving to Lisbon.") },
          { bank: "own", body: expect.stringContaining("I'm moving to Lisbon.") },
        ]);
      },
      { spaceDefaultScope: "isolated", botMemoryScope: "shared" },
    ));

  it("polls a pending shared write to settlement without resubmitting content after the Space narrows", () =>
    withRetentionFixture(
      async ({
        capture,
        schedule,
        execute,
        bankPosts,
        requests,
        pendingJob,
        setSpaceDefaultScope,
      }) => {
        resetHindsightBankState();
        const scheduled = await capture();
        const job = await schedule(scheduled);
        await execute(job);
        const submitted = bankPosts();
        expect(submitted).toEqual([
          { bank: "own", body: expect.stringContaining("I'm moving to Lisbon.") },
          { bank: "team", body: expect.stringContaining("I'm moving to Lisbon.") },
        ]);
        await setSpaceDefaultScope("isolated");
        const pending = pendingJob();
        expect(pending).toBeDefined();
        await execute(pending!);
        // Settlement only polls the already-admitted operations; it never submits content again.
        expect(bankPosts()).toEqual(submitted);
        expect(requests().some((request) => request.path.includes("/operations/"))).toBe(true);
      },
      { spaceDefaultScope: "shared" },
    ));

  it("keeps a turn out of the shared bank when the Space widens after the job is enqueued", () =>
    withRetentionFixture(
      async ({ capture, schedule, execute, bankPosts, setSpaceDefaultScope }) => {
        resetHindsightBankState();
        const scheduled = await capture();
        expect(scheduled.scope).toBe("isolated");
        const job = await schedule(scheduled);
        await setSpaceDefaultScope("shared");
        await execute(job);
        expect(bankPosts()).toEqual([
          { bank: "own", body: expect.stringContaining("I'm moving to Lisbon.") },
        ]);
      },
    ));

  it("keeps a turn out of the shared bank when the bot's scope widens after the job is enqueued", () =>
    withRetentionFixture(
      async ({ capture, schedule, execute, bankPosts, setBotMemoryScope }) => {
        resetHindsightBankState();
        const scheduled = await capture();
        expect(scheduled.scope).toBe("isolated");
        const job = await schedule(scheduled);
        await setBotMemoryScope("shared");
        await execute(job);
        expect(bankPosts()).toEqual([
          { bank: "own", body: expect.stringContaining("I'm moving to Lisbon.") },
        ]);
      },
      { spaceDefaultScope: "shared", botMemoryScope: "isolated" },
    ));

  it("fails closed to the own bank when a legacy job carries no captured scope under a narrowed Space", () =>
    withRetentionFixture(async ({ ids, capture, execute, bankPosts }) => {
      resetHindsightBankState();
      const { connectionIdentity } = await capture();
      await execute({
        name: "memory.retain-turn",
        payload: { runId: ids.run, connectionIdentity },
      } as never);
      expect(bankPosts()).toEqual([
        { bank: "own", body: expect.stringContaining("I'm moving to Lisbon.") },
      ]);
    }));

  it("restores shared retention when a restriction is granted back before the delayed execution", () =>
    withRetentionFixture(
      async ({ capture, schedule, execute, bankPosts, setSpaceDefaultScope }) => {
        resetHindsightBankState();
        const scheduled = await capture();
        expect(scheduled.scope).toBe("shared");
        await setSpaceDefaultScope("isolated");
        await setSpaceDefaultScope("shared");
        const job = await schedule(scheduled);
        await execute(job);
        expect(bankPosts()).toEqual([
          { bank: "own", body: expect.stringContaining("I'm moving to Lisbon.") },
          { bank: "team", body: expect.stringContaining("I'm moving to Lisbon.") },
        ]);
      },
      { spaceDefaultScope: "shared" },
    ));

  it("refuses a shared-bank submission while the locked current bot scope is isolated at admission", () =>
    withRetentionFixture(
      async ({ capture, schedule, execute, bankPosts, interleave, setBotMemoryScope }) => {
        resetHindsightBankState();
        // The turn is scheduled under shared authority.
        const scheduled = await capture();
        expect(scheduled.scope).toBe("shared");
        const job = await schedule(scheduled);
        // The bot restricts to isolated before the delayed execution, so the resolver binds the
        // isolated scope into the guard.
        await setBotMemoryScope("isolated");
        // The bot widens back to shared after the resolver completed but before retention's own
        // bot read, so the execution computes a shared request from the re-widened row.
        interleave.afterResolve(() => setBotMemoryScope("shared"));
        // The pre-existing isolated scope is restored at the pre-submission watchdog, between
        // the scope decision and the dispatch, so the locked current authority is isolated.
        interleave.atWatchdog(() => setBotMemoryScope("isolated"));
        // The first execution either admits the shared request (the defect) or refuses it; the
        // bounded retry re-resolves under the restored isolated authority.
        await execute(job).catch(() => undefined);
        interleave.afterResolve(null);
        interleave.atWatchdog(null);
        await execute(job);
        // While the admission locks hold an isolated bot scope, no submission may reach the
        // shared team bank, whatever scope the execution's own snapshot computed.
        expect(bankPosts().filter((post) => post.bank === "team")).toEqual([]);
        expect(bankPosts().some((post) => post.bank === "own")).toBe(true);
      },
      { spaceDefaultScope: "isolated", botMemoryScope: "shared" },
    ));
});
