import { z } from "zod";

export const ExternalEffectCertainty = z.enum(["none_verified", "confirmed", "partial", "unknown"]);
export const ExternalHarnessOutcome = z.enum(["success", "failure", "cancel", "unknown"]);
const FixtureExecutionRequest = z.strictObject({
  target: z.literal("deterministic-fixture"),
  objective: z.string().trim().min(1).max(6000),
  acceptanceChecks: z.array(z.string().trim().min(1).max(1000)).min(1).max(8),
  repository: z
    .strictObject({
      name: z.string().min(1).max(128),
      revision: z.string().regex(/^[a-f0-9]{40}$/),
    })
    .optional(),
  contextManifest: z
    .array(z.strictObject({ label: z.string().min(1).max(128), text: z.string().max(2000) }))
    .max(4)
    .default([]),
  capabilityAllowlist: z.array(z.literal("fixture.evaluate")).max(1).default(["fixture.evaluate"]),
  modelPolicy: z.literal("deterministic").default("deterministic"),
  limits: z
    .strictObject({
      maxDurationMs: z.number().int().min(1000).max(60_000).default(60_000),
      maxOutputBytes: z.number().int().min(256).max(4096).default(4096),
      cpuMillis: z.number().int().min(1).max(1000).default(1000),
      storageBytes: z.literal(0).default(0),
    })
    .prefault({}),
});
export const NativeExecutionRequest = FixtureExecutionRequest.omit({
  target: true,
  capabilityAllowlist: true,
  modelPolicy: true,
  limits: true,
}).extend({
  target: z.literal("native-runs"),
  targetId: z.string().regex(/^[a-z0-9][a-z0-9.-]{0,63}$/),
  requiredCapabilities: z
    .array(z.enum(["submit", "status", "events", "stop", "hard-deadline", "tool-rollback"]))
    .max(6)
    .default(["submit", "status", "stop"]),
  modelPolicy: z.literal("approved-target").default("approved-target"),
  limits: z
    .strictObject({
      maxDurationMs: z.number().int().min(1000).max(60_000).default(60_000),
      maxOutputBytes: z.number().int().min(256).max(4096).default(4096),
    })
    .prefault({}),
});
export const ExternalExecutionRequest = z.discriminatedUnion("target", [
  FixtureExecutionRequest,
  NativeExecutionRequest,
]);
export const ExternalExecutionRepeat = z.strictObject({
  executionId: z.uuid(),
  outcomeVersion: z.number().int().positive(),
  effectCertainty: ExternalEffectCertainty.exclude(["unknown", "partial"]),
  reason: z.string().trim().min(1).max(1000),
});
export const DelegateExternalExecution = z.strictObject({
  request: ExternalExecutionRequest,
  ticketId: z.string().min(1).max(128).optional(),
  repeat: ExternalExecutionRepeat.optional(),
});
export const ExternalExecutionObservation = z.strictObject({
  outcome: ExternalHarnessOutcome,
  effectCertainty: ExternalEffectCertainty,
  summary: z.string().min(1).max(2000),
  sourceVersion: z.string().min(1).max(128),
  progress: z
    .strictObject({
      cursor: z.number().int().min(-1),
      truncated: z.boolean(),
      events: z
        .array(
          z.strictObject({ sequence: z.number().int().nonnegative(), name: z.string().max(64) }),
        )
        .max(32),
    })
    .optional(),
  runtime: z
    .strictObject({
      provider: z.string().min(1).max(128),
      model: z.string().min(1).max(256),
      routeSource: z.string().max(128).optional(),
      requestedProvider: z.string().max(128).optional(),
      requestedModel: z.string().max(256).optional(),
    })
    .optional(),
});
export const ExternalExecutionDecisionInput = z.strictObject({
  executionId: z.uuid(),
  obligationId: z.uuid(),
  actionId: z.uuid().optional(),
  outcomeVersion: z.number().int().positive(),
  routingGeneration: z.number().int().positive(),
  kind: z.enum(["accept", "retry", "redirect", "request_review", "block"]),
  targetBotId: z.string().min(1).max(128).optional(),
  reason: z.string().trim().min(1).max(1000),
});
export type ExternalExecutionRequest = z.infer<typeof ExternalExecutionRequest>;
export type ExternalExecutionObservation = z.infer<typeof ExternalExecutionObservation>;
export type ExternalExecutionDecisionInput = z.infer<typeof ExternalExecutionDecisionInput>;
export type DelegateExternalExecution = z.infer<typeof DelegateExternalExecution>;

export const ExternalExecutionConfiguration = z.strictObject({
  enabled: z.boolean(),
  supervisorBotId: z.string().min(1).max(128).nullable().default(null),
  maxReviewRuns: z.number().int().min(1).max(5).default(3),
  reviewTimeoutMs: z.number().int().min(1000).max(86_400_000).default(900_000),
});
export const TicketExternalExecutionStatus = z.object({
  executionId: z.uuid(),
  state: z.string(),
  outcomeVersion: z.number().int(),
  reviewState: z.string(),
});
const ExternalExecutionWorkCursor = z.strictObject({
  createdAt: z.iso.datetime(),
  obligationId: z.uuid(),
});
export const ExternalExecutionOutstandingInput = z.strictObject({
  limit: z.number().int().min(1).max(20).default(10),
  cursor: ExternalExecutionWorkCursor.optional(),
});
export const ExternalExecutionOutstanding = z.object({
  items: z.array(
    z.object({
      executionId: z.uuid(),
      obligationId: z.uuid(),
      outcomeVersion: z.number().int().positive(),
      routingGeneration: z.number().int().positive(),
      reviewState: z.string(),
      actionId: z.uuid().optional(),
      nextAction: z.string(),
    }),
  ),
  hasMore: z.boolean(),
  nextCursor: ExternalExecutionWorkCursor.nullable(),
});
export const ExternalExecutionStatus = z.object({
  executionId: z.uuid(),
  state: z.string(),
  outcomeVersion: z.number().int(),
  effectCertainty: ExternalEffectCertainty,
  sendStarted: z.boolean(),
  routingGeneration: z.number().int(),
  accountableBotId: z.string().nullable(),
  reviewState: z.string(),
  restricted: z.boolean(),
  nextAction: z.string(),
  lastObservedAt: z.string(),
  request: ExternalExecutionRequest.optional(),
  outcomes: z
    .array(z.object({ version: z.number().int(), evidence: ExternalExecutionObservation }))
    .optional(),
  obligations: z
    .array(
      z.object({
        id: z.uuid(),
        version: z.number().int(),
        state: z.string(),
        routingGeneration: z.number().int(),
      }),
    )
    .optional(),
  actions: z
    .array(
      z.object({
        id: z.uuid(),
        kind: z.string(),
        state: z.string(),
        ownerBotId: z.string().nullable(),
        ownerUserId: z.string().nullable(),
        reason: z.string().optional(),
      }),
    )
    .optional(),
});
