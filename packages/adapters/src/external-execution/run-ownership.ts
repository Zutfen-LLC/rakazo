import { eligibleOwner } from "./access.js";
import type { Tx } from "./contracts.js";

/** Called inside the ordinary run claim, before its lease write. */
export async function externalReviewCanClaim(tx: Tx, runId: string) {
  const mapping = await tx.externalExecutionReviewRun.findUnique({ where: { runId } });
  if (!mapping) return false;
  const run = await tx.run.findUniqueOrThrow({ where: { id: runId } });
  await tx.$queryRaw`SELECT id FROM threads WHERE id = ${run.threadId} FOR UPDATE`;
  const located = await tx.externalExecution.findUniqueOrThrow({
    where: { id: mapping.executionId },
  });
  if (located.ticketId)
    await tx.$queryRaw`SELECT id FROM tickets WHERE id = ${located.ticketId} FOR UPDATE`;
  await tx.$queryRaw`SELECT id FROM external_executions WHERE id = ${located.id} FOR SHARE`;
  await tx.$queryRaw`SELECT "executionId" FROM external_execution_routing WHERE "executionId" = ${located.id} FOR UPDATE`;
  const execution = await tx.externalExecution.findUniqueOrThrow({ where: { id: located.id } });
  const route = await tx.externalExecutionRouting.findUniqueOrThrow({
    where: { executionId: execution.id },
  });
  const obligation = await tx.externalExecutionObligation.findUniqueOrThrow({
    where: { id: mapping.obligationId },
  });
  const action =
    mapping.subjectKey === "primary"
      ? null
      : await tx.externalExecutionAction.findUnique({ where: { id: mapping.subjectKey } });
  const owner = await eligibleOwner(
    tx,
    execution.spaceId,
    action?.ownerBotId ?? route.accountableBotId,
  );
  const decision = await tx.externalExecutionDecision.findUnique({
    where: {
      obligationId_subjectKey: {
        obligationId: mapping.obligationId,
        subjectKey: mapping.subjectKey,
      },
    },
  });
  const ticket = execution.ticketId
    ? await tx.ticket.findFirst({ where: { id: execution.ticketId, spaceId: execution.spaceId } })
    : null;
  const allowed =
    (!execution.ticketId || ticket?.assigneeBotId === route.accountableBotId) &&
    owner?.botId === run.botId &&
    owner?.userId === run.userId &&
    owner.threadId === run.threadId &&
    mapping.routingGeneration === route.generation &&
    obligation.version === execution.outcomeVersion &&
    obligation.activeSubjectKey === mapping.subjectKey &&
    !["blocked", "decided", "superseded"].includes(obligation.state) &&
    !decision &&
    (mapping.subjectKey === "primary" ||
      (action?.state === "pending" && action.routingGeneration === route.generation));
  if (!allowed) {
    await tx.run.updateMany({
      where: { id: runId, status: { in: ["queued", "leased"] } },
      data: { status: "cancelled", completedAt: new Date() },
    });
    await tx.task.update({ where: { id: run.taskId }, data: { status: "cancelled" } });
  }
  return allowed;
}
