import type { ClientErrorKind } from "@rakazo/core";
import { ClientError } from "@rakazo/core";

export class ExternalExecutionError extends ClientError {
  constructor(kind: ClientErrorKind, message: string, code = "external_execution_refused") {
    super(kind, message, code);
  }
}
export class SubmissionReplyLost extends Error {}
export class ObserverDisconnected extends Error {}
