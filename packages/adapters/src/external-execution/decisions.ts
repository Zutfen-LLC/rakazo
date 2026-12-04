import { randomUUID } from "node:crypto";
import { ExternalExecutionDecisionInput, ExternalExecutionRequest } from "@rakazo/contracts";
import { readJsonColumn } from "@rakazo/db";
import { assertActor, eligibleOwner, fallbackOwner, withLockedExecution } from "./access.js";
import { insertExecution } from "./admission.js";
import type { ExternalActor, ExternalExecutionDeps } from "./contracts.js";
import { digest } from "./contracts.js";
import { ExternalExecutionError } from "./errors.js";
import { createIntent } from "./intents.js";
import { retireReviewSubject } from "./review-subject.js";

export async function decideExternalExecution(
  deps: ExternalExecutionDeps,
  actor: ExternalActor,
  toolCallId: string,
  value: unknown,
) {
  const parsed = ExternalExecutionDecisionInput.safeParse(value);
  if (!parsed.success || !toolCallId || toolCallId.length > 256)
    throw new ExternalExecutionError("BAD_REQUEST", "Invalid execution decision.");
  const input = parsed.data;
  const callDigest = digest(input);
  const committed = await withLockedExecution(
    deps,
    input.executionId,
    async (tx, { execution, routing, owner }) => {
      if (execution.spaceId !== actor.spaceId)
        throw new ExternalExecutionError("NOT_FOUND", "Execution unavailable.");
      await assertActor(tx, actor);
      const subject = input.actionId
        ? await tx.externalExecutionAction.findFirst({
            where: {
              id: input.actionId,
              executionId: execution.id,
              obligationId: input.obligationId,
            },
          })
        : null;
      if (input.actionId && !subject)
        throw new ExternalExecutionError("NOT_FOUND", "Successor action unavailable.");
      const decisionOwner = subject
        ? await eligibleOwner(tx, execution.spaceId, subject.ownerBotId)
        : owner;
      if (
        !decisionOwner ||
        decisionOwner.botId !== actor.botId ||
        routing.generation !== input.routingGeneration ||
        (subject && subject.routingGeneration !== routing.generation)
      )
        throw new ExternalExecutionError(
          "CONFLICT",
          "Only the current accountable owner can decide this version.",
          "external_stale_owner",
        );
      const previousCall = await tx.externalExecutionDecision.findUnique({
        where: { runId_toolCallId: { runId: actor.runId, toolCallId } },
      });
      if (previousCall) {
        if (previousCall.digest !== callDigest)
          throw new ExternalExecutionError(
            "CONFLICT",
            "Decision replay conflicts with its recorded payload.",
          );
        const successor = await tx.externalExecutionAction.findUnique({
          where: { decisionId: previousCall.id },
        });
        return {
          decisionId: previousCall.id,
          kind: previousCall.kind,
          actionId: successor?.id,
          intentIds: [] as string[],
        };
      }
      const obligation = await tx.externalExecutionObligation.findFirst({
        where: { id: input.obligationId, executionId: execution.id, spaceId: actor.spaceId },
      });
      if (
        !obligation ||
        obligation.version !== input.outcomeVersion ||
        execution.outcomeVersion !== input.outcomeVersion
      )
        throw new ExternalExecutionError(
          "CONFLICT",
          "Read the current execution outcome before deciding.",
        );
      const subjectKey = subject?.id ?? "primary";
      if (
        obligation.activeSubjectKey !== subjectKey ||
        ["blocked", "decided", "superseded"].includes(obligation.state) ||
        (subject && subject.state !== "pending")
      )
        throw new ExternalExecutionError(
          "CONFLICT",
          "This review subject is no longer active.",
          "external_stale_owner",
        );
      const mapping = await tx.externalExecutionReviewRun.findFirst({
        where: {
          runId: actor.runId,
          obligationId: obligation.id,
          subjectKey,
          routingGeneration: routing.generation,
        },
      });
      if (!mapping)
        throw new ExternalExecutionError("FORBIDDEN", "This run is not assigned to this review.");
      const existing = await tx.externalExecutionDecision.findUnique({
        where: { obligationId_subjectKey: { obligationId: obligation.id, subjectKey } },
      });
      if (existing)
        throw new ExternalExecutionError("CONFLICT", "This review already has a decision.");
      const outcome = await tx.externalExecutionOutcome.findUniqueOrThrow({
        where: { id: obligation.outcomeId },
      });
      if (
        ["accept", "retry"].includes(input.kind) &&
        (outcome.outcome === "unknown" ||
          outcome.effectCertainty === "unknown" ||
          outcome.effectCertainty === "partial")
      )
        throw new ExternalExecutionError(
          "CONFLICT",
          "Unresolved effects cannot be accepted or retried.",
          "external_effects_unresolved",
        );
      await retireReviewSubject(deps, tx, obligation);
      const decision = await tx.externalExecutionDecision.create({
        data: {
          spaceId: execution.spaceId,
          executionId: execution.id,
          obligationId: obligation.id,
          subjectKey,
          outcomeVersion: input.outcomeVersion,
          routingGeneration: input.routingGeneration,
          runId: actor.runId,
          botId: actor.botId,
          toolCallId,
          digest: callDigest,
          kind: input.kind,
          reason: input.reason,
        },
      });
      const intentIds: string[] = [];
      let actionId: string | undefined;
      if (input.kind !== "accept") {
        let target = input.targetBotId
          ? await eligibleOwner(tx, actor.spaceId, input.targetBotId)
          : null;
        if (input.kind === "request_review" && !input.targetBotId) {
          const policy = await tx.externalExecutionPolicy.findUnique({
            where: { spaceId: actor.spaceId },
          });
          target = await eligibleOwner(tx, actor.spaceId, policy?.supervisorBotId ?? null);
        }
        if (input.kind === "request_review" && target?.botId === actor.botId)
          throw new ExternalExecutionError(
            "BAD_REQUEST",
            "Independent review needs another authorized bot.",
          );
        if (input.kind === "redirect" && target) {
          if (execution.ticketId)
            await tx.ticket.update({
              where: { id: execution.ticketId },
              data: { assigneeBotId: target.botId },
            });
          else
            await tx.externalExecutionRouting.update({
              where: { executionId: execution.id },
              data: { accountableBotId: target.botId, generation: { increment: 1 } },
            });
        }
        const freshRoute = await tx.externalExecutionRouting.findUniqueOrThrow({
          where: { executionId: execution.id },
        });
        const fallback = await fallbackOwner(tx, execution.spaceId);
        const action = await tx.externalExecutionAction.create({
          data: {
            spaceId: execution.spaceId,
            executionId: execution.id,
            obligationId: obligation.id,
            decisionId: decision.id,
            correlation: `decision:${decision.id}`,
            routingGeneration: freshRoute.generation,
            kind: input.kind,
            reason: input.reason,
            ...(target ? { ownerBotId: target.botId, ownerUserId: target.userId } : fallback),
            state:
              input.kind === "block" || (!["retry"].includes(input.kind) && !target)
                ? "blocked"
                : "pending",
          },
        });
        actionId = action.id;
        if (input.kind === "retry") {
          // Recheck the narrowed grant. A revoked grant leaves an explicit owned disposition.
          const policy = await tx.externalExecutionPolicy.findUnique({
            where: { spaceId: actor.spaceId },
          });
          const grant = await tx.externalExecutionGrant.findUnique({
            where: { spaceId_botId: { spaceId: actor.spaceId, botId: actor.botId } },
          });
          if (!policy?.enabled || !grant?.enabled || !owner || owner.botId !== actor.botId) {
            await tx.externalExecutionAction.update({
              where: { id: action.id },
              data: {
                state: "blocked",
                reason: "Execution admission is disabled. Reauthorize before retrying.",
              },
            });
          } else {
            const created = await insertExecution(deps, tx, {
              actor,
              request: readJsonColumn(
                ExternalExecutionRequest,
                execution.request,
                { table: "external_executions", column: "request", id: execution.id },
                "reject",
              ),
              ticketId: execution.ticketId ?? undefined,
              predecessorId: execution.id,
              invocationId: randomUUID(),
            });
            await tx.externalExecutionInvocation.create({
              data: {
                id: created.execution.operationKey,
                spaceId: actor.spaceId,
                runId: actor.runId,
                toolCallId: `retry:${toolCallId}`,
                requestDigest: callDigest,
                executionId: created.execution.id,
              },
            });
            await tx.externalExecutionAction.update({
              where: { id: action.id },
              data: {
                ownerBotId: actor.botId,
                ownerUserId: actor.userId,
                state: "advanced",
                successorExecutionId: created.execution.id,
              },
            });
            intentIds.push(created.intent.id);
          }
        } else if (action.state === "pending") {
          const intent = await createIntent(deps, tx, {
            spaceId: execution.spaceId,
            executionId: execution.id,
            kind: "action",
            correlation: `action:${action.id}`,
          });
          intentIds.push(intent.id);
        }
        const saved = await tx.externalExecutionAction.findUniqueOrThrow({
          where: { id: action.id },
        });
        await tx.externalExecutionObligation.update({
          where: { id: obligation.id },
          data: {
            state: saved.state === "blocked" ? "blocked" : "delegated",
            activeSubjectKey: saved.state === "advanced" ? null : saved.id,
            routingGeneration: freshRoute.generation,
          },
        });
      } else
        await tx.externalExecutionObligation.update({
          where: { id: obligation.id },
          data: { state: "decided", activeSubjectKey: null },
        });
      if (subject)
        await tx.externalExecutionAction.update({
          where: { id: subject.id },
          data: { state: "advanced" },
        });
      await deps.seam?.("decision_writing", execution.id);
      return { decisionId: decision.id, kind: input.kind, actionId, intentIds };
    },
    [actor.botId, ...(input.targetBotId ? [input.targetBotId] : [])],
  );
  return committed;
}
