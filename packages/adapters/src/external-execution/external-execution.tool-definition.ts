import type { ConnectorTool } from "@rakazo/adapter-kit";
import {
  DelegateExternalExecution,
  ExternalExecutionDecisionInput,
  ExternalExecutionOutstandingInput,
  ExternalExecutionRequest,
  NativeExecutionRequest,
} from "@rakazo/contracts";
import { z } from "zod";

export const EXTERNAL_EXECUTION_TOOL_NAMES = new Set([
  "delegate_external_execution",
  "external_execution_status",
  "external_execution_decide",
  "external_execution_stop",
  "external_execution_reassign",
  "external_execution_outstanding",
]);
const statusInput = z.strictObject({ executionId: z.uuid() });
export const externalExecutionTools: ConnectorTool[] = [
  {
    name: "external_execution_reassign",
    description:
      "The configured supervisor reassigns an execution and resumes its blocked review with a current Space bot. This never transfers the original execution grant.",
    inputSchema: z.toJSONSchema(
      z.strictObject({ executionId: z.uuid(), botId: z.string().min(1).max(128) }),
    ),
  },
  {
    name: "delegate_external_execution",
    description:
      "Delegate bounded work to an authorized external executor and return a durable receipt immediately. Accountability stays here. An indistinguishable unresolved new call returns the existing receipt. Intentional repetition must name the predecessor and its verified effects. Never repeat work with unresolved effects.",
    inputSchema: z.toJSONSchema(externalExecutionInputForTargets([]), { io: "input" }),
  },
  {
    name: "external_execution_status",
    description:
      "Read current scoped execution evidence, effect certainty, accountable owner and outstanding review actions. An observer disconnect is not an execution outcome.",
    inputSchema: z.toJSONSchema(statusInput),
    readOnly: true,
  },
  {
    name: "external_execution_outstanding",
    description:
      "Find your outstanding execution reviews and blocked work, oldest first. Continue with nextCursor when hasMore is true. Use the returned receipt to inspect or resume the review.",
    inputSchema: z.toJSONSchema(ExternalExecutionOutstandingInput, { io: "input" }),
    readOnly: true,
  },
  {
    name: "external_execution_decide",
    description:
      "Record the assigned review's exact outcome version and routing generation. Accept only verified effects. Retry requires resolved effects and a current grant. Redirect and independent review establish durable successor work; block retains an authorized next owner. Include actionId when reviewing a successor action.",
    inputSchema: z.toJSONSchema(ExternalExecutionDecisionInput, { io: "input" }),
  },
  {
    name: "external_execution_stop",
    description:
      "Request a durable stop of the current owner's execution. A request does not prove cancellation or absence of effects. Read its status for evidence.",
    inputSchema: z.toJSONSchema(statusInput),
  },
];

export function externalExecutionInputForTargets(targetIds: readonly string[]) {
  const fixture = ExternalExecutionRequest.options[0];
  const request = targetIds.length
    ? z.discriminatedUnion("target", [
        fixture,
        NativeExecutionRequest.extend({ targetId: z.enum(targetIds) }),
      ])
    : fixture;
  return DelegateExternalExecution.extend({ request });
}

export function externalExecutionToolsForTargets(targetIds: readonly string[]): ConnectorTool[] {
  if (!targetIds.length) return externalExecutionTools;
  return externalExecutionTools.map((tool) =>
    tool.name === "delegate_external_execution"
      ? {
          ...tool,
          inputSchema: z.toJSONSchema(externalExecutionInputForTargets(targetIds), { io: "input" }),
        }
      : tool,
  );
}
