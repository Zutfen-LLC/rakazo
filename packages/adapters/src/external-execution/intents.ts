import type { BackgroundJob } from "@rakazo/adapter-kit";
import type { ExternalExecutionDeps, Tx } from "./contracts.js";
import { EXTERNAL_LEASE_MS } from "./contracts.js";

export const externalIntentKey = (id: string) => `external.work:${id}`;
export function externalIntentJob(id: string, delayMs = 0): BackgroundJob {
  return {
    name: "external.work",
    payload: { intentId: id },
    replaceKey: externalIntentKey(id),
    availableAt: new Date(Date.now() + delayMs),
    maxAttempts: 8,
  };
}
export async function createIntent(
  deps: ExternalExecutionDeps,
  tx: Tx,
  input: { spaceId: string; executionId: string; kind: string; correlation: string },
  backupDelayMs = (deps.leaseMs ?? EXTERNAL_LEASE_MS) + 5000,
) {
  const intent = await tx.externalExecutionIntent.upsert({
    where: { correlation: input.correlation },
    create: input,
    update: { state: "pending" },
  });
  await deps.jobs.enqueueIn(tx, externalIntentJob(intent.id, backupDelayMs));
  return intent;
}
export async function finishIntent(deps: ExternalExecutionDeps, tx: Tx, id: string) {
  await tx.externalExecutionIntent.update({ where: { id }, data: { state: "completed" } });
  await deps.jobs.cancelIn(tx, externalIntentKey(id));
}
