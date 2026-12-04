import type { ExternalExecution } from "@rakazo/db";
import type { Tx } from "./contracts.js";
import { ExternalExecutionError } from "./errors.js";

/** A verified ancestor cannot authorize another occurrence while any branch is unresolved. */
export async function assertRepeatHistory(tx: Tx, predecessor: ExternalExecution) {
  const [history] = await tx.$queryRaw<Array<{ rooted: boolean; unresolved: boolean }>>`
    WITH RECURSIVE ancestors AS (
      SELECT id, "predecessorId" FROM external_executions
      WHERE id = ${predecessor.id} AND "spaceId" = ${predecessor.spaceId}
      UNION
      SELECT e.id, e."predecessorId" FROM external_executions e
      JOIN ancestors a ON e.id = a."predecessorId"
      WHERE e."spaceId" = ${predecessor.spaceId}
    ), family AS (
      SELECT id FROM ancestors WHERE "predecessorId" IS NULL
      UNION
      SELECT e.id FROM external_executions e JOIN family f ON e."predecessorId" = f.id
      WHERE e."spaceId" = ${predecessor.spaceId}
    )
    SELECT EXISTS (SELECT 1 FROM ancestors WHERE "predecessorId" IS NULL) AS rooted,
      EXISTS (
        SELECT 1 FROM family f JOIN external_executions e ON e.id = f.id
        LEFT JOIN external_execution_outcomes o ON o."executionId" = e.id AND o.version = e."outcomeVersion"
        LEFT JOIN external_execution_attempts a ON a."executionId" = e.id
        WHERE (o.id IS NULL AND (a.id IS NULL OR a."effectCertainty" NOT IN ('confirmed', 'none_verified')))
          OR (o.id IS NOT NULL AND (o.outcome = 'unknown' OR o."effectCertainty" NOT IN ('confirmed', 'none_verified')))
      ) AS unresolved`;
  if (!history?.rooted || history.unresolved)
    throw new ExternalExecutionError(
      "CONFLICT",
      "Matching execution history has unresolved effects; inspect it before repeating.",
    );
}
