import { ACTIVE_RUN_STATUSES } from "@rakazo/core";
import type { ExternalExecutionObligation, HeldLease } from "@rakazo/db";
import { assertLeaseHeld } from "@rakazo/db";
import { eligibleOwner, fallbackOwner, withLockedExecution } from "./access.js";
import type { ExternalExecutionDeps, Tx } from "./contracts.js";
import { finishIntent } from "./intents.js";
import { readEvidence } from "./outcomes.js";
import { externalReviewPrompt } from "./review.prompt.js";

export async function blockObligation(
  tx: Tx,
  obligation: ExternalExecutionObligation,
  generation: number,
  reason: string,
  subjectKey = "primary",
) {
  await tx.externalExecutionAction.updateMany({
    where: {
      obligationId: obligation.id,
      kind: "blocked",
      state: "blocked",
      routingGeneration: { lt: generation },
    },
    data: { state: "advanced" },
  });
  const owner = await fallbackOwner(tx, obligation.spaceId);
  await tx.externalExecutionAction.upsert({
    where: { correlation: `blocked:${obligation.id}:${subjectKey}:${generation}` },
    create: {
      spaceId: obligation.spaceId,
      executionId: obligation.executionId,
      obligationId: obligation.id,
      correlation: `blocked:${obligation.id}:${subjectKey}:${generation}`,
      routingGeneration: generation,
      kind: "blocked",
      state: "blocked",
      reason,
      ...owner,
    },
    update: { ...owner, reason },
  });
  await tx.externalExecutionObligation.update({
    where: { id: obligation.id },
    data: { state: "blocked", routingGeneration: generation },
  });
}

export async function advanceExternalReview(
  deps: ExternalExecutionDeps,
  intentId: string,
  executionId: string,
  lease: HeldLease,
) {
  const before = await deps.prisma.externalExecutionIntent.findUniqueOrThrow({
    where: { id: intentId },
  });
  const actionId =
    before.kind === "action" ? before.correlation.slice("action:".length) : undefined;
  const action = actionId
    ? await deps.prisma.externalExecutionAction.findUniqueOrThrow({ where: { id: actionId } })
    : null;
  const extra = action?.ownerBotId ? [action.ownerBotId] : [];
  const result = await withLockedExecution(
    deps,
    executionId,
    async (tx, { execution, routing, owner }) => {
      await assertLeaseHeld(tx, lease);
      const intent = await tx.externalExecutionIntent.findUniqueOrThrow({
        where: { id: intentId },
      });
      if (intent.state === "completed") return null;
      const subject = actionId
        ? await tx.externalExecutionAction.findUniqueOrThrow({ where: { id: actionId } })
        : null;
      const obligation = await tx.externalExecutionObligation.findUniqueOrThrow({
        where: { id: subject?.obligationId ?? intent.correlation.slice("review:".length) },
      });
      if (
        obligation.version !== execution.outcomeVersion ||
        obligation.state === "superseded" ||
        (subject
          ? subject.state === "advanced"
          : ["decided", "delegated"].includes(obligation.state))
      ) {
        await finishIntent(deps, tx, intentId);
        return null;
      }
      const policy = await tx.externalExecutionPolicy.findUnique({
        where: { spaceId: execution.spaceId },
      });
      const subjectKey = subject?.id ?? "primary";
      const reader =
        subject && subject.routingGeneration === routing.generation
          ? await eligibleOwner(tx, execution.spaceId, subject.ownerBotId)
          : owner;
      if (!reader) {
        await blockObligation(
          tx,
          obligation,
          routing.generation,
          "The accountable owner is unavailable. Reassign or resume this review.",
          subjectKey,
        );
        return null;
      }
      if (subject && subject.routingGeneration !== routing.generation)
        await tx.externalExecutionAction.update({
          where: { id: subject.id },
          data: {
            ownerBotId: reader.botId,
            ownerUserId: reader.userId,
            routingGeneration: routing.generation,
          },
        });
      const reviews = await tx.externalExecutionReviewRun.findMany({
        where: { obligationId: obligation.id, subjectKey, routingGeneration: routing.generation },
        orderBy: { ordinal: "desc" },
      });
      const previous = reviews[0];
      if (previous) {
        const run = await tx.run.findUnique({ where: { id: previous.runId } });
        if (run && (ACTIVE_RUN_STATUSES as readonly string[]).includes(run.status)) {
          if (Date.now() - previous.createdAt.getTime() > (policy?.reviewTimeoutMs ?? 900_000))
            await blockObligation(
              tx,
              obligation,
              routing.generation,
              "This review needs attention before it can continue.",
              subjectKey,
            );
          return run.status === "queued" ? run.id : null;
        }
      }
      if (reviews.length >= (policy?.maxReviewRuns ?? 3)) {
        await blockObligation(
          tx,
          obligation,
          routing.generation,
          "Review runs ended without a decision. Reassign or resume the review.",
          subjectKey,
        );
        return null;
      }
      const outcome = await tx.externalExecutionOutcome.findUniqueOrThrow({
        where: { id: obligation.outcomeId },
      });
      const ordinal = (previous?.ordinal ?? 0) + 1;
      const task = await tx.task.create({
        data: {
          spaceId: execution.spaceId,
          botId: reader.botId,
          userId: reader.userId,
          threadId: reader.threadId,
          status: "queued",
          prompt: externalReviewPrompt({
            executionId,
            obligationId: obligation.id,
            actionId,
            outcomeVersion: obligation.version,
            routingGeneration: routing.generation,
            evidence: readEvidence(outcome),
          }),
        },
      });
      const run = await tx.run.create({
        data: {
          spaceId: execution.spaceId,
          botId: reader.botId,
          userId: reader.userId,
          threadId: reader.threadId,
          taskId: task.id,
          status: "queued",
          trigger: "external_review",
          clientNonce: `external-review:${obligation.id}:${subjectKey}:${routing.generation}:${ordinal}`,
        },
      });
      await tx.externalExecutionReviewRun.create({
        data: {
          spaceId: execution.spaceId,
          executionId,
          obligationId: obligation.id,
          subjectKey,
          routingGeneration: routing.generation,
          ordinal,
          runId: run.id,
        },
      });
      await tx.externalExecutionObligation.update({
        where: { id: obligation.id },
        data: { state: "open", routingGeneration: routing.generation },
      });
      await tx.externalExecutionAction.updateMany({
        where: { obligationId: obligation.id, kind: "blocked", state: "blocked" },
        data: { state: "advanced" },
      });
      await deps.seam?.("continuation_writing", executionId);
      return run.id;
    },
    extra,
  );
  if (result) await deps.seam?.("continuation_committed", executionId);
  return result;
}
