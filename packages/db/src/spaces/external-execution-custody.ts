import { ClientError } from "@rakazo/core";
import type { PoolClient, Prisma } from "../database/client.js";
import { runAsSystemInTransaction } from "../database/row-security.js";

export class ExternalExecutionCustodyError extends ClientError {
  constructor() {
    super(
      "CONFLICT",
      "External execution receipts retain this Space's custody.",
      "external_execution_custody",
    );
    this.name = "ExternalExecutionCustodyError";
  }
}

/** The Space row also serializes admission. Check every selected Space before committing claims. */
export async function assertNoExternalExecutionCustody(
  tx: Prisma.TransactionClient,
  spaceId: string,
) {
  await tx.$queryRaw`SELECT id FROM spaces WHERE id = ${spaceId} FOR UPDATE`;
  const retained = await runAsSystemInTransaction(
    tx,
    "check retained execution custody before authorized Space deletion",
    () => tx.externalExecution.findFirst({ where: { spaceId }, select: { id: true } }),
  );
  if (retained) throw new ExternalExecutionCustodyError();
}

/** Read-only transfer preflight; execution handles and review authority stay on this installation. */
export async function hasExternalExecutionCustody(client: PoolClient, spaceIds: string[]) {
  const { rows } = await client.query<{ found: boolean }>(
    `SELECT EXISTS (SELECT 1 FROM external_executions WHERE "spaceId" = ANY($1)) AS found`,
    [spaceIds],
  );
  return Boolean(rows[0]?.found);
}
