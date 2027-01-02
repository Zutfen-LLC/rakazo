import type { PoolClient } from "@rakazo/db";
import type { Row, TransferScope } from "./transfer-selection.js";
import { TransferError } from "./transfer-selection.js";

const CUSTODY_TABLES = [
  "bot_memory_connections",
  "bot_memory_provisioning",
  "bot_memory_retirements",
  "legacy_memory_history_cleanup",
  "memory_history_writes",
  "space_memory_provisioning",
] as const;

export async function assertNoSourceOnlyMemoryRows(
  client: PoolClient,
  scope: TransferScope,
  lockForDeletion = false,
) {
  // Historical ledgers have no live Space FK, so the Space row lock does not fence inserts.
  // Do not wait for a writer that could itself be waiting for the held Space rows.
  if (lockForDeletion)
    await client.query(`LOCK TABLE ${CUSTODY_TABLES.join(", ")}, secrets IN SHARE MODE NOWAIT`);
  for (const table of CUSTODY_TABLES) {
    const { rows } = await client.query<{ present: boolean }>(
      `SELECT EXISTS (SELECT FROM ${table} WHERE "spaceId" = ANY($1)) AS present`,
      [scope.spaceIds],
    );
    if (rows[0]?.present !== false) refuse(table);
  }
  const { rows } = await client.query<{ present: boolean }>(
    `SELECT EXISTS (
      SELECT FROM secrets WHERE (
        kind = 'bot-memory-provider' OR (
          kind IN ('memory-provider', 'memory-provider-account') AND "memoryCleanupUntil" IS NOT NULL
        )
      ) AND (
        "spaceId" = ANY($1) OR "userId" = ANY($2) OR "organizationId" = ANY($3)
      )
    ) AS present`,
    [scope.spaceIds, scope.userIds, scope.organizationIds],
  );
  if (rows[0]?.present !== false) refuse("memory credentials");
}

export function assertTransferableMemorySecret(table: string, row: Row) {
  if (
    table === "secrets" &&
    (row.kind === "bot-memory-provider" ||
      ((row.kind === "memory-provider" || row.kind === "memory-provider-account") &&
        row.memoryCleanupUntil != null))
  ) {
    refuse("memory credentials");
  }
}

function refuse(table: string): never {
  throw new TransferError(
    `Space transfer is unsupported: source-only ${table} retain memory custody`,
  );
}
