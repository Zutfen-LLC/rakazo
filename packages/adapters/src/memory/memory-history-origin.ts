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
  lockRows,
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
        const spaceId = context.spaceId;
        const where = { id, spaceId };
        const candidate = await tx.memoryHistoryWrite.findUnique({ where });
        if (candidate?.cleanupState === "removed") return "removed";
        if (candidate?.cleanupState !== "pending") return "blocked";
        // Lock the credential (and its owner, if applicable) before provenance, as writers do.
        const accountOwned = candidate.secretKind === ACCOUNT_MEMORY_PROVIDER_KIND;
        const secretWhere = {
          id: candidate.secretId,
          kind: candidate.secretKind,
          ...(accountOwned
            ? { userId: candidate.accountSecretOwnerId, spaceId: null, organizationId: null }
            : { spaceId }),
        };
        const accountAccess = <T>(fn: () => Promise<T>) =>
          accountOwned
            ? runAsSystemInTransaction(tx, "open an exact account memory cleanup origin", fn)
            : fn();
        let credentialLocked = false;
        let canLockCredential = !accountOwned;
        if (accountOwned && candidate.accountSecretOwnerId) {
          const ownerWhere = { spaceId, userId: candidate.accountSecretOwnerId };
          const member = await tx.spaceMember.findFirst({
            where: ownerWhere,
            select: { id: true },
          });
          if (
            member &&
            (await lockRows(tx, { space_members: member.id }, { spaceId, mode: "share" })).length
          ) {
            const owner = await tx.spaceMember.findUnique({
              where: { ...ownerWhere, id: member.id },
              select: { role: true },
            });
            canLockCredential = !!owner && isOwnerRole(owner.role);
          }
        }
        if (canLockCredential) {
          credentialLocked = await accountAccess(async () => {
            if (!(await tx.secret.findUnique({ where: secretWhere, select: { id: true } })))
              return false;
            return (
              (
                await lockRows(
                  tx,
                  { secrets: candidate.secretId },
                  {
                    ...(accountOwned ? {} : { spaceId }),
                    mode: "share",
                  },
                )
              ).length > 0
            );
          });
        }
        if (!(await lockRows(tx, { memory_history_writes: id }, { spaceId })).length)
          return "blocked";
        // Re-read after acquiring the locks. Receipt and write state may have changed while waiting.
        const item = await tx.memoryHistoryWrite.findUniqueOrThrow({ where });
        if (item.cleanupState === "removed") return "removed";
        if (item.cleanupState !== "pending") return "blocked";
        if (
          item.secretId !== candidate.secretId ||
          item.secretKind !== candidate.secretKind ||
          item.accountSecretOwnerId !== candidate.accountSecretOwnerId
        )
          return "retry";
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
        const secret = credentialLocked
          ? await accountAccess(async () => {
              const scope = accountOwned
                ? Prisma.sql`"userId" = ${candidate.accountSecretOwnerId} AND "spaceId" IS NULL AND "organizationId" IS NULL`
                : Prisma.sql`"spaceId" = ${spaceId}`;
              const [row] = await tx.$queryRaw<
                Array<{ id: string; ciphertext: string; remainingMs: number }>
              >`
            SELECT id, ciphertext,
              GREATEST(0, LEAST(30000, COALESCE(FLOOR(EXTRACT(EPOCH FROM ("memoryCleanupUntil" - clock_timestamp())) * 1000), 30000)))::integer AS "remainingMs"
            FROM secrets WHERE id = ${item.secretId} AND kind = ${item.secretKind} AND ${scope}
          `;
              return row;
            })
          : undefined;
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
export async function recoverRetiredHistoryJobs(prisma: OriginDb): Promise<void> {
  await runAsSystem("recover missing external memory cleanup jobs", async () => {
    const job = Prisma.sql`FROM graphile_worker.jobs j WHERE j.key = 'memory.remove-retired-history:' || origin.id`;
    for (const exhausted of [true, false]) {
      const eligible = Prisma.sql`
        origin."cleanupState" = 'pending' AND (${deletionAuthorized}) AND ${
          exhausted
            ? Prisma.sql`EXISTS (SELECT 1 ${job} AND j.attempts >= j.max_attempts AND j.locked_at IS NULL)`
            : Prisma.sql`NOT EXISTS (SELECT 1 ${job})`
        }`;
      let remaining = 100;
      let after: string | undefined;
      while (remaining > 0) {
        const page = await prisma.$transaction(async (tx) => {
          const seek =
            after === undefined ? Prisma.empty : Prisma.sql`AND origin.id COLLATE "C" > ${after}`;
          const candidates = await tx.$queryRaw<{ id: string }[]>`
            SELECT origin.id FROM memory_history_writes origin WHERE ${eligible} ${seek}
            ORDER BY origin.id COLLATE "C" LIMIT ${remaining}
          `;
          const ids = candidates.map(({ id }) => id);
          const locked = await lockRows(tx, { memory_history_writes: ids }, { wait: "skipLocked" });
          if (locked.length) {
            // Selection is a hint; recheck eligibility while holding the keyed claim.
            const claimed = Prisma.sql`origin.id = ANY(${locked}::text[]) AND ${eligible}`;
            if (exhausted) {
              await tx.$executeRaw`
                UPDATE memory_history_writes origin SET "cleanupState" = 'retry_exhausted' WHERE ${claimed}
              `;
            } else {
              // unsafe_dedupe leaves a job inserted concurrently by another producer untouched.
              await tx.$queryRaw`
                SELECT count(graphile_worker.add_job(
                  'memory.remove-retired-history', json_build_object('originId', origin.id),
                  job_key => 'memory.remove-retired-history:' || origin.id,
                  job_key_mode => 'unsafe_dedupe', max_attempts => 12
                )) FROM memory_history_writes origin WHERE ${claimed}
              `;
            }
          }
          return { last: ids.at(-1), scanned: ids.length, locked: locked.length };
        });
        if (page.scanned < remaining) break;
        // Continue past a locked prefix without holding any previous page's locks.
        after = page.last;
        remaining -= page.locked;
      }
    }
  });
}
