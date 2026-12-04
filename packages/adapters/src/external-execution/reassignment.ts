import { assertActor, assertMember, eligibleOwner, withLockedExecution } from "./access.js";
import type { ExternalActor, ExternalExecutionDeps } from "./contracts.js";
import { ExternalExecutionError } from "./errors.js";
import { createIntent } from "./intents.js";
import { retireReviewSubject, reviewCorrelation } from "./review-subject.js";

export async function reassignExternalExecution(
  deps: ExternalExecutionDeps,
  scope: { spaceId: string; userId: string; botId?: string },
  executionId: string,
  botId: string,
  actor?: ExternalActor,
) {
  return withLockedExecution(
    deps,
    executionId,
    async (tx, { execution }) => {
      if (actor) await assertActor(tx, actor);
      const member = await assertMember(tx, { spaceId: scope.spaceId, userId: scope.userId });
      const policy = await tx.externalExecutionPolicy.findUnique({
        where: { spaceId: scope.spaceId },
      });
      const supervisor = await eligibleOwner(tx, scope.spaceId, policy?.supervisorBotId ?? null);
      if (
        actor
          ? supervisor?.botId !== actor.botId ||
            actor.spaceId !== scope.spaceId ||
            actor.userId !== scope.userId ||
            actor.botId !== scope.botId
          : scope.botId !== undefined ||
            (member.role !== "owner" && supervisor?.userId !== scope.userId)
      )
        throw new ExternalExecutionError(
          "FORBIDDEN",
          "Only an authorized supervisor or Space owner can reassign this execution.",
        );
      const target = await eligibleOwner(tx, scope.spaceId, botId);
      if (scope.spaceId !== execution.spaceId || !target)
        throw new ExternalExecutionError("FORBIDDEN", "Execution owner unavailable.");
      if (execution.ticketId)
        await tx.ticket.update({
          where: { id: execution.ticketId },
          data: { assigneeBotId: botId },
        });
      else
        await tx.externalExecutionRouting.update({
          where: { executionId },
          data: { accountableBotId: botId, generation: { increment: 1 } },
        });
      let route = await tx.externalExecutionRouting.findUniqueOrThrow({
        where: { executionId },
      });
      if (route.accountableBotId !== botId)
        route = await tx.externalExecutionRouting.update({
          where: { executionId },
          data: { accountableBotId: botId, generation: { increment: 1 } },
        });
      const obligation = await tx.externalExecutionObligation.findUnique({
        where: { executionId_version: { executionId, version: execution.outcomeVersion } },
      });
      if (!obligation?.activeSubjectKey) return [];
      await retireReviewSubject(deps, tx, obligation);
      if (obligation.activeSubjectKey !== "primary") {
        await tx.externalExecutionAction.update({
          where: { id: obligation.activeSubjectKey },
          data: {
            state: "pending",
            kind: "request_review",
            ownerBotId: botId,
            ownerUserId: target.userId,
            routingGeneration: route.generation,
            restricted: false,
          },
        });
      }
      await tx.externalExecutionObligation.update({
        where: { id: obligation.id },
        data: { state: "open", routingGeneration: route.generation },
      });
      const intent = await createIntent(deps, tx, {
        spaceId: scope.spaceId,
        executionId,
        kind: obligation.activeSubjectKey === "primary" ? "review" : "action",
        correlation: reviewCorrelation(obligation.id, obligation.activeSubjectKey),
      });
      return [intent.id];
    },
    [botId],
  );
}
