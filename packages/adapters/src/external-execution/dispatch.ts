import { RetryJobLaterError } from "@rakazo/adapter-kit";
import type { HeldLease } from "@rakazo/db";
import { assertLeaseHeld } from "@rakazo/db";
import { admissionGrant, withLockedExecution } from "./access.js";
import type {
  ExecutorObservation,
  ExternalExecutionDeps,
  FixtureObservation,
} from "./contracts.js";
import { ExternalExecutionError, ObserverDisconnected, SubmissionReplyLost } from "./errors.js";
import { finishIntent } from "./intents.js";
import { readStoredRequest } from "./native/stored-request.js";
import { recordOutcome } from "./outcomes.js";

export async function dispatchExternalIntent(
  deps: ExternalExecutionDeps,
  intentId: string,
  executionId: string,
  lease: HeldLease,
  stop = false,
  recoverAdmission = false,
) {
  const claim = await withLockedExecution(
    deps,
    executionId,
    async (tx, { execution, routing, owner }) => {
      await assertLeaseHeld(tx, lease);
      const intent = await tx.externalExecutionIntent.findUniqueOrThrow({
        where: { id: intentId },
      });
      if (intent.state === "completed") return null;
      const attempt = await tx.externalExecutionAttempt.findUniqueOrThrow({
        where: { executionId },
      });
      if (
        attempt.effectCertainty !== "unknown" &&
        attempt.state !== "ready" &&
        attempt.state !== "dispatching" &&
        attempt.state !== "unknown"
      ) {
        await finishIntent(deps, tx, intentId);
        return null;
      }
      const request = readStoredRequest(execution).request;
      const stopRequested =
        stop ||
        Boolean(
          await tx.externalExecutionIntent.findFirst({ where: { executionId, kind: "stop" } }),
        );
      if (!attempt.sendStartedAt) {
        const cancelBeforeSend =
          stop ||
          Boolean(
            await tx.externalExecutionIntent.findFirst({ where: { executionId, kind: "stop" } }),
          );
        let blocked: string | undefined;
        if (cancelBeforeSend) blocked = "Stopped before submission.";
        else if (execution.deadline <= new Date())
          blocked = "The execution deadline passed before submission.";
        else if (!owner || routing.accountableBotId !== execution.initiatingBotId)
          blocked = "The original execution authority is unavailable.";
        else {
          try {
            const current = await admissionGrant(tx, {
              spaceId: execution.spaceId,
              userId: execution.userId,
              botId: execution.initiatingBotId,
            });
            if (current.grant.generation !== execution.grantGeneration)
              blocked = "The execution grant changed before submission.";
          } catch (error) {
            if (!(error instanceof ExternalExecutionError) || error.kind !== "FORBIDDEN")
              throw error;
            blocked = error.message;
          }
        }
        if (blocked) {
          const next = await recordOutcome(deps, tx, execution, attempt, {
            outcome: cancelBeforeSend ? "cancel" : "failure",
            effectCertainty: "none_verified",
            summary: blocked,
            sourceVersion: "not-submitted:1",
          });
          await finishIntent(deps, tx, intentId);
          return { next, blocked: true as const };
        }
        await tx.externalExecution.update({
          where: { id: executionId },
          data: { state: "dispatching" },
        });
      }
      const updated = await tx.externalExecutionAttempt.update({
        where: { id: attempt.id },
        data: {
          generation: BigInt(lease.fence),
          ...(attempt.sendStartedAt ? {} : { sendStartedAt: new Date() }),
          state: attempt.sendStartedAt ? attempt.state : "dispatching",
          effectCertainty: "unknown",
        },
      });
      return {
        attempt: updated,
        execution,
        request,
        send: !attempt.sendStartedAt && !stop,
        blocked: false as const,
        stopRequested,
      };
    },
  );
  if (!claim) return [];
  if (claim.blocked) return claim.next ? [claim.next] : [];
  await deps.seam?.("send_marked", executionId);
  let nativeId: string | undefined;
  if (claim.send || (recoverAdmission && !claim.stopRequested && !claim.attempt.nativeId)) {
    // Revalidate after an injected pause; no send occurs for a worker that lost its lease.
    await deps.prisma.$transaction((tx) => assertLeaseHeld(tx, lease));
    lease.signal.throwIfAborted();
    try {
      nativeId = (
        await (claim.send
          ? deps.executor.submit
          : (deps.executor.recover ??
              (() => {
                throw new ExternalExecutionError(
                  "FORBIDDEN",
                  "Qualified admission recovery is unavailable.",
                );
              })))({
          attemptId: claim.attempt.id,
          executionId,
          spaceId: claim.execution.spaceId,
          request: claim.request,
          requestDigest: claim.execution.requestDigest,
          lease,
        })
      ).nativeId;
    } catch (error) {
      if (
        !(error instanceof SubmissionReplyLost) &&
        !(
          claim.request.target === "native-runs" &&
          error instanceof ExternalExecutionError &&
          error.kind === "FORBIDDEN" &&
          !recoverAdmission
        )
      )
        throw error;
      // A lost reply is an admission ambiguity. Only inspection follows this committed marker.
    }
  }
  const admitted = Boolean(nativeId ?? claim.attempt.nativeId);
  if (nativeId) {
    await withLockedExecution(deps, executionId, async (tx) => {
      await assertLeaseHeld(tx, lease);
      const attempt = await tx.externalExecutionAttempt.findUniqueOrThrow({
        where: { executionId },
      });
      if (attempt.generation !== BigInt(lease.fence))
        throw new ExternalExecutionError("CONFLICT", "Stale dispatch generation.");
      await tx.externalExecutionAttempt.update({
        where: { id: attempt.id },
        data: { nativeId, state: "running" },
      });
      await tx.externalExecution.update({ where: { id: executionId }, data: { state: "running" } });
    });
  }
  lease.signal.throwIfAborted();
  const scope = {
    executionId,
    spaceId: claim.execution.spaceId,
    requestDigest: claim.execution.requestDigest,
  };
  let observation: ExecutorObservation;
  try {
    // EA01 fixture expiry remains inspection-only; only native targets request deadline stop.
    observation = await (claim.stopRequested ||
    (claim.request.target === "native-runs" && claim.execution.deadline.getTime() <= Date.now())
      ? deps.executor.stop(claim.attempt.id, lease.signal, scope)
      : deps.executor.inspect(claim.attempt.id, lease.signal, scope));
  } catch (error) {
    if (
      !(error instanceof ObserverDisconnected) &&
      !(error instanceof ExternalExecutionError && error.kind === "FORBIDDEN")
    )
      throw error;
    if (admitted) {
      if (claim.execution.deadline.getTime() > Date.now())
        await withLockedExecution(deps, executionId, async (tx) => {
          await assertLeaseHeld(tx, lease);
          await tx.externalExecution.update({
            where: { id: executionId },
            data: { state: "contact_lost" },
          });
        });
      const remaining = claim.execution.deadline.getTime() - Date.now();
      if (remaining > 0) throw new RetryJobLaterError(Math.min(30_000, remaining));
      observation = {
        outcome: "unknown",
        effectCertainty: "unknown",
        summary:
          "The admitted execution is unreachable past its deadline. Inspect its effects before continuing.",
        sourceVersion: "observer-disconnected:1",
      };
    } else {
      observation = null;
    }
  }
  if (observation && "pending" in observation) {
    const remaining = claim.execution.deadline.getTime() - Date.now();
    if (remaining > 0) {
      const state = observation.state === "stopping" ? "stopping" : "running";
      await withLockedExecution(deps, executionId, async (tx) => {
        await assertLeaseHeld(tx, lease);
        await tx.externalExecution.update({
          where: { id: executionId },
          data: { state },
        });
        await tx.externalExecutionAttempt.update({
          where: { id: claim.attempt.id },
          data: { state },
        });
      });
      throw new RetryJobLaterError(Math.min(1000, remaining));
    }
    observation = {
      outcome: "unknown",
      effectCertainty: "unknown",
      summary: "The execution deadline passed. Remote termination and effects remain unverified.",
      sourceVersion: "native-deadline-unresolved:1",
    };
  }
  const unresolved =
    !observation || observation.outcome === "unknown" || observation.effectCertainty === "unknown";
  observation ??= {
    outcome: "unknown",
    effectCertainty: "unknown",
    summary: "Admission or effects are unresolved. Inspect before taking further action.",
    sourceVersion: "admission-unresolved:1",
  };
  const evidence: FixtureObservation = observation;
  const next = await withLockedExecution(deps, executionId, async (tx, { execution }) => {
    await assertLeaseHeld(tx, lease);
    const attempt = await tx.externalExecutionAttempt.findUniqueOrThrow({ where: { executionId } });
    if (attempt.generation !== BigInt(lease.fence))
      throw new ExternalExecutionError("CONFLICT", "Stale dispatch generation.");
    if (nativeId)
      await tx.externalExecutionAttempt.update({ where: { id: attempt.id }, data: { nativeId } });
    const review = await recordOutcome(deps, tx, execution, attempt, evidence);
    if (!unresolved) await finishIntent(deps, tx, intentId);
    return review;
  });
  await deps.seam?.("terminal_committed", executionId);
  return { next: next ? [next] : [], unresolved };
}
