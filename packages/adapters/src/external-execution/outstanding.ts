import { ExternalExecutionOutstanding, ExternalExecutionOutstandingInput } from "@rakazo/contracts";
import { Prisma } from "@rakazo/db";
import { assertMember } from "./access.js";
import type { ExternalExecutionDeps } from "./contracts.js";
import { ExternalExecutionError } from "./errors.js";
import { readExternalExecution } from "./status.js";

/** Oldest debt first, authorized before pagination, with a fresh authorization on each receipt. */
export async function outstandingExternalExecutions(
  deps: ExternalExecutionDeps,
  scope: { spaceId: string; userId: string; botId?: string },
  value: unknown,
) {
  const parsed = ExternalExecutionOutstandingInput.safeParse(value);
  if (!parsed.success)
    throw new ExternalExecutionError("BAD_REQUEST", "Invalid outstanding-work page.");
  const { limit, cursor } = parsed.data;
  const rows = await deps.prisma.$transaction(async (tx) => {
    const member = await assertMember(tx, scope);
    const botAccess = Prisma.sql`EXISTS (
      SELECT 1 FROM bots reader
      WHERE reader."spaceId" = ${scope.spaceId} AND reader."userId" = ${scope.userId} AND reader."archivedAt" IS NULL
      ${scope.botId ? Prisma.sql`AND reader.id = ${scope.botId}` : Prisma.empty}
      AND reader.id IN (
        CASE WHEN e."ticketId" IS NULL THEN r."accountableBotId" ELSE t."assigneeBotId" END,
        p."supervisorBotId",
        CASE WHEN a.state IN ('pending', 'blocked') AND NOT a.restricted AND a."routingGeneration" = r.generation THEN a."ownerBotId" END
      )
    )`;
    return tx.$queryRaw<Array<{ id: string; executionId: string; createdAt: Date }>>(Prisma.sql`
      SELECT b.id, b."executionId", b."createdAt" FROM external_execution_obligations b
      JOIN external_executions e ON e.id = b."executionId" AND e."outcomeVersion" = b.version
      JOIN external_execution_routing r ON r."executionId" = e.id
      LEFT JOIN tickets t ON t.id = e."ticketId" AND t."spaceId" = e."spaceId"
      LEFT JOIN external_execution_policies p ON p."spaceId" = e."spaceId"
      LEFT JOIN external_execution_actions a ON a.id = b."activeSubjectKey" AND a."obligationId" = b.id
      WHERE b."spaceId" = ${scope.spaceId} AND b."activeSubjectKey" IS NOT NULL AND b.state IN ('open', 'blocked', 'delegated')
      AND (${!scope.botId && member.role === "owner"} OR ${botAccess})
      ${cursor ? Prisma.sql`AND (b."createdAt", b.id) > (${new Date(cursor.createdAt)}::timestamp, ${cursor.obligationId})` : Prisma.empty}
      ORDER BY b."createdAt", b.id LIMIT ${limit + 1}
    `);
  });
  const page = rows.slice(0, limit);
  const items = [];
  for (const row of page) {
    const status = await readExternalExecution(deps, scope, row.executionId);
    if (
      status.restricted ||
      !["open", "blocked", "delegated"].includes(status.reviewState) ||
      status.obligations?.[0]?.id !== row.id ||
      (status.reviewState === "delegated" && !status.actions?.length)
    )
      continue;
    items.push({
      executionId: row.executionId,
      obligationId: row.id,
      outcomeVersion: status.outcomeVersion,
      routingGeneration: status.routingGeneration,
      reviewState: status.reviewState,
      actionId: status.actions?.[0]?.id,
      nextAction: status.nextAction,
    });
  }
  const last = page.at(-1);
  const hasMore = rows.length > limit;
  return ExternalExecutionOutstanding.parse({
    items,
    hasMore,
    nextCursor:
      hasMore && last ? { createdAt: last.createdAt.toISOString(), obligationId: last.id } : null,
  });
}
