import type { ExternalExecutionObligation } from "@rakazo/db";
import type { ExternalExecutionDeps, Tx } from "./contracts.js";
import { finishIntent } from "./intents.js";

export function reviewCorrelation(obligationId: string, subjectKey: string) {
  return subjectKey === "primary" ? `review:${obligationId}` : `action:${subjectKey}`;
}

/** The old subject remains auditable, but its queued runs and decisions lose authority at commit. */
export async function retireReviewSubject(
  deps: ExternalExecutionDeps,
  tx: Tx,
  obligation: ExternalExecutionObligation,
) {
  if (!obligation.activeSubjectKey) return;
  const intent = await tx.externalExecutionIntent.findUnique({
    where: { correlation: reviewCorrelation(obligation.id, obligation.activeSubjectKey) },
  });
  if (intent && intent.state !== "completed") await finishIntent(deps, tx, intent.id);
  if (obligation.activeSubjectKey !== "primary")
    await tx.externalExecutionAction.updateMany({
      where: {
        id: obligation.activeSubjectKey,
        obligationId: obligation.id,
        state: { in: ["pending", "blocked"] },
      },
      data: { state: "advanced" },
    });
}
