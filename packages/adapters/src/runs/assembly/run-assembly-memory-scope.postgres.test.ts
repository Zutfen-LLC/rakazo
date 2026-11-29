import { createHash, randomUUID } from "node:crypto";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import type { SecretStore } from "@rakazo/adapter-kit";
import { deferred } from "@rakazo/core/test-async";
import { asSystem, createDb, runAsTenant } from "@rakazo/db";
import { describe, expect, it, vi } from "vitest";
import { SpaceMemoryProviderResolver } from "../../memory/memory-provider-factory.js";
import { resetHindsightBankState } from "../../providers/memory/hindsight/hindsight-memory-provider.js";
import { MAX_RECALLED_MEMORIES } from "../../runtime/context/history-compaction.prompt.js";
import type { RunExecutorServices, RunHold } from "../lifecycle/run-attempt.js";
import { connectRun, loadRunRecords, loadSavedTurn } from "./run-assembly-records.js";

const databaseUrl = process.env.DATABASE_URL;
const ownerUrl = process.env.DATABASE_MIGRATION_URL;
const describePostgres =
  process.env.VERIFY_DATABASE && databaseUrl && ownerUrl ? describe : describe.skip;

const apiKey = "synthetic-hindsight-assembly";

/** The same bank names Hindsight derives from the Space and bot ids. */
function teamBank(spaceId: string): string {
  return `rakazo-${createHash("sha256").update(spaceId).digest("hex")}`;
}

function ownBank(spaceId: string, botId: string): string {
  return `${teamBank(spaceId)}-${createHash("sha256").update(botId).digest("hex")}`;
}

type Assembled = {
  records: Awaited<ReturnType<typeof loadRunRecords>>;
  connected: Awaited<ReturnType<typeof connectRun>>;
};

/**
 * The production run assembly against deterministic PostgreSQL and a controlled Hindsight
 * endpoint: loadSavedTurn → loadRunRecords → connectRun, exactly as assembleRunTurn drives them.
 * The bot record and the memory connection resolve concurrently inside loadRunRecords's single
 * Promise.all; when `interleaveRestriction` is set, a bot scope restriction deterministically
 * lands between the assembly's own bot read (which still sees the old scope) and the resolver's
 * bot read (which sees the restricted row and binds it into the guard). The assembly must not
 * reach the shared team bank from the stale bot record, and the guarded admission must refuse a
 * shared request the rows under its locks do not authorize — whatever scope a caller computed.
 */
async function withAssemblyFixture(
  exercise: (fixture: {
    ids: { space: string; bot: string; user: string; run: string };
    prisma: ReturnType<typeof createDb>["prisma"];
    /** The production assembly for the seeded run, under tenant scope. */
    assemble: () => Promise<Assembled>;
    /** Auto-recall exactly as run assembly issues it, with the assembled scope. */
    recallThroughAssembly: (assembled: Assembled) => Promise<{ ok: boolean }>;
    /** The durable save exactly as the memory tool issues it, with the assembled scope. */
    saveThroughAssembly: (assembled: Assembled) => Promise<{ ok: boolean }>;
    /** A request with a caller-chosen scope, through the same assembled guarded provider. */
    recallWithScope: (
      assembled: Assembled,
      scope: "isolated" | "shared",
    ) => Promise<{ ok: boolean }>;
    saveWithScope: (assembled: Assembled, scope: "isolated" | "shared") => Promise<{ ok: boolean }>;
    /** Every request the endpoint received that touched the shared team bank. */
    teamRequests: () => Array<{ method: string; path: string; body: string }>;
    /** Every request the endpoint received that touched the bot's own bank. */
    ownRequests: () => Array<{ method: string; path: string; body: string }>;
  }) => Promise<void>,
  options: {
    spaceDefaultScope?: "isolated" | "shared";
    botMemoryScope?: string | null;
    custom?: { defaultMemoryScope: "isolated" | "shared" };
    interleaveRestriction?: boolean;
  } = {},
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
      res.end(
        JSON.stringify(
          req.url?.includes("/operations/")
            ? { status: "completed" }
            : { items: [], results: [], text: "" },
        ),
      );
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
  const settings = { mode: "local", baseUrl };
  /**
   * The deterministic interleave. The assembly's bot read applies the restriction once it has
   * the row; the resolver's bot read waits for it, so the resolver binds the restricted scope
   * while the assembly keeps the record it loaded first. Both are the real tenant reads.
   */
  const restrictionLanded = deferred<void>();
  const bound = <T extends object>(target: T, prop: string | symbol) => {
    const value = Reflect.get(target, prop, target);
    return typeof value === "function"
      ? (value as (...args: unknown[]) => unknown).bind(target)
      : value;
  };
  const assemblyBot = new Proxy(db.prisma.bot, {
    get(target, prop) {
      if (prop === "findUniqueOrThrow") {
        return async (args: Parameters<typeof db.prisma.bot.findUniqueOrThrow>[0]) => {
          const bot = await target.findUniqueOrThrow(args);
          if (options.interleaveRestriction && args.where.id === ids.bot) {
            await prisma.bot.update({ where: { id: ids.bot }, data: { memoryScope: "isolated" } });
            restrictionLanded.resolve();
          }
          return bot;
        };
      }
      return bound(target, prop);
    },
  });
  const assemblyPrisma = new Proxy(db.prisma, {
    get(target, prop) {
      if (prop === "bot") return assemblyBot;
      return bound(target, prop);
    },
  }) as unknown as typeof db.prisma;
  const resolverBot = new Proxy(db.prisma.bot, {
    get(target, prop) {
      if (prop === "findFirst") {
        return async (args: Parameters<typeof db.prisma.bot.findFirst>[0]) => {
          if (options.interleaveRestriction) await restrictionLanded.promise;
          return target.findFirst(args);
        };
      }
      return bound(target, prop);
    },
  });
  const resolverPrisma = new Proxy(db.prisma, {
    get(target, prop) {
      if (prop === "bot") return resolverBot;
      return bound(target, prop);
    },
  }) as unknown as typeof db.prisma;
  const resolver = new SpaceMemoryProviderResolver(resolverPrisma, secrets);
  const tenant = { spaceId: ids.space, userId: ids.user };
  const events = {
    append: async () => undefined,
    notify: async () => undefined,
  };
  const assemble = async () => {
    return runAsTenant(tenant, async () => {
      const runRow = await db.prisma.run.findUniqueOrThrow({ where: { id: ids.run } });
      const executorDeps = {
        prisma: assemblyPrisma,
        secretStore: secrets,
        memoryProviders: resolver,
        events,
      } as unknown as RunExecutorServices["executorDeps"];
      const services = {
        executorDeps,
        contextStrategy: "current",
        resolveConnectedModel: () => {
          throw new Error("The scope fixture assembles no model.");
        },
      } as unknown as RunExecutorServices;
      const hold = {
        deps: executorDeps,
        run: runRow,
        runId: ids.run,
        workerId: "assembly-scope-test",
        fence: 1,
        computerLease: null,
        lease: { valid: true },
        secrets: [],
        abort: { controller: null },
      } as unknown as RunHold;
      const saved = await loadSavedTurn(services, hold);
      const records = await loadRunRecords(services, hold, { saved });
      const connected = await connectRun(services, hold, { records });
      return { records, connected };
    });
  };
  const recallThroughAssembly = async (assembled: Assembled) => {
    expect(assembled.connected.semanticMemory).not.toBeNull();
    expect(assembled.connected.memoryScope).not.toBeNull();
    return runAsTenant(tenant, async () => {
      const response = await assembled.connected.semanticMemory!.recall(
        {
          query: assembled.records.task.prompt,
          includeExternal: false,
          scope: assembled.connected.memoryScope!,
          botId: assembled.records.bot.id,
          limit: MAX_RECALLED_MEMORIES,
        },
        assembled.connected.context,
      );
      return { ok: response.ok };
    });
  };
  const saveThroughAssembly = async (assembled: Assembled) => {
    return runAsTenant(tenant, async () => {
      const response = await assembled.connected.semanticMemory!.save(
        {
          content: "Fixture durable fact for scope authority.",
          scope: assembled.connected.memoryScope!,
          botId: assembled.records.bot.id,
          source: { kind: "durable" },
        },
        assembled.connected.context,
      );
      return { ok: response.ok };
    });
  };
  const recallWithScope = async (assembled: Assembled, scope: "isolated" | "shared") => {
    return runAsTenant(tenant, async () => {
      const response = await assembled.connected.semanticMemory!.recall(
        {
          query: assembled.records.task.prompt,
          includeExternal: false,
          scope,
          botId: assembled.records.bot.id,
          limit: MAX_RECALLED_MEMORIES,
        },
        assembled.connected.context,
      );
      return { ok: response.ok };
    });
  };
  const saveWithScope = async (assembled: Assembled, scope: "isolated" | "shared") => {
    return runAsTenant(tenant, async () => {
      const response = await assembled.connected.semanticMemory!.save(
        {
          content: "Fixture durable fact for scope authority.",
          scope,
          botId: assembled.records.bot.id,
          source: { kind: "durable" },
        },
        assembled.connected.context,
      );
      return { ok: response.ok };
    });
  };
  const teamRequests = () =>
    received.filter((request) => request.path.includes(`/banks/${teamBank(ids.space)}/`));
  const ownRequests = () =>
    received.filter((request) =>
      request.path.includes(`/banks/${ownBank(ids.space, ids.bot)}/`),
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
        memoryScope: options.botMemoryScope ?? null,
      },
    });
    await prisma.secret.create({
      data: {
        id: ids.secret,
        kind: options.custom ? "bot-memory-provider" : "memory-provider",
        spaceId: ids.space,
        userId: ids.user,
        ciphertext: "fixture-ciphertext",
      },
    });
    if (options.custom) {
      await prisma.botMemoryConnection.create({
        data: {
          botId: ids.bot,
          spaceId: ids.space,
          revision: randomUUID(),
          mode: "CUSTOM",
          provider: "hindsight",
          settings,
          secretId: ids.secret,
          defaultMemoryScope: options.custom.defaultMemoryScope,
        },
      });
    } else {
      await prisma.spaceMemoryConfig.create({
        data: {
          spaceId: ids.space,
          userId: ids.user,
          provider: "hindsight",
          settings,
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
        prompt: "fixture turn prompt",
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
        status: "running",
        trigger: "user",
        sourceMessageId: ids.sourceMessage,
      },
    });
    await exercise({
      ids,
      prisma,
      assemble,
      recallThroughAssembly,
      saveThroughAssembly,
      recallWithScope,
      saveWithScope,
      teamRequests,
      ownRequests,
    });
  } finally {
    try {
      await prisma.memoryHistoryWrite.deleteMany({ where: { spaceId: ids.space } });
      await prisma.organization.deleteMany({ where: { id: ids.org } });
      await prisma.user.deleteMany({ where: { id: ids.user } });
    } finally {
      vi.unstubAllEnvs();
      await Promise.all([db.pool.end(), owner.pool.end()]);
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }
}

describePostgres("run assembly memory scope authority (PostgreSQL)", () => {
  it("never reaches the shared bank when the resolver bound a scope the assembly's bot record never saw", () =>
    withAssemblyFixture(
      async ({
        assemble,
        recallThroughAssembly,
        saveThroughAssembly,
        teamRequests,
        ownRequests,
      }) => {
        resetHindsightBankState();
        const assembled = await assemble();
        // The assembly loaded the bot under shared scope; the restriction landed before the
        // resolver read the row, so the resolved provider is isolated-bound.
        const recalled = await recallThroughAssembly(assembled);
        const saved = await saveThroughAssembly(assembled);
        expect(recalled.ok).toBe(true);
        expect(saved.ok).toBe(true);
        // Whatever scope the assembly computed from its own bot record, no request may reach
        // the shared team bank while the locked current authority is isolated.
        expect(teamRequests()).toEqual([]);
        expect(ownRequests().length).toBeGreaterThan(0);
      },
      { botMemoryScope: "shared", spaceDefaultScope: "isolated", interleaveRestriction: true },
    ));

  it("refuses a shared request the isolated-bound provider did not authorize", () =>
    withAssemblyFixture(
      async ({ assemble, recallWithScope, saveWithScope, teamRequests, ownRequests }) => {
        resetHindsightBankState();
        const assembled = await assemble();
        // A caller-provided scope is a request, not authorization: the guarded admission
        // checks it against the effective scope of the rows it locks.
        const recalled = await recallWithScope(assembled, "shared");
        const saved = await saveWithScope(assembled, "shared");
        expect(recalled.ok).toBe(false);
        expect(saved.ok).toBe(false);
        expect(teamRequests()).toEqual([]);
        expect(ownRequests()).toEqual([]);
      },
      { botMemoryScope: "shared", spaceDefaultScope: "isolated", interleaveRestriction: true },
    ));

  it("keeps legitimate shared recall and writes working", () =>
    withAssemblyFixture(
      async ({
        assemble,
        recallThroughAssembly,
        saveThroughAssembly,
        teamRequests,
        ownRequests,
      }) => {
        resetHindsightBankState();
        const assembled = await assemble();
        const recalled = await recallThroughAssembly(assembled);
        const saved = await saveThroughAssembly(assembled);
        expect(recalled.ok).toBe(true);
        expect(saved.ok).toBe(true);
        expect(teamRequests().length).toBeGreaterThan(0);
        expect(ownRequests().length).toBeGreaterThan(0);
      },
      { botMemoryScope: "shared", spaceDefaultScope: "isolated" },
    ));

  it("enforces request-level scope authority for CUSTOM connections", () =>
    withAssemblyFixture(
      async ({ assemble, recallThroughAssembly, recallWithScope, teamRequests, ownRequests }) => {
        resetHindsightBankState();
        const assembled = await assemble();
        // The custom connection defaults to shared, but the bot's own scope is isolated, so
        // the effective scope — and every request through the assembly — stays isolated.
        const recalled = await recallThroughAssembly(assembled);
        expect(recalled.ok).toBe(true);
        expect(teamRequests()).toEqual([]);
        expect(ownRequests().length).toBeGreaterThan(0);
        // A caller-provided shared scope is not authorization under CUSTOM either.
        const shared = await recallWithScope(assembled, "shared");
        expect(shared.ok).toBe(false);
        expect(teamRequests()).toEqual([]);
      },
      { botMemoryScope: "isolated", custom: { defaultMemoryScope: "shared" } },
    ));

  it("keeps a custom connection's shared default working for a bot without its own scope", () =>
    withAssemblyFixture(
      async ({
        assemble,
        recallThroughAssembly,
        saveThroughAssembly,
        teamRequests,
        ownRequests,
      }) => {
        resetHindsightBankState();
        const assembled = await assemble();
        const recalled = await recallThroughAssembly(assembled);
        const saved = await saveThroughAssembly(assembled);
        expect(recalled.ok).toBe(true);
        expect(saved.ok).toBe(true);
        expect(teamRequests().length).toBeGreaterThan(0);
        expect(ownRequests().length).toBeGreaterThan(0);
      },
      { custom: { defaultMemoryScope: "shared" } },
    ));
});
