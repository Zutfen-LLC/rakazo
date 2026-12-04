import { ExternalExecutionObservation } from "@rakazo/contracts";
import { assertLeaseHeld, readJsonColumn } from "@rakazo/db";
import { admissionGrant, withLockedExecution } from "./access.js";
import type { ExternalExecutionDeps, FixtureExecutor } from "./contracts.js";
import { digest } from "./contracts.js";
import { ExternalExecutionError } from "./errors.js";

/** No network, credentials, shell, filesystem or model. The journal atomically records fixture admission. */
export function createDeterministicExecutor(
  deps: Pick<ExternalExecutionDeps, "prisma" | "seam">,
): FixtureExecutor {
  const inspect: FixtureExecutor["inspect"] = async (attemptId, signal) => {
    signal.throwIfAborted();
    const receipt = await deps.prisma.externalExecutionFixtureReceipt.findUnique({
      where: { submissionId: attemptId },
    });
    return receipt
      ? readJsonColumn(
          ExternalExecutionObservation,
          receipt.observation,
          { table: "external_execution_fixture_receipts", column: "observation", id: attemptId },
          "reject",
        )
      : null;
  };
  return {
    async submit(input) {
      input.lease.signal.throwIfAborted();
      if (input.request.target !== "deterministic-fixture")
        throw new ExternalExecutionError("FORBIDDEN", "Fixture target required.");
      await withLockedExecution(
        deps,
        input.executionId,
        async (tx, { execution, routing, owner }) => {
          // The fixture checks the fence at admission too, so a delayed stale caller cannot send.
          await assertLeaseHeld(tx, input.lease);
          await tx.$queryRaw`SELECT "spaceId" FROM external_execution_policies WHERE "spaceId" = ${execution.spaceId} FOR SHARE`;
          await tx.$queryRaw`SELECT id FROM external_execution_grants WHERE "spaceId" = ${execution.spaceId} AND "botId" = ${execution.initiatingBotId} FOR SHARE`;
          await tx.$queryRaw`SELECT id FROM space_members WHERE "spaceId" = ${execution.spaceId} AND "userId" = ${execution.userId} FOR SHARE`;
          await tx.$queryRaw`SELECT id FROM bots WHERE id = ${execution.initiatingBotId} FOR SHARE`;
          const authority = await admissionGrant(tx, {
            spaceId: execution.spaceId,
            userId: execution.userId,
            botId: execution.initiatingBotId,
          });
          if (
            !owner ||
            routing.accountableBotId !== execution.initiatingBotId ||
            authority.grant.generation !== execution.grantGeneration ||
            execution.requestDigest !== input.requestDigest ||
            execution.spaceId !== input.spaceId ||
            execution.deadline <= new Date()
          )
            throw new ExternalExecutionError(
              "FORBIDDEN",
              "External admission authority expired or changed.",
            );
          const attempt = await tx.externalExecutionAttempt.findUniqueOrThrow({
            where: { id: input.attemptId },
          });
          if (
            attempt.executionId !== input.executionId ||
            attempt.spaceId !== input.spaceId ||
            attempt.generation !== BigInt(input.lease.fence) ||
            !attempt.sendStartedAt
          )
            throw new ExternalExecutionError("CONFLICT", "Stale external admission fence.");
          const existing = await tx.externalExecutionFixtureReceipt.findUnique({
            where: { submissionId: input.attemptId },
          });
          if (existing) {
            if (existing.requestDigest !== input.requestDigest)
              throw new ExternalExecutionError("CONFLICT", "Fixture admission digest conflict.");
            return;
          }
          if (digest(input.request) !== input.requestDigest)
            throw new ExternalExecutionError("CONFLICT", "Fixture request digest conflict.");
          await tx.externalExecutionFixtureReceipt.create({
            data: {
              submissionId: input.attemptId,
              executionId: input.executionId,
              spaceId: input.spaceId,
              requestDigest: input.requestDigest,
              observation: {
                outcome: "success",
                effectCertainty: "confirmed",
                summary: "Deterministic evaluation completed.",
                sourceVersion: "fixture-result:1",
              },
            },
          });
        },
      );
      await deps.seam?.("fixture_accepted", input.executionId);
      return { nativeId: input.attemptId };
    },
    inspect,
    // This fixture finishes at admission. A later stop observes that result; it cannot erase it.
    stop: inspect,
  };
}
