import { ExternalExecutionObservation } from "@rakazo/contracts";
import type { ExternalExecution, ExternalExecutionAttempt } from "@rakazo/db";
import { readJsonColumn } from "@rakazo/db";
import type { ExternalExecutionDeps, FixtureObservation, Tx } from "./contracts.js";
import { digest } from "./contracts.js";
import { ExternalExecutionError } from "./errors.js";
import { createIntent } from "./intents.js";

export function readEvidence(row: { id: string; evidence: unknown }) {
  return readJsonColumn(
    ExternalExecutionObservation,
    row.evidence,
    { table: "external_execution_outcomes", column: "evidence", id: row.id },
    "reject",
  );
}

/** Caller holds execution/routing and its live dispatch fence. Evidence and review debt share a commit. */
export async function recordOutcome(
  deps: ExternalExecutionDeps,
  tx: Tx,
  execution: ExternalExecution,
  attempt: ExternalExecutionAttempt,
  observation: FixtureObservation,
) {
  const evidence = ExternalExecutionObservation.parse(observation);
  const { progress: _progress, ...stableEvidence } = evidence;
  const evidenceDigest = digest(stableEvidence);
  const existing = await tx.externalExecutionOutcome.findUnique({
    where: {
      submissionId_sourceVersion: {
        submissionId: attempt.id,
        sourceVersion: evidence.sourceVersion,
      },
    },
  });
  if (existing) {
    if (existing.digest !== evidenceDigest)
      throw new ExternalExecutionError(
        "CONFLICT",
        "Conflicting evidence for the same observation.",
        "external_evidence_conflict",
      );
    return null;
  }
  const previous = execution.outcomeVersion
    ? await tx.externalExecutionOutcome.findUniqueOrThrow({
        where: {
          executionId_version: { executionId: execution.id, version: execution.outcomeVersion },
        },
      })
    : null;
  if (previous && previous.outcome !== "unknown" && previous.effectCertainty !== "unknown")
    throw new ExternalExecutionError("CONFLICT", "A verified outcome cannot be replaced.");
  const version = execution.outcomeVersion + 1;
  const outcome = await tx.externalExecutionOutcome.create({
    data: {
      spaceId: execution.spaceId,
      executionId: execution.id,
      submissionId: attempt.id,
      version,
      sourceVersion: evidence.sourceVersion,
      digest: evidenceDigest,
      outcome: evidence.outcome,
      effectCertainty: evidence.effectCertainty,
      evidence,
    },
  });
  const route = await tx.externalExecutionRouting.findUniqueOrThrow({
    where: { executionId: execution.id },
  });
  const obligation = await tx.externalExecutionObligation.create({
    data: {
      spaceId: execution.spaceId,
      executionId: execution.id,
      outcomeId: outcome.id,
      version,
      routingGeneration: route.generation,
    },
  });
  // An amendment leaves old evidence/decisions intact and establishes the new obligation first.
  await tx.externalExecutionObligation.updateMany({
    where: {
      executionId: execution.id,
      version: { lt: version },
      state: { in: ["open", "blocked", "delegated"] },
    },
    data: { state: "superseded", activeSubjectKey: null },
  });
  if (previous) {
    const priorReview = await tx.externalExecutionObligation.findUniqueOrThrow({
      where: { outcomeId: previous.id },
    });
    await tx.externalExecutionAction.updateMany({
      where: { obligationId: priorReview.id, state: { in: ["pending", "blocked"] } },
      data: { state: "advanced" },
    });
  }
  await tx.externalExecutionAttempt.update({
    where: { id: attempt.id },
    data: { state: evidence.outcome, effectCertainty: evidence.effectCertainty },
  });
  const state =
    evidence.outcome === "unknown" || evidence.effectCertainty === "unknown"
      ? "outcome_unknown"
      : ({ success: "succeeded", failure: "failed", cancel: "cancelled" } as const)[
          evidence.outcome
        ];
  await tx.externalExecution.update({
    where: { id: execution.id },
    data: { state, outcomeVersion: version },
  });
  const intent = await createIntent(deps, tx, {
    spaceId: execution.spaceId,
    executionId: execution.id,
    kind: "review",
    correlation: `review:${obligation.id}`,
  });
  await deps.seam?.("terminal_writing", execution.id);
  return intent.id;
}
