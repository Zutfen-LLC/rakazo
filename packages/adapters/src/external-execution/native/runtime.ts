import type { ExternalExecutionDeps, ExternalExecutionExecutor } from "../contracts.js";
import { ExternalExecutionError } from "../errors.js";
import { createDeterministicExecutor } from "../fixture.js";
import { readStoredRequest } from "./stored-request.js";

/** Composition-root configuration, never model input or inferred from the inference model. */
export type ExternalExecutionTarget = { id: string; executor: ExternalExecutionExecutor };

export function createExternalExecutionExecutor(
  deps: Pick<ExternalExecutionDeps, "prisma" | "seam">,
  targets: readonly ExternalExecutionTarget[] = [],
): ExternalExecutionExecutor {
  const fixture = createDeterministicExecutor(deps);
  const registry = new Map(targets.map((target) => [target.id, target.executor]));
  if (registry.size !== targets.length) throw new Error("Duplicate external execution target");
  const selected = (request: Parameters<ExternalExecutionExecutor["submit"]>[0]["request"]) => {
    if (request.target === "deterministic-fixture") return fixture;
    const executor = registry.get(request.targetId);
    if (!executor)
      throw new ExternalExecutionError("FORBIDDEN", "The requested execution target is disabled.");
    return executor;
  };
  const forAttempt = async (attemptId: string) => {
    const attempt = await deps.prisma.externalExecutionAttempt.findUniqueOrThrow({
      where: { id: attemptId },
    });
    const execution = await deps.prisma.externalExecution.findUniqueOrThrow({
      where: { id: attempt.executionId },
    });
    return selected(readStoredRequest(execution).request);
  };
  return {
    targetIds: [...registry.keys()],
    async prepare(input) {
      const prepare = selected(input.request).prepare;
      if (!prepare)
        throw new ExternalExecutionError(
          "FORBIDDEN",
          "The requested execution target is disabled.",
        );
      return prepare(input);
    },
    submit: async (input) => selected(input.request).submit(input),
    async recover(input) {
      const recover = selected(input.request).recover;
      if (!recover)
        throw new ExternalExecutionError(
          "FORBIDDEN",
          "Qualified admission recovery is unavailable.",
        );
      return recover(input);
    },
    inspect: async (attemptId, signal, scope) =>
      (await forAttempt(attemptId)).inspect(attemptId, signal, scope),
    stop: async (attemptId, signal, scope) =>
      (await forAttempt(attemptId)).stop(attemptId, signal, scope),
  };
}
