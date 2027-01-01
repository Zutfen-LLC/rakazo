import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import { setTimeout as delay } from "node:timers/promises";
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

import {
  recoverRetiredHistoryJobs,
  removeRetiredMemoryHistory,
  secretVersion,
} from "./memory-history-origin.js";
import { SpaceMemoryProviderResolver } from "./memory-provider-factory.js";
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
    const exhaustedId = `${prefix}:exhausted`;
    const exhaustedKey = `${task}:${exhaustedId}`;
    const extraIds = [noProofId, wrongVersionId, ambiguousId, exhaustedId];
    const lockedIds = Array.from({ length: 100 }, (_, n) => `${prefix}:locked:${n}`);
    const provider = fixtureProvider();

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
    const team = `rakazo-${createHash("sha256").update(spaceId).digest("hex")}`;
    const own = `${team}-${createHash("sha256").update(botId).digest("hex")}`;
    const operationId = randomUUID();
    const operation = `/v1/default/banks/${own}/operations/${operationId}`;
    const requests: { method: string | undefined; path: string; authenticated: boolean }[] = [];
    let completed = false;
    const server = createServer((req, res) => {
      const path = req.url ?? "";
      const authenticated = req.headers.authorization === "Bearer fixture-old-hindsight";
      requests.push({ method: req.method, path, authenticated });
      if (!authenticated) {
        res.writeHead(401).end();
      } else if (path === operation && completed) {
        res.writeHead(200, { "content-type": "application/json" }).end('{"status":"completed"}');
      } else if (req.method === "DELETE" && path.includes("/documents/")) {
        res.writeHead(204).end();
      } else {
        res.writeHead(404).end();
      }
    });
    const load = vi.fn(async (ciphertext: string, id: string) => {
      if (id !== original.id || ciphertext !== original.ciphertext) throw new Error("wrong seal");
      return JSON.stringify({ apiKey: "fixture-old-hindsight" });
    });
    const dispatch = async () => {
      const worker = createDb(databaseUrl!);
      const memoryProviders = new SpaceMemoryProviderResolver(worker.prisma, { load }, true);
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
      server.listen(0, "127.0.0.1");
      await once(server, "listening");
      const addr = server.address();
      if (!addr || typeof addr === "string") throw new Error("fixture must bind a loopback port");
      const settings = { mode: "local", baseUrl: `http://127.0.0.1:${addr.port}` };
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
        provider: "hindsight",
        settings,
        secretId: original.id,
        secretKind: original.kind,
        secretVersion: secretVersion(original.ciphertext),
        pendingReceipt: JSON.stringify([{ bank: own, operationId }]),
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
          removeRetiredMemoryHistory(
            runtime.prisma,
            context,
            { kind: "origin", originId: id },
            open,
          ),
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
      const holder = await admin.pool.connect();
      let cleanup: ReturnType<typeof remove> | undefined;
      try {
        await holder.query("BEGIN");
        const {
          rows: [backend],
        } = await holder.query<{ pid: number }>("SELECT pg_backend_pid() AS pid");
        await holder.query("SELECT id FROM secrets WHERE id = $1 FOR UPDATE", [original.id]);
        cleanup = remove(noProofId);
        void cleanup.catch(() => undefined);
        const deadline = Date.now() + 2_000;
        let waiting = false;
        while (Date.now() < deadline) {
          const { rows } = await admin.pool.query(
            `SELECT pid FROM pg_stat_activity WHERE $1 = ANY(pg_blocking_pids(pid))
             AND query LIKE '%secrets%' AND wait_event_type = 'Lock'`,
            [backend?.pid],
          );
          if (rows.length) {
            waiting = true;
            break;
          }
          await delay(10);
        }
        expect(waiting).toBe(true);
        // The credential owner can still take the provenance lock in the shared order.
        await holder.query("SELECT id FROM memory_history_writes WHERE id = $1 FOR UPDATE NOWAIT", [
          noProofId,
        ]);
        expect(open).not.toHaveBeenCalled();
      } finally {
        await holder.query("ROLLBACK");
        holder.release();
        await cleanup?.catch(() => undefined);
      }
      await expect(cleanup).resolves.toBe("removed");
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
      await system.memoryHistoryWrite.createMany({
        data: lockedIds.map((id) => ({ ...origin, id, cleanupState: "pending" })),
      });
      await system.memoryHistoryWrite.create({
        data: { ...origin, id: exhaustedId, cleanupState: "pending" },
      });
      await admin.pool.query(
        `SELECT graphile_worker.add_job($1, json_build_object('originId', $2::text),
           job_key => $3, max_attempts => 1)`,
        [task, exhaustedId, exhaustedKey],
      );
      await admin.pool.query(
        "UPDATE graphile_worker._private_jobs SET attempts = 1 WHERE key = $1",
        [exhaustedKey],
      );
      const queueHolder = await admin.pool.connect();
      try {
        await queueHolder.query("BEGIN");
        await queueHolder.query(
          "SELECT id FROM memory_history_writes WHERE id = ANY($1::text[]) FOR UPDATE",
          [lockedIds],
        );
        await recoverRetiredHistoryJobs(runtime.prisma);
        expect((await jobs()).rows).toMatchObject([{ attempts: 0, payload: { originId } }]);
        expect(
          (
            await admin.pool.query(
              "SELECT key FROM graphile_worker.jobs WHERE key = ANY($1::text[])",
              [lockedIds.map((id) => `${task}:${id}`)],
            )
          ).rows,
        ).toEqual([]);
      } finally {
        await queueHolder.query("ROLLBACK");
        queueHolder.release();
      }
      await system.memoryHistoryWrite.deleteMany({ where: { id: { in: lockedIds } } });
      expect(
        await system.memoryHistoryWrite.findUniqueOrThrow({ where: { id: exhaustedId } }),
      ).toMatchObject({ cleanupState: "retry_exhausted" });
      expect(
        (
          await admin.pool.query("SELECT attempts FROM graphile_worker.jobs WHERE key = $1", [
            exhaustedKey,
          ])
        ).rows,
      ).toEqual([{ attempts: 1 }]);
      await dispatch();
      // A 404 is not a terminal settlement receipt. The post-restart attempt sees completion.
      expect(requests).toEqual([{ method: "GET", path: operation, authenticated: true }]);
      const afterFailure = (await jobs()).rows;
      expect(afterFailure).toMatchObject([{ attempts: 1, payload: { originId } }]);
      await recoverRetiredHistoryJobs(runtime.prisma);
      expect((await jobs()).rows).toEqual(afterFailure);
      completed = true;
      await makeDue();
      await dispatch();
      expect(load.mock.calls).toEqual([
        [original.ciphertext, original.id],
        [original.ciphertext, original.id],
      ]);
      const session = `rakazo-${threadId}-2-${botId}`;
      const expected = [own, team].flatMap((bank) => {
        const root = `/v1/default/banks/${bank}`;
        return [
          `DELETE ${root}/sessions/${session}`,
          `DELETE ${root}/documents/${session}`,
          `GET ${root}/documents?${new URLSearchParams({ tags: `session:${session}`, tags_match: "all_strict", limit: "100" })}`,
        ];
      });
      expect(requests.every(({ authenticated }) => authenticated)).toBe(true);
      expect(requests.map(({ method, path }) => `${method} ${path}`).sort()).toEqual(
        [`GET ${operation}`, `GET ${operation}`, ...expected].sort(),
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
      if (server.listening) {
        await new Promise<void>((resolve, reject) => {
          server.close((error) => (error ? reject(error) : resolve()));
        });
      }
      await admin.pool.query(
        "SELECT graphile_worker.remove_job(key) FROM unnest($1::text[]) AS key",
        [[originId, ...extraIds, ...lockedIds].map((id) => `${task}:${id}`)],
      );
      await system.memoryHistoryWrite.deleteMany({
        where: { id: { in: [originId, ...extraIds, ...lockedIds] } },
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

  it("opens only the exact retired account credential while its owner remains an owner", async () => {
    const admin = createDb(ownerUrl!);
    const runtime = createDb(databaseUrl!);
    const system = asSystem(admin.prisma);
    const prefix = randomUUID();
    const { spaceId, userId, botId, threadId } = await runAsSystem("account custody fixture", () =>
      provisionMessagingIdentity(admin.prisma, {
        provider: "email",
        address: `${prefix}@example.test`,
      }),
    );
    const credential = {
      id: `${prefix}:account`,
      userId,
      kind: "memory-provider-account",
      ciphertext: "synthetic-account-origin",
      memoryCleanupUntil: new Date(Date.now() + 60_000),
    };
    const base = {
      spaceId,
      userId,
      botId,
      threadId,
      generation: 0,
      provider: "fixture-account",
      settings: {},
      secretId: credential.id,
      secretKind: credential.kind,
      secretVersion: secretVersion(credential.ciphertext),
      accountSecretOwnerId: userId,
      writeState: "accepted",
      createdAt: new Date(Date.now() - 60_000),
    };
    const originId = `${prefix}:approved`;
    const revokedId = `${prefix}:revoked`;
    const open = vi
      .fn<Parameters<typeof removeRetiredMemoryHistory>[3]>()
      .mockResolvedValue(fixtureProvider());
    const remove = (id: string) =>
      runAsTenant({ spaceId, userId }, () =>
        removeRetiredMemoryHistory(
          runtime.prisma,
          {
            spaceId,
            userId,
            botId,
            operationId: "fixture",
            traceId: "fixture",
            signal: new AbortController().signal,
          },
          { kind: "origin", originId: id },
          open,
        ),
      );
    try {
      await system.secret.create({ data: credential });
      await system.memoryHistoryWrite.createMany({
        data: [
          { ...base, id: originId },
          { ...base, id: revokedId },
        ],
      });
      await runAsTenant({ spaceId, userId }, () =>
        clearThread(admin.prisma, { spaceId, botId, threadId }),
      );
      await expect(remove(originId)).resolves.toBe("removed");
      expect(open).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          accountOwned: true,
          secret: expect.objectContaining({ id: credential.id, ciphertext: credential.ciphertext }),
        }),
      );
      open.mockClear();
      const holder = await admin.pool.connect();
      let cleanup: ReturnType<typeof remove> | undefined;
      try {
        await holder.query("BEGIN");
        const {
          rows: [backend],
        } = await holder.query<{ pid: number }>("SELECT pg_backend_pid() AS pid");
        await holder.query(
          'UPDATE space_members SET role = $1 WHERE "spaceId" = $2 AND "userId" = $3',
          ["member", spaceId, userId],
        );
        cleanup = remove(revokedId);
        void cleanup.catch(() => undefined);
        await expect
          .poll(
            async () => {
              const { rows } = await admin.pool.query(
                `SELECT pid FROM pg_stat_activity WHERE $1 = ANY(pg_blocking_pids(pid))
             AND query LIKE '%space_members%' AND wait_event_type = 'Lock'`,
                [backend?.pid],
              );
              return rows.length;
            },
            { timeout: 2_000 },
          )
          .toBe(1);
        expect(open).not.toHaveBeenCalled();
        await holder.query("COMMIT");
      } finally {
        await holder.query("ROLLBACK");
        holder.release();
        await cleanup?.catch(() => undefined);
      }
      await expect(cleanup).resolves.toBe("blocked");
      expect(open).not.toHaveBeenCalled();
      expect(
        await system.memoryHistoryWrite.findUniqueOrThrow({ where: { id: revokedId } }),
      ).toMatchObject({ cleanupState: "credential_unavailable" });
    } finally {
      for (const id of [originId, revokedId]) {
        await admin.pool.query("SELECT graphile_worker.remove_job($1)", [`${task}:${id}`]);
      }
      await system.memoryHistoryWrite.deleteMany({ where: { id: { in: [originId, revokedId] } } });
      await system.organization.deleteMany({ where: { spaces: { some: { id: spaceId } } } });
      await system.user.deleteMany({ where: { id: userId } });
      await runtime.prisma.$disconnect();
      await runtime.pool.end();
      await admin.prisma.$disconnect();
      await admin.pool.end();
    }
  });
});
