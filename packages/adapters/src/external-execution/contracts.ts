import { createHash } from "node:crypto";
import type { JobPublisher } from "@rakazo/adapter-kit";
import type { ExternalExecutionObservation } from "@rakazo/contracts";
import { ExternalExecutionRequest } from "@rakazo/contracts";
import { sanitizeJsonValue, stripDirectionalControls } from "@rakazo/core";
import { stableJsonValue } from "@rakazo/core/node/approval-effect-key";
import type { HeldLease, Prisma, PrismaClient, RunLease, ThreadEvents } from "@rakazo/db";
import { ExternalExecutionError } from "./errors.js";
import type { NativeBinding } from "./native/stored-request.js";

export type FixtureRequest = ExternalExecutionRequest;
export type FixtureObservation = ExternalExecutionObservation;
export type HarnessOutcome = FixtureObservation["outcome"];
export type EffectCertainty = FixtureObservation["effectCertainty"];
export const EA01_MAX_REQUEST_BYTES = 16_384;
export const EXTERNAL_LEASE_MS = 30_000;
export type ExternalActor = {
  spaceId: string;
  userId: string;
  botId: string;
  runId: string;
  lease: RunLease;
};
export type ExternalSeam =
  | "intent_committed"
  | "send_marked"
  | "fixture_accepted"
  | "native_accepted"
  | "native_receipt_committed"
  | "terminal_writing"
  | "terminal_committed"
  | "continuation_writing"
  | "continuation_committed"
  | "pre_wake"
  | "decision_writing"
  | "status_located"
  | "admission_locked";
export type ExternalAttemptScope = { executionId: string; spaceId: string; requestDigest: string };
export type PendingObservation = {
  pending: true;
  state: "queued" | "running" | "stopping" | "waiting_for_approval";
};
export type ExecutorObservation = FixtureObservation | PendingObservation | null;
export interface ExternalExecutionExecutor {
  readonly targetIds?: readonly string[];
  prepare?(input: {
    tx: Tx;
    attemptId: string;
    executionId: string;
    actor: ExternalActor;
    grantGeneration: number;
    deadline: Date;
    request: FixtureRequest;
  }): Promise<NativeBinding>;
  recover?: ExternalExecutionExecutor["submit"];

  submit(input: {
    attemptId: string;
    executionId: string;
    spaceId: string;
    request: FixtureRequest;
    requestDigest: string;
    lease: HeldLease;
  }): Promise<{ nativeId: string }>;
  inspect(
    attemptId: string,
    signal: AbortSignal,
    scope?: ExternalAttemptScope,
  ): Promise<ExecutorObservation>;
  stop(
    attemptId: string,
    signal: AbortSignal,
    scope?: ExternalAttemptScope,
  ): Promise<ExecutorObservation>;
}
/** Compatibility name retained for EA01 deterministic fixtures and existing tests. */
export type FixtureExecutor = ExternalExecutionExecutor;
export interface ExternalExecutionDeps {
  prisma: PrismaClient;
  jobs: JobPublisher;
  events?: Pick<ThreadEvents, "publishSpaceChange">;
  executor: ExternalExecutionExecutor;
  /** Internal crash/rollback seam. Never configured from a tool or stored request. */
  seam?: (point: ExternalSeam, executionId: string) => Promise<void>;
  leaseMs?: number;
}
export type Tx = Prisma.TransactionClient;
export function digest(value: unknown): string {
  return createHash("sha256")
    .update(stableJsonValue(JSON.parse(JSON.stringify(value))))
    .digest("hex");
}
export function validateFixtureRequest(value: unknown): FixtureRequest {
  const parsed = ExternalExecutionRequest.safeParse(value);
  if (!parsed.success) throw new ExternalExecutionError("BAD_REQUEST", "Invalid fixture request");
  const request = sanitizeJsonValue(parsed.data);
  if (request.repository)
    request.repository.name = stripDirectionalControls(request.repository.name);
  for (const entry of request.contextManifest) entry.label = stripDirectionalControls(entry.label);
  if (Buffer.byteLength(JSON.stringify(request), "utf8") > EA01_MAX_REQUEST_BYTES)
    throw new ExternalExecutionError("BAD_REQUEST", "Fixture request exceeds size limit");
  return request;
}
