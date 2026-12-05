import { ExternalExecutionRequest } from "@rakazo/contracts";
import { readJsonColumn } from "@rakazo/db";
import { z } from "zod";

export const NativeBinding = z.strictObject({
  protocol: z.string().min(1).max(128),
  attemptId: z.uuid(),
  executionId: z.uuid(),
  spaceId: z.string().min(1),
  targetId: z.string().min(1),
  targetVersion: z.string().min(1),
  workspaceId: z.string().min(1),
  isolationId: z.string().min(1),
  grantGeneration: z.number().int().positive(),
  authScopeId: z.string().min(1),
  expiresAt: z.iso.datetime(),
  nativeRequestBody: z.string().max(32768),
  bodyDigest: z.string().regex(/^[a-f0-9]{64}$/),
  idempotencyKey: z.string().regex(/^[!-~]{1,255}$/),
  replayWindowMs: z.number().int().min(0).max(86_399_999),
});
export type NativeBinding = z.infer<typeof NativeBinding>;

const StoredRequest = z.unknown().transform((value, context) => {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    context.addIssue({ code: "custom", message: "Invalid stored execution request" });
    return z.NEVER;
  }
  const { adapterBinding, ...publicRequest } = value as Record<string, unknown>;
  const request = ExternalExecutionRequest.safeParse(publicRequest);
  const binding =
    adapterBinding === undefined ? undefined : NativeBinding.safeParse(adapterBinding);
  if (
    !request.success ||
    (binding && !binding.success) ||
    (request.success && (request.data.target === "native-runs") !== Boolean(binding))
  ) {
    context.addIssue({ code: "custom", message: "Invalid stored execution binding" });
    return z.NEVER;
  }
  return { request: request.data, binding: binding?.data };
});

export function readStoredRequest(row: { id: string; request: unknown }) {
  return readJsonColumn(
    StoredRequest,
    row.request,
    { table: "external_executions", column: "request", id: row.id },
    "reject",
  );
}
