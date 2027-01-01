import { randomUUID } from "node:crypto";
import type { SemanticMemoryProvider } from "@rakazo/adapter-kit";
import { dispatchBackgroundJob } from "@rakazo/adapter-kit";
import {
  asSystem,
  clearThread,
  createDb,
  provisionMessagingIdentity,
  runAsSystem,
  runAsTenant,
} from "@rakazo/db";
import { runOnce } from "graphile-worker";
import { describe, expect, it, vi } from "vitest";
import { createBackgroundJobHandlers } from "../runs/wakeups/background-job-handlers.js";
import { loadAccountMemoryProvider } from "./account-memory-provider.js";
import type { HistoryMemoryResolver } from "./conversation-memory-cleanup.js";
import {
  recoverRetiredHistoryJobs,
  removeRetiredMemoryHistory,
  secretVersion,
} from "./memory-history-origin.js";
import { expireRetiredBotMemoryCredentials } from "./retired-memory-credentials.js";

const databaseUrl = process.env.DATABASE_URL;
const ownerUrl = process.env.DATABASE_MIGRATION_URL;
const dbTests =
  process.env.VERIFY_DATABASE === "1" && databaseUrl && ownerUrl ? describe : describe.skip;
const task = "memory.remove-retired-history";

function fixtureProvider() {
  return {
    describe: () => ({
      id: "fixture",
      contractVersion: "1",
      adapterVersion: "1",
      capabilities: {
        recall: true,
        save: true,
        purgeHistory: true,
        sharedScope: true,
        purgesByThread: true,
      } as const,
    }),
    recall: vi.fn<SemanticMemoryProvider["recall"]>(),
    save: vi.fn<SemanticMemoryProvider["save"]>(),
    purgeHistory: vi
      .fn<SemanticMemoryProvider["purgeHistory"]>()
      .mockResolvedValue({ ok: true, value: undefined }),
    retainedConversationSettled: vi
      .fn<NonNullable<SemanticMemoryProvider["retainedConversationSettled"]>>()
      .mockResolvedValue({ ok: true, value: { settled: true } }),
  } satisfies SemanticMemoryProvider;
}

dbTests("durable historical memory on PostgreSQL and Graphile", () => {
  it("restarts dispatch without retargeting the credential, provider, or generation", async () => {
    const admin = createDb(ownerUrl!);
    const runtime = createDb(databaseUrl!);
    const system = asSystem(admin.prisma);
    const prefix = randomUUID();
    const originId = `${prefix}:origin`;
    const key = `${task}:${originId}`;
    const identity = await runAsSystem("historical memory fixture", () =>
      provisionMessagingIdentity(admin.prisma, {
        provider: "email",
        address: `${prefix}@example.test`,
      }),
    );
    const { spaceId, userId, botId, threadId } = identity;
    const original = {
      id: `${prefix}:old`,
      ciphertext: "fixture-old",
      spaceId,
      userId,
      kind: "bot-memory-provider",
    };
    const replacement = { ...original, id: `${prefix}:new`, ciphertext: "fixture-new" };
    const noProofId = `${prefix}:automatic-prune`;
    const wrongVersionId = `${prefix}:wrong-version`;
    const ambiguousId = `${prefix}:unconfirmed`;
    const extraIds = [noProofId, wrongVersionId, ambiguousId];
    const provider = fixtureProvider();
    const resolve = vi.fn();
    const open = vi
      .fn<Parameters<typeof removeRetiredMemoryHistory>[3]>()
      .mockResolvedValue(provider);
    const jobs = () =>
      admin.pool.query<{ attempts: number; run_at: Date; payload: unknown }>(
        `SELECT j.attempts, j.run_at, jobs.payload FROM graphile_worker.jobs j
       JOIN graphile_worker._private_jobs jobs USING (id) WHERE j.key = $1`,
        [key],
      );
    const makeDue = () =>
      admin.pool.query("UPDATE graphile_worker._private_jobs SET run_at = now() WHERE key = $1", [
        key,
      ]);
    const dispatch = async () => {
      const worker = createDb(databaseUrl!);
      const memoryProviders: HistoryMemoryResolver = {
        resolve,
        removeRetiredHistory: (context, target) =>
          removeRetiredMemoryHistory(worker.prisma, context, target, open),
      };
      const handlers = createBackgroundJobHandlers({
        prisma: worker.prisma,
        memoryProviders,
      } as Pick<
        Parameters<typeof createBackgroundJobHandlers>[0],
        "prisma" | "memoryProviders"
      > as Parameters<typeof createBackgroundJobHandlers>[0]);
      try {
        await runOnce({
          pgPool: worker.pool,
          taskList: {
            [task]: (payload, helpers) =>
              dispatchBackgroundJob(handlers, task, payload, undefined, {
                number: helpers.job.attempts,
                max: helpers.job.max_attempts,
              }),
          },
        });
      } finally {
        await worker.prisma.$disconnect();
        await worker.pool.end();
      }
    };
    try {
      await system.secret.create({ data: original });
      await system.botMemoryConnection.create({
        data: {
          spaceId,
          botId,
          mode: "CUSTOM",
          revision: "old",
          provider: "fixture-original",
          settings: { endpoint: "old" },
          secretId: original.id,
        },
      });
      const origin = {
        id: originId,
        spaceId,
        userId,
        botId,
        threadId,
        generation: 0,
        provider: "fixture-original",
        settings: { endpoint: "old" },
        secretId: original.id,
        secretKind: original.kind,
        secretVersion: secretVersion(original.ciphertext),
        pendingReceipt: "fixture-receipt",
        createdAt: new Date(Date.now() - 60_000),
      };
      await system.memoryHistoryWrite.create({ data: { ...origin, id: noProofId } });
      // Automatic retention advances the cursor too, but does not authorize semantic erasure.
      await system.thread.update({
        where: { id: threadId },
        data: { historyCompactionGeneration: 1 },
      });
      const context = {
        spaceId,
        userId,
        botId,
        threadId,
        operationId: "fixture",
        traceId: "fixture",
        signal: new AbortController().signal,
      };
      const remove = (id: string) =>
        runAsTenant({ spaceId, userId }, () =>
          removeRetiredMemoryHistory(admin.prisma, context, { kind: "origin", originId: id }, open),
        );
      await expect(remove(noProofId)).resolves.toBe("blocked");
      expect(open).not.toHaveBeenCalled();
      await admin.pool.query("SELECT graphile_worker.remove_job($1)", [`${task}:${noProofId}`]);
      await recoverRetiredHistoryJobs(runtime.prisma);
      const unapproved = await admin.pool.query(
        "SELECT key FROM graphile_worker.jobs WHERE key = $1",
        [`${task}:${noProofId}`],
      );
      expect(unapproved.rows).toEqual([]);
      await runAsTenant({ spaceId, userId }, () =>
        clearThread(admin.prisma, { spaceId, botId, threadId }),
      );
      await expect(remove(noProofId)).resolves.toBe("removed");
      expect(provider.purgeHistory).toHaveBeenCalledExactlyOnceWith(
        { botId, threadId, generations: [0] },
        expect.anything(),
      );
      open.mockClear();
      provider.purgeHistory.mockClear();
      provider.retainedConversationSettled.mockClear();
      await system.memoryHistoryWrite.create({ data: { ...origin, generation: 2 } });
      await system.memoryHistoryWrite.createMany({
        data: [
          {
            ...origin,
            id: wrongVersionId,
            generation: 2,
            secretVersion: secretVersion("different-bytes"),
          },
          { ...origin, id: ambiguousId, generation: 2, pendingReceipt: null },
        ],
      });
      await system.$transaction(async (tx) => {
        await tx.secret.create({ data: replacement });
        await tx.secret.update({
          where: { id: original.id },
          data: { memoryCleanupUntil: new Date(Date.now() + 60_000) },
        });
        await tx.botMemoryConnection.update({
          where: { botId_spaceId: { botId, spaceId } },
          data: {
            revision: "new",
            provider: "fixture-replacement",
            settings: { endpoint: "new" },
            secretId: replacement.id,
          },
        });
        await tx.botDeletion.create({
          data: {
            id: botId,
            spaceId,
            name: "Fixture",
            deletedByUserId: userId,
            memoriesPreserved: false,
          },
        });
        await tx.bot.delete({ where: { id: botId } });
      });
      await expect(remove(wrongVersionId)).resolves.toBe("blocked");
      await expect(remove(ambiguousId)).resolves.toBe("blocked");
      expect(open).not.toHaveBeenCalled();
      expect(
        (await system.memoryHistoryWrite.findUniqueOrThrow({ where: { id: wrongVersionId } }))
          .cleanupState,
      ).toBe("credential_unavailable");
      expect(
        (await system.memoryHistoryWrite.findUniqueOrThrow({ where: { id: ambiguousId } }))
          .cleanupState,
      ).toBe("ambiguous");
      for (const id of extraIds)
        await admin.pool.query("SELECT graphile_worker.remove_job($1)", [`${task}:${id}`]);
      expect(
        (await system.secret.findUniqueOrThrow({ where: { id: replacement.id } }))
          .memoryCleanupUntil,
      ).toBeInstanceOf(Date);
      expect(
        (await system.memoryHistoryWrite.findUniqueOrThrow({ where: { id: originId } }))
          .cleanupState,
      ).toBe("pending");
      expect((await jobs()).rows).toMatchObject([{ attempts: 0, payload: { originId } }]);
      // Simulate a missing backup, then let real reconciliation rebuild the key before dispatch.
      await admin.pool.query(`SELECT graphile_worker.remove_job($1)`, [key]);
      await recoverRetiredHistoryJobs(runtime.prisma);
      provider.retainedConversationSettled.mockResolvedValueOnce({
        ok: true,
        value: { settled: false },
      });
      await dispatch();
      expect(provider.purgeHistory).not.toHaveBeenCalled();
      expect(provider.retainedConversationSettled).toHaveBeenCalledWith(
        "fixture-receipt",
        expect.anything(),
        { requireTerminalReceipt: true },
      );
      const afterFailure = (await jobs()).rows;
      expect(afterFailure).toMatchObject([{ attempts: 1, payload: { originId } }]);
      await recoverRetiredHistoryJobs(runtime.prisma);
      expect((await jobs()).rows).toEqual(afterFailure);
      await makeDue();
      await dispatch();
      expect(open).toHaveBeenCalledTimes(2);
      for (const [attempt] of open.mock.calls) {
        expect(attempt).toMatchObject({
          provider: "fixture-original",
          settings: { endpoint: "old" },
          secret: { id: original.id, ciphertext: original.ciphertext },
        });
      }
      expect(resolve).not.toHaveBeenCalled();
      expect(provider.purgeHistory).toHaveBeenCalledExactlyOnceWith(
        { botId, threadId, generations: [2] },
        expect.objectContaining({ spaceId, userId, botId, threadId }),
      );
      expect(
        await system.memoryHistoryWrite.findUniqueOrThrow({ where: { id: originId } }),
      ).toMatchObject({ cleanupState: "removed", pendingReceipt: null });
      expect((await jobs()).rows).toEqual([]);
      await system.secret.update({
        where: { id: original.id },
        data: { memoryCleanupUntil: new Date(0) },
      });
      await expireRetiredBotMemoryCredentials(runtime.prisma);
      expect(await system.secret.findUnique({ where: { id: original.id } })).toBeNull();
      expect(await system.secret.findUnique({ where: { id: replacement.id } })).not.toBeNull();
    } finally {
      for (const id of [originId, ...extraIds])
        await admin.pool.query("SELECT graphile_worker.remove_job($1)", [`${task}:${id}`]);
      await system.memoryHistoryWrite.deleteMany({
        where: { id: { in: [originId, ...extraIds] } },
      });
      await system.organization.deleteMany({ where: { spaces: { some: { id: spaceId } } } });
      await system.user.deleteMany({ where: { id: userId } });
      await runtime.prisma.$disconnect();
      await runtime.pool.end();
      await admin.prisma.$disconnect();
      await admin.pool.end();
    }
  });

  it("does not resolve a retired account credential as the active provider", async () => {
    const admin = createDb(ownerUrl!);
    const system = asSystem(admin.prisma);
    const id = randomUUID();
    const kind = "memory-provider-account";
    const load = vi.fn(async () =>
      JSON.stringify({
        provider: "fixture",
        settings: {},
        credentials: {},
        defaultMemoryScope: "isolated",
      }),
    );
    try {
      await system.user.create({ data: { id, name: "Fixture", email: `${id}@example.test` } });
      await system.secret.createMany({
        data: [
          { id: `${id}:active`, userId: id, kind, ciphertext: "active", createdAt: new Date(0) },
          {
            id: `${id}:retired`,
            userId: id,
            kind,
            ciphertext: "retired",
            memoryCleanupUntil: new Date(Date.now() + 60_000),
          },
        ],
      });
      await expect(loadAccountMemoryProvider(system, { load }, id)).resolves.toMatchObject({
        secret: { id: `${id}:active` },
      });
      expect(load).toHaveBeenCalledExactlyOnceWith("active", `${id}:active`);
    } finally {
      await system.user.deleteMany({ where: { id } });
      await admin.prisma.$disconnect();
      await admin.pool.end();
    }
  });
});
