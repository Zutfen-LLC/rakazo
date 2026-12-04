import { oc } from "@orpc/contract";
import { z } from "zod";
import {
  ExternalExecutionConfiguration,
  ExternalExecutionOutstanding,
  ExternalExecutionOutstandingInput,
  ExternalExecutionStatus,
  TicketExternalExecutionStatus,
} from "./external-execution.js";

export const externalExecutionsRpc = {
  externalExecutions: {
    outstanding: oc.input(ExternalExecutionOutstandingInput).output(ExternalExecutionOutstanding),
    status: oc.input(z.object({ executionId: z.uuid() })).output(ExternalExecutionStatus),
    forTicket: oc
      .input(z.object({ ticketId: z.string().min(1).max(128) }))
      .output(z.array(TicketExternalExecutionStatus)),
    configure: oc
      .input(ExternalExecutionConfiguration)
      .output(z.object({ configured: z.boolean() })),
    grant: oc
      .input(
        z.object({
          botId: z.string().min(1),
          enabled: z.boolean(),
          maxDurationMs: z.number().int().min(1000).max(60_000).default(60_000),
        }),
      )
      .output(z.object({ configured: z.boolean() })),
    reassign: oc
      .input(z.object({ executionId: z.uuid(), botId: z.string().min(1) }))
      .output(z.object({ executionId: z.uuid(), reassigned: z.boolean() })),
  },
};
