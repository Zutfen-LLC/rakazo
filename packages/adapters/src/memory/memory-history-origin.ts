import { createHash } from "node:crypto";
import type {
  AdapterContext,
  BackgroundJobAttempt,
  SemanticMemoryProvider,
} from "@rakazo/adapter-kit";
import { deadlineSignal } from "@rakazo/core";
import type { PrismaClient } from "@rakazo/db";
import {
  isOwnerRole,
  Prisma,
  runAsSystem,
  runAsSystemInTransaction,
  runAsTenant,
} from "@rakazo/db";
import { ACCOUNT_MEMORY_PROVIDER_KIND } from "./account-memory-provider.js";

export function secretVersion(ciphertext: string): string {
  return createHash("sha256").update(ciphertext).digest("hex");
}

export type HistoryCleanupTarget =
  | { kind: "origin"; originId: string }
  | { kind: "bot" | "group-member"; botId: string; threadId: string; generation?: number }
  | { kind: "group"; memberBotIds: string[]; threadId: string };

export type HistoryCleanupResult = "removed" | "blocked" | "unknown" | "retry" | "no_origin";

type OriginDb = Pick<PrismaClient, "$transaction">;

// Upstream pruning also advances the generation and wakes the recovered trigger. Keep its
// pending row, but require an actual clear/deletion for dispatch and missing-job repair.
const deletionAuthorized = Prisma.sql`
  NOT EXISTS (
    SELECT FROM bot_deletions d WHERE d.id = origin."botId" AND d."spaceId" = origin."spaceId"
      AND d."memoriesPreserved"
  ) AND (
    EXISTS (
      SELECT FROM bot_deletions d WHERE d.id = origin."botId" AND d."spaceId" = origin."spaceId"
        AND d."deletedAt" >= origin."createdAt" AND NOT d."memoriesPreserved"
    ) OR NOT EXISTS (
      SELECT FROM threads t WHERE t.id = origin."threadId" AND t."spaceId" = origin."spaceId"
    ) OR EXISTS (
      SELECT FROM events e WHERE e."threadId" = origin."threadId" AND e."spaceId" = origin."spaceId"
        AND e.type = 'thread.cleared' AND e."createdAt" > origin."createdAt"
    )
  )`;

export async function removeRetiredMemoryHistory(
  prisma: OriginDb,
  context: AdapterContext,
  target: HistoryCleanupTarget,
  open: (input: {
    provider: string;
    settings: unknown;
    secret: { id: string; ciphertext: string };
    accountOwned: boolean;
  }) => Promise<SemanticMemoryProvider | null>,
): Promise<HistoryCleanupResult> {
  // Only records retired by the source transaction are executable. Queue or caller parameters
  // select records but never supply a destination, credential, generation or deletion permission.
  const filter =
    target.kind === "origin"
      ? { spaceId: context.spaceId, id: target.originId }
      : {
          spaceId: context.spaceId,
          threadId: target.threadId,
          ...(target.kind === "group"
            ? {}
            : { botId: target.botId, generation: target.generation }),
        };
  const items = await prisma.$transaction((tx) =>
    tx.memoryHistoryWrite.findMany({
      where: { ...filter, cleanupState: { not: "live" } },
      select: { id: true },
      orderBy: { id: "asc" },
    }),
  );
  if (!items.length) return target.kind === "origin" ? "unknown" : "no_origin";
  let blocked = false;
  let retry = false;
  for (const { id } of items) {
    const status = await prisma.$transaction(
      async (tx) => {
        const [locked] = await tx.$queryRaw<Array<{ cleanupState: string }>>`
        SELECT "cleanupState" FROM memory_history_writes
        WHERE id = ${id} AND "spaceId" = ${context.spaceId} FOR UPDATE
      `;
        if (locked?.cleanupState === "removed") return "removed";
        if (locked?.cleanupState !== "pending") return "blocked";
        // Receipt and write state are mutable. Use the version protected by the lock, not the scan.
        const item = await tx.memoryHistoryWrite.findUniqueOrThrow({ where: { id } });
        const [authority] = await runAsSystemInTransaction(
          tx,
          "verify exact historical erasure authority",
          () =>
            tx.$queryRaw<Array<{ authorized: boolean }>>`
            SELECT (${deletionAuthorized}) AS authorized FROM memory_history_writes origin
            WHERE origin.id = ${id} AND origin."spaceId" = ${context.spaceId}
          `,
        );
        if (!authority?.authorized) return "blocked";
        async function set(cleanupState: string) {
          await tx.memoryHistoryWrite.update({
            where: { id: item.id },
            data: { cleanupState, ...(cleanupState === "removed" ? { pendingReceipt: null } : {}) },
          });
        }
        if (item.writeState !== "accepted" && !item.pendingReceipt) {
          await set("ambiguous");
          return "blocked";
        }
        type OriginSecret = { id: string; ciphertext: string; remainingMs: number };
        const accountOwned = item.secretKind === ACCOUNT_MEMORY_PROVIDER_KIND;
        let secret: OriginSecret | undefined;
        if (accountOwned) {
          const [owner] = await tx.$queryRaw<Array<{ role: string }>>`
            SELECT role FROM space_members WHERE "spaceId" = ${item.spaceId}
            AND "userId" = ${item.accountSecretOwnerId} FOR SHARE
          `;
          if (owner && isOwnerRole(owner.role)) {
            [secret] = await runAsSystemInTransaction(
              tx,
              "open an exact account memory cleanup origin",
              () =>
                tx.$queryRaw<OriginSecret[]>`
                SELECT id, ciphertext,
                  GREATEST(0, LEAST(30000, COALESCE(FLOOR(EXTRACT(EPOCH FROM ("memoryCleanupUntil" - clock_timestamp())) * 1000), 30000)))::integer AS "remainingMs"
                FROM secrets WHERE id = ${item.secretId} AND "userId" = ${item.accountSecretOwnerId}
                AND "spaceId" IS NULL AND "organizationId" IS NULL AND kind = ${ACCOUNT_MEMORY_PROVIDER_KIND}
                FOR SHARE
              `,
            );
          }
        } else {
          [secret] = await tx.$queryRaw<OriginSecret[]>`
        SELECT id, ciphertext,
          GREATEST(0, LEAST(30000, COALESCE(FLOOR(EXTRACT(EPOCH FROM ("memoryCleanupUntil" - clock_timestamp())) * 1000), 30000)))::integer AS "remainingMs"
        FROM secrets WHERE id = ${item.secretId} AND "spaceId" = ${item.spaceId}
          AND kind = ${item.secretKind} FOR SHARE
      `;
        }
        if (
          !secret ||
          secret.remainingMs <= 0 ||
          secretVersion(secret.ciphertext) !== item.secretVersion
        ) {
          await set("credential_unavailable");
          return "blocked";
        }
        const signal = deadlineSignal(secret.remainingMs, context.signal);
        if (signal.aborted) return "retry";
        const provider = await open({
          provider: item.provider,
          settings: item.settings,
          secret,
          accountOwned,
        });
        if (!provider || signal.aborted) return "retry";
        const capabilities = provider.describe().capabilities;
        if (
          !capabilities.purgesByThread &&
          !(
            (target.kind === "bot" || target.kind === "origin") &&
            !provider.retainConversation &&
            capabilities.purgeHistory
          )
        ) {
          await set("ambiguous");
          return "blocked";
        }
        const cleanupContext = {
          ...context,
          userId: item.userId,
          botId: item.botId,
          threadId: item.threadId,
          signal,
        };
        if (item.pendingReceipt) {
          if (!provider.retainedConversationSettled) {
            await set("ambiguous");
            return "blocked";
          }
          const receipt = await provider.retainedConversationSettled(
            item.pendingReceipt,
            cleanupContext,
            { requireTerminalReceipt: true },
          );
          if (!receipt.ok || !receipt.value.settled) return "retry";
        }
        if (signal.aborted) return "retry";
        const purged = await provider.purgeHistory(
          { botId: item.botId, threadId: item.threadId, generations: [item.generation] },
          cleanupContext,
        );
        if (!purged.ok || purged.recheck || signal.aborted) return "retry";
        await set("removed");
        return "removed";
      },
      { timeout: 45_000 },
    );
    blocked ||= status === "blocked";
    retry ||= status === "retry";
  }
  return retry ? "retry" : blocked ? "blocked" : "removed";
}

export async function runRetiredHistoryJob(
  prisma: Pick<PrismaClient, "memoryHistoryWrite">,
  remove:
    | ((context: AdapterContext, target: HistoryCleanupTarget) => Promise<HistoryCleanupResult>)
    | undefined,
  originId: string,
  attempt?: BackgroundJobAttempt,
) {
  const origin = await runAsSystem("find the retired history owner", () =>
    prisma.memoryHistoryWrite.findUnique({
      where: { id: originId },
      select: { spaceId: true, userId: true, botId: true, cleanupState: true },
    }),
  );
  if (origin?.cleanupState !== "pending") return;
  const { spaceId, userId, botId } = origin;
  await runAsTenant({ spaceId, userId }, async () => {
    const operationId = "memory.remove-retired-history";
    try {
      const outcome = await remove?.(
        {
          spaceId,
          userId,
          botId,
          operationId,
          traceId: operationId,
          signal: new AbortController().signal,
        },
        { kind: "origin", originId },
      );
      if (!outcome || outcome === "retry" || outcome === "unknown" || outcome === "no_origin")
        throw new Error("Retired memory cleanup is not confirmed");
    } catch {
      if (attempt && attempt.number >= attempt.max) {
        await prisma.memoryHistoryWrite.updateMany({
          where: { id: originId, spaceId, cleanupState: "pending" },
          data: { cleanupState: "retry_exhausted" },
        });
      }
      throw new Error("Retired memory cleanup is not confirmed");
    }
  });
}

/** Rebuild a missing backup only. A present job keeps its original attempts, delay and lock. */
export async function recoverRetiredHistoryJobs(
  prisma: Pick<PrismaClient, "$queryRaw">,
): Promise<void> {
  await runAsSystem(
    "recover missing external memory cleanup jobs",
    () => prisma.$queryRaw`
    WITH exhausted AS MATERIALIZED (
      SELECT origin.id FROM memory_history_writes origin
      JOIN graphile_worker.jobs j ON j.key = 'memory.remove-retired-history:' || origin.id
      WHERE origin."cleanupState" = 'pending' AND j.attempts >= j.max_attempts AND j.locked_at IS NULL
        AND (${deletionAuthorized})
      ORDER BY origin.id LIMIT 100 FOR UPDATE OF origin SKIP LOCKED
    ), retired AS (
      UPDATE memory_history_writes origin SET "cleanupState" = 'retry_exhausted'
      FROM exhausted WHERE origin.id = exhausted.id AND origin."cleanupState" = 'pending'
    ), due AS MATERIALIZED (
      SELECT origin.id FROM memory_history_writes origin
      WHERE origin."cleanupState" = 'pending'
        AND (${deletionAuthorized})
        AND NOT EXISTS (
          SELECT 1 FROM graphile_worker.jobs j WHERE j.key = 'memory.remove-retired-history:' || origin.id
        )
      ORDER BY origin.id LIMIT 100 FOR UPDATE OF origin SKIP LOCKED
    )
    SELECT count(graphile_worker.add_job(
      'memory.remove-retired-history', json_build_object('originId', id),
      job_key => 'memory.remove-retired-history:' || id, job_key_mode => 'unsafe_dedupe', max_attempts => 12
    )) FROM due
  `,
  );
}
