import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import type { AdapterContext, SecretStore } from "@rakazo/adapter-kit";
import { deferred } from "@rakazo/core/test-async";
import { asSystem, createDb, runAsTenant } from "@rakazo/db";
import { describe, expect, it, vi } from "vitest";
import {
  purgeClearedConversationMemory,
  retryConversationMemoryPurge,
} from "./conversation-memory-cleanup.js";
import { recoverRetiredHistoryJobs } from "./memory-history-origin.js";
import { SpaceMemoryProviderResolver } from "./memory-provider-factory.js";
import { expireRetiredBotMemoryCredentials } from "./retired-memory-credentials.js";

const databaseUrl = process.env.DATABASE_URL;
const ownerUrl = process.env.DATABASE_MIGRATION_URL;
const describePostgres =
  process.env.VERIFY_DATABASE && databaseUrl && ownerUrl ? describe : describe.skip;

async function withProviderFixture(
  exercise: (fixture: {
    ids: {
      space: string;
      otherSpace: string;
      user: string;
      a: string;
      b: string;
      secretA: string;
      secretC: string;
    };
    db: ReturnType<typeof createDb>;
    prisma: ReturnType<typeof createDb>["prisma"];
    received: Array<{ auth: string; path: string; method: string; endpoint: string }>;
    context: (botId: string) => AdapterContext;
    resolveConnection: SpaceMemoryProviderResolver["resolve"];
    recall: (botId: string) => Promise<void>;
    save: (
      botId: string,
      history?: { threadId: string; generation: number },
      expected?: boolean,
    ) => Promise<void>;
    restartResolver: () => void;
    setEchoCredential: (value: boolean) => void;
    resolver: SpaceMemoryProviderResolver;
    replacementEndpoint: string;
    failNextWrite: () => void;
    setOperationStatus: (status: string) => void;
    holdNextWrite: (gate: () => Promise<void>) => void;
  }) => Promise<void>,
) {
  const keys = new Map([
    ["Bearer synthetic-memory-alpha", "A"],
    ["Bearer synthetic-memory-beta", "B"],
    ["Bearer synthetic-memory-charlie", "C"],
    ["Bearer synthetic-memory-space", "Space"],
  ]);
  const received: Array<{ auth: string; path: string; method: string; endpoint: string }> = [];
  let echoCredential = false;
  let failWrite = false;
  let operationStatus = "pending";
  let beforeWrite: (() => Promise<void>) | undefined;
  async function startEndpoint(endpoint: string) {
    const server = createServer(async (req, res) => {
      req.resume();
      const auth = keys.get(req.headers.authorization ?? "");
      received.push({
        auth: auth ?? "unrecognized",
        path: req.url ?? "",
        method: req.method ?? "",
        endpoint,
      });
      if (req.method === "POST" && beforeWrite) {
        const wait = beforeWrite;
        beforeWrite = undefined;
        await wait();
      }
      const failed = failWrite && req.method === "POST" && !(req.url ?? "").endsWith("/search");
      if (failed) failWrite = false;
      res.writeHead(!auth ? 401 : failed ? 503 : 200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify(
          req.url?.includes("/operations/")
            ? { status: operationStatus }
            : {
                items: [],
                results: echoCredential ? [{ memory: req.headers.authorization }] : [],
              },
        ),
      );
    });
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", resolve);
    });
    return { server, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}` };
  }
  const initial = await startEndpoint("initial");
  const replacement = await startEndpoint("replacement");
  vi.stubEnv("MCP_ALLOW_PRIVATE_ENDPOINT", "true");
  const db = createDb(databaseUrl!, { encryptContent: false });
  const owner = createDb(ownerUrl!, { encryptContent: false });
  const prisma = asSystem(owner.prisma);
  const ids = {
    user: randomUUID(),
    org: randomUUID(),
    space: randomUUID(),
    otherSpace: randomUUID(),
    a: randomUUID(),
    b: randomUUID(),
    secretA: randomUUID(),
    secretB: randomUUID(),
    secretC: randomUUID(),
    spaceSecret: randomUUID(),
  };
  const credentials = {
    [ids.secretA]: "synthetic-memory-alpha",
    [ids.secretB]: "synthetic-memory-beta",
    [ids.secretC]: "synthetic-memory-charlie",
    [ids.spaceSecret]: "synthetic-memory-space",
  };
  const secrets = {
    load: vi.fn(async (_ciphertext: string, id: string) => {
      const apiKey = credentials[id];
      if (!apiKey) throw new Error("Unexpected synthetic credential selection");
      return JSON.stringify({ apiKey });
    }),
  } as unknown as SecretStore;
  const settings = {
    mode: "local",
    baseUrl: initial.url,
  };
  function context(botId: string): AdapterContext {
    return {
      botId,
      operationId: "r01-synthetic",
      traceId: "r01-synthetic",
      spaceId: ids.space,
      userId: ids.user,
      signal: new AbortController().signal,
    };
  }
  try {
    await prisma.user.create({
      data: { id: ids.user, name: "Test user", email: `${ids.user}@rakazo.test` },
    });
    await prisma.organization.create({
      data: { id: ids.org, name: "Test organization", slug: ids.org, createdAt: new Date() },
    });
    for (const id of [ids.space, ids.otherSpace]) {
      await prisma.space.create({
        data: { id, organizationId: ids.org, name: id, createdByUserId: ids.user },
      });
    }
    for (const id of [ids.a, ids.b]) {
      await prisma.bot.create({
        data: { id, name: "Test bot", spaceId: ids.space, userId: ids.user, color: "blue" },
      });
    }
    for (const [id, kind] of [
      [ids.secretA, "bot-memory-provider"],
      [ids.secretB, "bot-memory-provider"],
      [ids.secretC, "bot-memory-provider"],
      [ids.spaceSecret, "memory-provider"],
    ] as const) {
      await prisma.secret.create({
        data: {
          id,
          kind,
          spaceId: ids.space,
          userId: ids.user,
          ciphertext: "fixture-ciphertext",
        },
      });
    }
    await prisma.spaceMemoryConfig.create({
      data: {
        spaceId: ids.space,
        userId: ids.user,
        provider: "supermemory",
        settings,
        secretId: ids.spaceSecret,
      },
    });
    for (const [botId, secretId] of [
      [ids.a, ids.secretA],
      [ids.b, ids.secretB],
    ] as const) {
      await prisma.botMemoryConnection.create({
        data: {
          botId,
          spaceId: ids.space,
          revision: randomUUID(),
          mode: "CUSTOM",
          provider: "supermemory",
          settings,
          secretId,
        },
      });
    }
    let resolver = new SpaceMemoryProviderResolver(db.prisma, secrets);
    function resolveConnection(spaceId: string, botId: string) {
      return runAsTenant({ spaceId: ids.space, userId: ids.user }, () =>
        resolver.resolve(spaceId, botId),
      );
    }
    async function recall(botId: string) {
      const resolved = await resolveConnection(ids.space, botId);
      expect(resolved).not.toBeNull();
      const output = await runAsTenant({ spaceId: ids.space, userId: ids.user }, () =>
        resolved!.provider.recall(
          { query: "fixture", limit: 1, botId, scope: "isolated" },
          context(botId),
        ),
      );
      expect(output).toEqual({ ok: true, value: [] });
    }
    async function save(
      botId: string,
      history?: { threadId: string; generation: number },
      expected = true,
    ) {
      const resolved = await resolveConnection(ids.space, botId);
      expect(resolved).not.toBeNull();
      const output = await runAsTenant({ spaceId: ids.space, userId: ids.user }, () =>
        resolved!.provider.save(
          {
            content: "synthetic fact",
            source: history
              ? { kind: "history", generation: history.generation }
              : { kind: "durable" },
            botId,
            scope: "isolated",
          },
          { ...context(botId), ...(history ? { threadId: history.threadId } : {}) },
        ),
      );
      expect(output.ok).toBe(expected);
    }
    await exercise({
      ids,
      db,
      prisma,
      received,
      context,
      resolveConnection,
      recall,
      save,
      resolver,
      replacementEndpoint: replacement.url,
      holdNextWrite: (gate) => {
        beforeWrite = gate;
      },
      setOperationStatus: (status) => {
        operationStatus = status;
      },
      failNextWrite: () => {
        failWrite = true;
      },
      restartResolver: () => {
        resolver = new SpaceMemoryProviderResolver(db.prisma, secrets);
      },
      setEchoCredential: (value) => {
        echoCredential = value;
      },
    });
  } finally {
    try {
      await prisma.organization.deleteMany({ where: { id: ids.org } });
      await prisma.user.deleteMany({ where: { id: ids.user } });
    } finally {
      vi.unstubAllEnvs();
      await Promise.all([
        db.pool.end(),
        owner.pool.end(),
        new Promise<void>((resolve) => initial.server.close(() => resolve())),
        new Promise<void>((resolve) => replacement.server.close(() => resolve())),
      ]);
    }
  }
}

describePostgres("per-bot memory resolution against PostgreSQL and HTTP", () => {
  it("keeps actual save and recall authentication separate, including restart and secret removal", () =>
    withProviderFixture(
      async ({
        ids,
        db,
        prisma,
        received,
        context,
        resolveConnection,
        recall,
        save,
        restartResolver,
        setEchoCredential,
      }) => {
        await save(ids.a);
        await recall(ids.b);
        await recall(ids.a);
        expect(received.map(({ auth, path }) => [auth, path.endsWith("/search")])).toEqual([
          ["A", false],
          ["B", true],
          ["A", true],
        ]);
        const before = received.length;
        await Promise.all([save(ids.b), recall(ids.a)]);
        expect(
          received
            .slice(before)
            .map(({ auth }) => auth)
            .sort(),
        ).toEqual(["A", "B"]);
        restartResolver();
        await recall(ids.b);
        expect(received.at(-1)?.auth).toBe("B");
        const selected = await resolveConnection(ids.space, ids.b);
        const echoed = await runAsTenant({ spaceId: ids.space, userId: ids.user }, async () => {
          setEchoCredential(true);
          try {
            return await selected!.provider.recall(
              { query: "echo", limit: 1, botId: ids.b, scope: "isolated" },
              context(ids.b),
            );
          } finally {
            setEchoCredential(false);
          }
        });
        expect(echoed.ok).toBe(false);
        const beforeRefusals = received.length;
        const held = await resolveConnection(ids.space, ids.a);
        expect(held).not.toBeNull();
        const foreignRead = await runAsTenant({ spaceId: ids.otherSpace, userId: ids.user }, () =>
          db.prisma.botMemoryConnection.findMany({ where: { spaceId: ids.space } }),
        );
        expect(foreignRead).toEqual([]);
        await expect(resolveConnection(ids.otherSpace, ids.a)).resolves.toBeNull();
        await prisma.secret.delete({ where: { id: ids.secretA } });
        const where = { botId_spaceId: { botId: ids.a, spaceId: ids.space } };
        expect(await prisma.botMemoryConnection.findUnique({ where })).toMatchObject({
          mode: "CUSTOM",
          secretId: null,
        });
        await expect(resolveConnection(ids.space, ids.a)).resolves.toBeNull();
        const stale = await runAsTenant({ spaceId: ids.space, userId: ids.user }, () =>
          held!.provider.recall(
            { query: "held", limit: 1, botId: ids.a, scope: "isolated" },
            context(ids.a),
          ),
        );
        expect(stale.ok).toBe(false);
        await prisma.botMemoryConnection.update({ where, data: { mode: "DISABLED" } });
        await expect(resolveConnection(ids.space, ids.a)).resolves.toBeNull();
        expect(received).toHaveLength(beforeRefusals);
      },
    ));

  it("cleans conversation memory using the original credential after the bot row has gone", () =>
    withProviderFixture(async ({ ids, prisma, received, context, save, resolver }) => {
      const thread = await prisma.thread.create({
        data: {
          spaceId: ids.space,
          userId: ids.user,
          botId: ids.a,
          historyCompactionGeneration: 3,
        },
      });
      await save(ids.a, { threadId: thread.id, generation: 3 });
      expect(received.map(({ auth, method }) => [auth, method])).toEqual([["A", "POST"]]);
      await prisma.bot.delete({ where: { id: ids.a } });
      expect(await prisma.thread.findUnique({ where: { id: thread.id } })).toBeNull();
      expect(await prisma.secret.findUnique({ where: { id: ids.secretA } })).not.toBeNull();
      const rows = await prisma.memoryHistoryWrite.findMany({ where: { threadId: thread.id } });
      expect(rows).toHaveLength(1);
      const origin = rows[0]!;
      expect(origin).toMatchObject({
        cleanupState: "pending",
        writeState: "accepted",
        generation: 3,
      });
      const foreignContext = { ...context(ids.a), spaceId: ids.otherSpace };
      await expect(
        runAsTenant(foreignContext, () =>
          resolver.removeRetiredHistory(foreignContext, { kind: "origin", originId: origin.id }),
        ),
      ).resolves.toBe("unknown");
      expect(received.map(({ auth, method }) => [auth, method])).toEqual([["A", "POST"]]);
      const originalWrite = received.length;
      await runAsTenant({ spaceId: ids.space, userId: ids.user }, () =>
        purgeClearedConversationMemory({ memoryProviders: resolver }, context(ids.a), {
          kind: "bot",
          botId: ids.a,
          threadId: thread.id,
        }),
      );
      expect(received.slice(originalWrite).map(({ auth, method }) => [auth, method])).toEqual([
        ["A", "DELETE"],
      ]);
      await expect(
        runAsTenant(context(ids.a), () =>
          resolver.removeRetiredHistory(context(ids.a), { kind: "origin", originId: origin.id }),
        ),
      ).resolves.toBe("removed");
      expect(received.slice(originalWrite)).toHaveLength(1);
    }));

  it.each([
    { scenario: "when the original credential remains authorized", revoked: false },
    { scenario: "after explicit revocation of the original credential", revoked: true },
  ])("routes each historical generation only to its own origin $scenario", ({ revoked }) =>
    withProviderFixture(
      async ({ ids, prisma, received, context, save, resolver, replacementEndpoint }) => {
        const actor = context(ids.a);
        const thread = await prisma.thread.create({
          data: { spaceId: ids.space, userId: ids.user, botId: ids.a },
        });
        await save(ids.a, { threadId: thread.id, generation: 0 });
        await prisma.thread.update({
          where: { id: thread.id },
          data: { historyCompactionGeneration: 1 },
        });
        await prisma.botMemoryConnection.update({
          where: { botId_spaceId: { botId: ids.a, spaceId: ids.space } },
          data: {
            revision: randomUUID(),
            secretId: ids.secretC,
            settings: { mode: "local", baseUrl: replacementEndpoint },
          },
        });
        await save(ids.a, { threadId: thread.id, generation: 1 });
        await prisma.thread.delete({ where: { id: thread.id } });
        const [older, newer] = await prisma.memoryHistoryWrite.findMany({
          where: { threadId: thread.id },
          orderBy: { generation: "asc" },
        });
        expect(older?.generation).toBe(0);
        expect(newer?.generation).toBe(1);
        if (revoked) await prisma.secret.delete({ where: { id: ids.secretA } });
        const attempt = (originId: string) =>
          runAsTenant(actor, () =>
            resolver.removeRetiredHistory(actor, { kind: "origin", originId }),
          );
        await expect(attempt(older!.id)).resolves.toBe(revoked ? "blocked" : "removed");
        await expect(attempt(newer!.id)).resolves.toBe("removed");
        expect(received.map(({ auth, method, endpoint }) => [auth, method, endpoint])).toEqual([
          ["A", "POST", "initial"],
          ["C", "POST", "replacement"],
          ...(revoked ? [] : [["A", "DELETE", "initial"]]),
          ["C", "DELETE", "replacement"],
        ]);
        expect(
          await prisma.memoryHistoryWrite.findUnique({ where: { id: older!.id } }),
        ).toMatchObject({ cleanupState: revoked ? "credential_unavailable" : "removed" });
      },
    ),
  );

  it("preserves an ambiguous write and does not treat an unconfirmed provider result as removed", () =>
    withProviderFixture(
      async ({ ids, prisma, received, context, save, resolver, failNextWrite }) => {
        const actor = context(ids.a);
        const thread = await prisma.thread.create({
          data: { spaceId: ids.space, userId: ids.user, botId: ids.a },
        });
        failNextWrite();
        await save(ids.a, { threadId: thread.id, generation: 0 }, false);
        await prisma.thread.delete({ where: { id: thread.id } });
        const origin = await prisma.memoryHistoryWrite.findFirstOrThrow({
          where: { threadId: thread.id },
        });
        await expect(
          runAsTenant(actor, () =>
            resolver.removeRetiredHistory(actor, { kind: "origin", originId: origin.id }),
          ),
        ).resolves.toBe("blocked");
        expect(received.map(({ auth, method }) => [auth, method])).toEqual([["A", "POST"]]);
        expect(
          await prisma.memoryHistoryWrite.findUnique({ where: { id: origin.id } }),
        ).toMatchObject({ cleanupState: "ambiguous" });
      },
    ));

  it("quarantines duplicate legacy jobs as unknown without any provider request", () =>
    withProviderFixture(async ({ ids, db, context, received }) => {
      const threadId = randomUUID();
      const legacy = {
        threadId,
        spaceId: ids.space,
        userId: ids.user,
        botId: ids.a,
        generations: [2, 3],
        connectionIdentity: "unverified-assertion",
      };
      await runAsTenant(context(ids.a), async () => {
        await retryConversationMemoryPurge({ prisma: db.prisma }, legacy);
        await retryConversationMemoryPurge({ prisma: db.prisma }, legacy);
        const rows = await db.prisma.legacyMemoryHistoryCleanup.findMany({
          where: { threadId },
          orderBy: { generation: "asc" },
        });
        expect(rows.map((row) => row.generation)).toEqual([2, 3]);
        expect(JSON.stringify(rows)).not.toContain(legacy.connectionIdentity);
      });
      const foreign = { ...context(ids.a), spaceId: ids.otherSpace };
      await expect(
        runAsTenant(foreign, () =>
          db.prisma.legacyMemoryHistoryCleanup.findMany({ where: { threadId } }),
        ),
      ).resolves.toEqual([]);
      expect(received).toEqual([]);
    }));

  it.each(["group deletion", "bot deletion from a surviving group"] as const)(
    "checks the original pending receipt after %s before purging exact history",
    (deletion) =>
      withProviderFixture(
        async ({
          ids,
          prisma,
          received,
          context,
          resolveConnection,
          resolver,
          setOperationStatus,
        }) => {
          const actor = context(ids.a);
          const group = await prisma.chatGroup.create({
            data: { spaceId: ids.space, userId: ids.user, name: "Test group" },
          });
          await prisma.chatGroupMember.createMany({
            data: [
              { groupId: group.id, botId: ids.a },
              { groupId: group.id, botId: ids.b },
            ],
          });
          const thread = await prisma.thread.create({
            data: { spaceId: ids.space, userId: ids.user, groupId: group.id },
          });
          const where = { botId_spaceId: { botId: ids.a, spaceId: ids.space } };
          const current = await prisma.botMemoryConnection.findUniqueOrThrow({ where });
          await prisma.botMemoryConnection.update({
            where,
            data: { provider: "hindsight", revision: randomUUID() },
          });
          const original = (await resolveConnection(ids.space, ids.a))!.provider;
          const submitted = await runAsTenant(actor, () =>
            original.retainConversation!(
              {
                botId: ids.a,
                botName: "Test bot",
                userName: "Test user",
                conversation: "group",
                scope: "isolated",
                threadId: thread.id,
                generation: 0,
                runId: randomUUID(),
                turns: [
                  { role: "user", content: "Test question", timestamp: new Date().toISOString() },
                ],
              },
              actor,
            ),
          );
          expect(submitted).toMatchObject({ ok: true, value: { pending: expect.any(String) } });
          await prisma.botMemoryConnection.update({
            where,
            data: { provider: current.provider, revision: randomUUID() },
          });
          if (deletion === "group deletion") {
            await prisma.chatGroup.delete({ where: { id: group.id } });
            expect(await prisma.thread.findUnique({ where: { id: thread.id } })).toBeNull();
          } else {
            await prisma.$transaction(async (tx) => {
              await tx.chatGroupMember.deleteMany({ where: { groupId: group.id, botId: ids.a } });
              await tx.botDeletion.create({
                data: {
                  id: ids.a,
                  spaceId: ids.space,
                  name: "Test bot",
                  deletedByUserId: ids.user,
                  memoriesPreserved: false,
                },
              });
              await tx.bot.delete({ where: { id: ids.a } });
            });
            expect(await prisma.thread.findUnique({ where: { id: thread.id } })).not.toBeNull();
            expect(
              await prisma.chatGroupMember.findMany({
                where: { groupId: group.id },
                select: { botId: true },
              }),
            ).toEqual([{ botId: ids.b }]);
          }
          const origin = await prisma.memoryHistoryWrite.findFirstOrThrow({
            where: { threadId: thread.id },
          });
          const attempt = () =>
            runAsTenant(actor, () =>
              resolver.removeRetiredHistory(actor, { kind: "origin", originId: origin.id }),
            );
          await expect(attempt()).resolves.toBe("retry");
          expect(received.map(({ method }) => method)).toEqual(["POST", "GET"]);
          setOperationStatus("not_found");
          await expect(attempt()).resolves.toBe("retry");
          expect(received.map(({ method }) => method)).toEqual(["POST", "GET", "GET"]);
          setOperationStatus("completed");
          await expect(attempt()).resolves.toBe("removed");
          expect(received.filter(({ method }) => method === "DELETE")).toHaveLength(2);
          expect(
            received.every(
              ({ auth, path }) => auth === "A" && path.startsWith("/v1/default/banks/"),
            ),
          ).toBe(true);
        },
      ),
  );

  it("never sends with a deleted bot’s credential past the cleanup grace period", () =>
    withProviderFixture(async ({ ids, db, prisma, received, context, save, resolver }) => {
      const actor = context(ids.a);
      const thread = await prisma.thread.create({
        data: { spaceId: ids.space, userId: ids.user, botId: ids.a },
      });
      await save(ids.a, { threadId: thread.id, generation: 0 });
      await prisma.$transaction(async (tx) => {
        await tx.botDeletion.create({
          data: {
            id: ids.a,
            spaceId: ids.space,
            name: "Test bot",
            deletedByUserId: ids.user,
            memoriesPreserved: false,
            deletedAt: new Date("2000-01-01T00:00:00Z"),
          },
        });
        await tx.bot.delete({ where: { id: ids.a } });
      });
      const origin = await prisma.memoryHistoryWrite.findFirstOrThrow({
        where: { threadId: thread.id },
      });
      await expect(
        runAsTenant(actor, () =>
          resolver.removeRetiredHistory(actor, { kind: "origin", originId: origin.id }),
        ),
      ).resolves.toBe("blocked");
      expect(received.map(({ auth, method }) => [auth, method])).toEqual([["A", "POST"]]);
      expect(
        await prisma.memoryHistoryWrite.findUnique({ where: { id: origin.id } }),
      ).toMatchObject({ cleanupState: "credential_unavailable" });
      await expireRetiredBotMemoryCredentials(db.prisma);
      expect(await prisma.secret.findUnique({ where: { id: ids.secretA } })).toBeNull();
      expect(
        await prisma.botMemoryConnection.count({
          where: { botId: ids.b, secretId: { not: null } },
        }),
      ).toBe(1);
    }));

  it("restores a missing backup for a pending origin once without widening its payload", () =>
    withProviderFixture(async ({ ids, db, prisma, received, save }) => {
      const thread = await prisma.thread.create({
        data: { spaceId: ids.space, userId: ids.user, botId: ids.a },
      });
      await save(ids.a, { threadId: thread.id, generation: 0 });
      await prisma.thread.delete({ where: { id: thread.id } });
      const origin = await prisma.memoryHistoryWrite.findFirstOrThrow({
        where: { threadId: thread.id },
      });
      const key = `memory.remove-retired-history:${origin.id}`;
      await prisma.$queryRaw`SELECT key FROM graphile_worker.remove_job(${key})`;
      const read = () => prisma.$queryRaw<
        Array<{ task_identifier: string; payload: unknown; attempts: number }>
      >`
        SELECT t.identifier AS task_identifier, j.payload, j.attempts FROM graphile_worker._private_jobs j
        JOIN graphile_worker._private_tasks t ON t.id = j.task_id WHERE j.key = ${key}
      `;
      expect(await read()).toEqual([]);
      await recoverRetiredHistoryJobs(db.prisma);
      await recoverRetiredHistoryJobs(db.prisma);
      expect(await read()).toEqual([
        {
          task_identifier: "memory.remove-retired-history",
          payload: { originId: origin.id },
          attempts: 0,
        },
      ]);
      expect(received.map(({ method }) => method)).toEqual(["POST"]);
    }));

  it("serializes a history write with credential revocation and refuses the old provider after commit", () =>
    withProviderFixture(
      async ({
        ids,
        prisma,
        received,
        context,
        resolveConnection,
        save,
        holdNextWrite,
        replacementEndpoint,
      }) => {
        const actor = context(ids.a);
        const thread = await prisma.thread.create({
          data: { spaceId: ids.space, userId: ids.user, botId: ids.a },
        });
        const original = (await resolveConnection(ids.space, ids.a))!.provider;
        const entered = deferred<void>();
        const release = deferred<void>();
        holdNextWrite(async () => {
          entered.resolve();
          await release.promise;
        });
        const writing = save(ids.a, { threadId: thread.id, generation: 0 });
        await entered.promise;
        const label = `r01-rotate-${randomUUID()}`;
        const rotation = prisma.$transaction(async (tx) => {
          await tx.$queryRaw`SELECT set_config('application_name', ${label}, true)`;
          await tx.botMemoryConnection.update({
            where: { botId_spaceId: { botId: ids.a, spaceId: ids.space } },
            data: {
              revision: randomUUID(),
              secretId: ids.secretC,
              settings: { mode: "local", baseUrl: replacementEndpoint },
            },
          });
          await tx.secret.delete({ where: { id: ids.secretA } });
        });
        try {
          await vi.waitFor(async () => {
            const [state] = await prisma.$queryRaw<Array<{ blocked: boolean }>>`
            SELECT cardinality(pg_blocking_pids(pid)) > 0 AS blocked FROM pg_stat_activity WHERE application_name = ${label}
          `;
            expect(state?.blocked).toBe(true);
          });
        } finally {
          release.resolve();
          await Promise.all([writing, rotation]);
        }
        const after = await runAsTenant(actor, () =>
          original.recall({ botId: ids.a, query: "fixture", scope: "isolated", limit: 1 }, actor),
        );
        expect(after.ok).toBe(false);
        expect(received.map(({ method, auth }) => [method, auth])).toEqual([["POST", "A"]]);
        await save(ids.a, { threadId: thread.id, generation: 0 });
        expect(received.map(({ method, auth, endpoint }) => [method, auth, endpoint])).toEqual([
          ["POST", "A", "initial"],
          ["POST", "C", "replacement"],
        ]);
      },
    ));
});
