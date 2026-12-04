import type { RunContext } from "../runs/assembly/run-context.js";
import { ExternalExecutionError } from "./errors.js";

/** Dedicated durable ledger. Must run before the generic effect gate can return cached output. */
export async function dispatchExternalExecutionTool(
  ctx: RunContext,
  name: string,
  args: Record<string, unknown>,
  toolCallId: string,
) {
  const service = ctx.deps.externalExecutions;
  if (!service) return { error: "External execution is unavailable." };
  const actor = {
    spaceId: ctx.run.spaceId,
    userId: ctx.run.userId,
    botId: ctx.run.botId,
    runId: ctx.runId,
    lease: { owner: ctx.workerId, fence: ctx.fence },
  };
  try {
    if (name === "delegate_external_execution") return await service.admit(actor, toolCallId, args);
    if (name === "external_execution_decide") return await service.decide(actor, toolCallId, args);
    if (name === "external_execution_outstanding") return await service.outstanding(actor, args);
    if (typeof args.executionId !== "string" || !/^[a-f0-9-]{36}$/i.test(args.executionId))
      throw new ExternalExecutionError("BAD_REQUEST", "An execution receipt is required.");
    if (name === "external_execution_reassign") {
      if (typeof args.botId !== "string")
        throw new ExternalExecutionError("BAD_REQUEST", "A current Space bot is required.");
      return await service.reassign(actor, args.executionId, args.botId, actor);
    }
    if (name === "external_execution_stop") return await service.stop(actor, args.executionId);
    return await service.status(actor, args.executionId);
  } catch (error) {
    if (!(error instanceof ExternalExecutionError)) throw error;
    return { error: error.message, code: error.code };
  }
}
