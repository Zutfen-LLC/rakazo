import { createHash } from "node:crypto";
import type { AdapterContext, SemanticMemoryProvider } from "@rakazo/adapter-kit";
import { deadlineSignal } from "@rakazo/core";
import type { PrismaClient } from "@rakazo/db";
import { isOwnerRole, runAsSystem, runAsSystemInTransaction } from "@rakazo/db";
import { ACCOUNT_MEMORY_PROVIDER_KIND } from "./account-memory-provider.js";

export function secretVersion(ciphertext: string): string {
  return createHash("sha256").update(ciphertext).digest("hex");
}

export type HistoryCleanupTarget =
  | { kind: "origin"; originId: string }
  | { kind: "bot" | "group-member"; botId: string; threadId: string }
  | { kind: "group"; memberBotIds: string[]; threadId: string };

export type HistoryCleanupResult = "removed" | "blocked" | "unknown" | "retry" | "no_origin";

type OriginDb = Pick<PrismaClient, "$transaction">;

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
          ...(target.kind === "group" ? {} : { botId: target.botId }),
        };
  const items = await prisma.$transaction((tx) =>
    tx.memoryHistoryWrite.findMany({
      where: { ...filter, cleanupState: { not: "live" } },
      orderBy: { id: "asc" },
    }),
  );
  if (!items.length) return target.kind === "origin" ? "unknown" : "no_origin";
  let blocked = false;
  let retry = false;
  for (const item of items) {
    const status = await prisma.$transaction(
      async (tx) => {
        const [locked] = await tx.$queryRaw<Array<{ cleanupState: string }>>`
        SELECT "cleanupState" FROM memory_history_writes
        WHERE id = ${item.id} AND "spaceId" = ${context.spaceId} FOR UPDATE
      `;
        if (locked?.cleanupState === "removed") return "removed";
        if (locked?.cleanupState !== "pending") return "blocked";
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
            capabilities.storesHistorySummaries
          )
        ) {
          return "blocked";
        }
        const cleanupContext = { ...context, userId: item.userId, botId: item.botId, signal };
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
        const purged = await provider.purgeHistory(
          { botId: item.botId, threadId: item.threadId, generations: [item.generation] },
          cleanupContext,
        );
        if (!purged.ok) return "retry";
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

/** Rebuild a missing backup only. A present job keeps its original attempts, delay and lock. */
export async function recoverRetiredHistoryJobs(
  prisma: Pick<PrismaClient, "$queryRaw">,
): Promise<void> {
  await runAsSystem(
    "recover missing external memory cleanup jobs",
    () => prisma.$queryRaw`
    WITH due AS MATERIALIZED (
      SELECT origin.id FROM memory_history_writes origin
      WHERE origin."cleanupState" = 'pending'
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
