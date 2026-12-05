import { createHash } from "node:crypto";
import type { ExternalExecutionObservation } from "@rakazo/contracts";
import type { PrismaClient } from "@rakazo/db";
import { assertLeaseHeld } from "@rakazo/db";
import { admissionGrant, withLockedExecution } from "../../../external-execution/access.js";
import type {
  ExternalAttemptScope,
  ExternalExecutionExecutor,
  ExternalSeam,
} from "../../../external-execution/contracts.js";
import { digest } from "../../../external-execution/contracts.js";
import {
  ExternalExecutionError,
  ObserverDisconnected,
  SubmissionReplyLost,
} from "../../../external-execution/errors.js";
import type { ExternalExecutionTarget } from "../../../external-execution/native/runtime.js";
import type { NativeBinding } from "../../../external-execution/native/stored-request.js";
import { readStoredRequest } from "../../../external-execution/native/stored-request.js";
import { nativeRequestBody } from "./native.prompt.js";
import type { NativeStatus } from "./transport.js";
import { nativeIdValid, nativeTransport, redactedText } from "./transport.js";

export const HERMES_NATIVE_PROTOCOL = "hermes-native-runs/v1" as const;
export const HERMES_NATIVE_SOURCE = "a428f5344f777ccafe389c79d5b09384abef1437";
export const HERMES_NATIVE_CAPABILITIES = ["submit", "status", "events", "stop"] as const;
export type HermesNativeCapability =
  | (typeof HERMES_NATIVE_CAPABILITIES)[number]
  | "durable-by-key-lookup"
  | "hard-deadline"
  | "tool-rollback";
export type NativeOperation = "submit" | "replay" | "reconcile" | "stop";
export type NativeIsolation = {
  /** Read-only inspection of a preprovisioned host boundary. Never provision, reserve, claim or write authority. */
  lookup(input: {
    attemptId: string;
    executionId: string;
    spaceId: string;
    targetId: string;
    deadline: Date;
  }): Promise<{ workspaceId: string; isolationId: string; expiresAt: Date }>;
  /** After durable admission, submit may idempotently claim the persisted attempt. All other operations only check its existing ownership. */
  check(binding: NativeBinding, operation: NativeOperation): Promise<boolean>;
};
export type HermesNativeExecutorOptions = {
  prisma: PrismaClient;
  id: string;
  baseUrl: string;
  profileScopeId: string;
  provider: string;
  model: string;
  targetVersion: string;
  resolveCredential: () => Promise<string>;
  isolation: NativeIsolation;
  /** Set only after qualifying durable same-key replay on this exact target. Always less than native 24h retention. */
  replayWindowMs?: number;
  fetch?: typeof fetch;
  requestTimeoutMs?: number;
  maxResponseBytes?: number;
  seam?: (point: ExternalSeam, executionId: string) => Promise<void>;
};
const hash = (value: string) => createHash("sha256").update(value).digest("hex");
const TERMINAL = new Set(["completed", "failed", "cancelled", "interrupted"]);
const ACTIVE = new Set(["queued", "running", "waiting_for_approval", "stopping"]);
const forbidden = () =>
  new ExternalExecutionError("FORBIDDEN", "Native target or attempt authority is unavailable.");

export function createHermesNativeExecutor(
  options: HermesNativeExecutorOptions,
): ExternalExecutionExecutor {
  const http = nativeTransport(options);
  const replayWindowMs = options.replayWindowMs ?? 0;
  if (
    !options.id ||
    !options.profileScopeId ||
    !options.provider ||
    !options.model ||
    !options.targetVersion ||
    !options.isolation?.lookup ||
    !options.isolation?.check ||
    !Number.isInteger(replayWindowMs) ||
    replayWindowMs < 0 ||
    replayWindowMs >= 86_400_000
  )
    throw forbidden();
  const authScope = async () => {
    let credential: string;
    try {
      credential = await options.resolveCredential();
    } catch {
      throw forbidden();
    }
    if (!credential || /[\r\n]/.test(credential)) throw forbidden();
    return {
      credential,
      authScopeId: digest({
        endpoint: new URL(options.baseUrl).href,
        profile: options.profileScopeId,
        principal: hash(credential),
      }),
    };
  };
  async function isolated(binding: NativeBinding, operation: NativeOperation) {
    try {
      return await options.isolation.check(binding, operation);
    } catch {
      throw forbidden();
    }
  }
  async function resolve(
    attemptId: string,
    operation: NativeOperation,
    expected: ExternalAttemptScope,
    client: Pick<PrismaClient, "externalExecutionAttempt" | "externalExecution"> = options.prisma,
  ) {
    const attempt = await client.externalExecutionAttempt.findUniqueOrThrow({
      where: { id: attemptId },
    });
    const execution = await client.externalExecution.findUniqueOrThrow({
      where: { id: attempt.executionId },
    });
    const { request, binding } = readStoredRequest(execution);
    const scope = await authScope();
    if (
      !binding ||
      execution.id !== expected.executionId ||
      execution.spaceId !== expected.spaceId ||
      execution.requestDigest !== expected.requestDigest ||
      binding.attemptId !== attemptId ||
      attempt.spaceId !== execution.spaceId ||
      binding.executionId !== execution.id ||
      binding.spaceId !== execution.spaceId ||
      binding.grantGeneration !== execution.grantGeneration ||
      binding.protocol !== HERMES_NATIVE_PROTOCOL ||
      binding.targetId !== options.id ||
      binding.targetVersion !== options.targetVersion ||
      binding.authScopeId !== scope.authScopeId ||
      binding.bodyDigest !== hash(binding.nativeRequestBody) ||
      binding.nativeRequestBody !== nativeRequestBody(request, attemptId, options) ||
      binding.idempotencyKey !== attemptId ||
      request.target !== "native-runs" ||
      request.targetId !== options.id ||
      digest(request) !== execution.requestDigest ||
      (attempt.nativeId && !nativeIdValid(attempt.nativeId))
    )
      throw forbidden();
    if (
      (operation === "submit" || operation === "replay") &&
      (new Date(binding.expiresAt) <= new Date() || execution.deadline <= new Date())
    )
      throw forbidden();
    return { attempt, execution, request, binding, ...scope };
  }
  async function snapshot(
    nativeId: string,
    credential: string,
    signal: AbortSignal,
  ): Promise<ExternalExecutionObservation["progress"]> {
    let text: string;
    try {
      const result = await http(
        `/v1/runs/${nativeId}/events`,
        credential,
        { method: "GET", headers: { "Last-Event-ID": "-1" } },
        signal,
        true,
      );
      if (!result.response.ok) return { cursor: -1, truncated: true, events: [] };
      text = result.text;
    } catch (error) {
      if (!(error instanceof ObserverDisconnected)) throw error;
      return { cursor: -1, truncated: true, events: [] };
    }
    let cursor = -1;
    let truncated = !text.endsWith("\n\n");
    const events: NonNullable<ExternalExecutionObservation["progress"]>["events"] = [];
    for (const frame of text.split(/\r?\n\r?\n/).slice(0, -1)) {
      const raw = frame
        .split(/\r?\n/)
        .filter((line) => line.startsWith("data:"))
        .map((line) => line.slice(5).trim())
        .join("\n");
      if (!raw) continue;
      let value: { run_id?: unknown; type?: unknown; event?: unknown; seq?: unknown };
      try {
        value = JSON.parse(raw);
      } catch {
        truncated = true;
        continue;
      }
      if (!value || value.run_id !== nativeId) {
        truncated = true;
        continue;
      }
      const name = value.type ?? value.event;
      if (name === "replay.truncated") {
        truncated = true;
        continue;
      }
      // Retain only protocol event names and sequence, never tool arguments, reasoning or raw diagnostics.
      if (
        typeof name !== "string" ||
        !/^(run\.(queued|started|running|completed|failed|cancelled|interrupted|stopping)|tool\.(started|completed)|reasoning\.available|approval\.requested)$/.test(
          name,
        ) ||
        typeof value.seq !== "number" ||
        !Number.isSafeInteger(value.seq) ||
        value.seq <= cursor
      )
        continue;
      cursor = value.seq;
      if (events.length === 32) {
        events.shift();
        truncated = true;
      }
      events.push({ sequence: cursor, name });
    }
    return { cursor, truncated, events };
  }
  async function observe(
    attemptId: string,
    signal: AbortSignal,
    stop: boolean,
    expected?: ExternalAttemptScope,
  ) {
    signal.throwIfAborted();
    if (!expected) throw forbidden();
    const resolved = await resolve(attemptId, stop ? "stop" : "reconcile", expected);
    const { attempt, binding, credential, request } = resolved;
    if (!(await isolated(binding, stop ? "stop" : "reconcile"))) throw forbidden();
    if (!attempt.nativeId) return null;
    const { response, body } = await http(
      `/v1/runs/${attempt.nativeId}${stop ? "/stop" : ""}`,
      credential,
      stop
        ? { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" }
        : { method: "GET" },
      signal,
    );
    if (response.status === 404) return null;
    if (!response.ok || body.run_id !== attempt.nativeId || typeof body.status !== "string")
      throw new ObserverDisconnected("Native run identity or status was invalid");
    if (ACTIVE.has(body.status))
      return {
        pending: true as const,
        state: body.status as "running" | "queued" | "stopping" | "waiting_for_approval",
      };
    if (!TERMINAL.has(body.status)) throw new ObserverDisconnected("Native outcome is unresolved");
    // A stop acknowledgement may race completion. Read the terminal evidence through the status route.
    if (stop) return observe(attemptId, signal, false, expected);
    const clean = (value: unknown, max: number) => redactedText(value, credential, max);
    const runtime = body.runtime && typeof body.runtime === "object" ? body.runtime : undefined;
    const provider = clean(runtime?.provider, 128);
    const model = clean(runtime?.model, 256);
    const progress = await snapshot(attempt.nativeId, credential, signal);
    const evidence = {
      outcome:
        body.status === "completed"
          ? ("success" as const)
          : body.status === "cancelled"
            ? ("cancel" as const)
            : ("failure" as const),
      effectCertainty: "unknown" as const,
      summary:
        clean(
          body.output ?? body.result ?? body.error,
          Math.min(1800, request.limits.maxOutputBytes),
        ) || `Native run reached ${body.status}.`,
      ...(provider && model
        ? {
            runtime: {
              provider,
              model,
              routeSource: clean(runtime?.route_source, 128),
              requestedProvider: clean(options.provider, 128),
              requestedModel: clean(options.model, 256),
            },
          }
        : {}),
    };
    return {
      ...evidence,
      ...(progress ? { progress } : {}),
      // Progress snapshots may be truncated differently on reconnect. They do not version terminal evidence.
      sourceVersion: `native:${hash(binding.attemptId + JSON.stringify(evidence)).slice(0, 48)}`,
    };
  }
  async function send(input: Parameters<ExternalExecutionExecutor["submit"]>[0], replay: boolean) {
    input.lease.signal.throwIfAborted();
    return withLockedExecution(
      { prisma: options.prisma },
      input.executionId,
      async (tx, { execution, routing, owner }) => {
        await assertLeaseHeld(tx, input.lease);
        await tx.$queryRaw`SELECT "spaceId" FROM external_execution_policies WHERE "spaceId" = ${execution.spaceId} FOR SHARE`;
        await tx.$queryRaw`SELECT id FROM external_execution_grants WHERE "spaceId" = ${execution.spaceId} AND "botId" = ${execution.initiatingBotId} FOR SHARE`;
        await tx.$queryRaw`SELECT id FROM space_members WHERE "spaceId" = ${execution.spaceId} AND "userId" = ${execution.userId} FOR SHARE`;
        await tx.$queryRaw`SELECT id FROM "user" WHERE id = ${execution.userId} FOR SHARE`;
        const authority = await admissionGrant(tx, {
          spaceId: execution.spaceId,
          userId: execution.userId,
          botId: execution.initiatingBotId,
        });
        const resolved = await resolve(input.attemptId, replay ? "replay" : "submit", input, tx);
        const { attempt, binding, credential } = resolved;
        // Stop authority is durable and may have committed after dispatch marked sendStartedAt.
        // Check it under the execution lock before claiming host custody or admitting/replaying.
        if (
          await tx.externalExecutionIntent.findFirst({
            where: { executionId: execution.id, kind: "stop" },
            select: { id: true },
          })
        )
          throw forbidden();
        if (
          !owner ||
          routing.accountableBotId !== execution.initiatingBotId ||
          authority.grant.generation !== binding.grantGeneration ||
          input.spaceId !== execution.spaceId ||
          input.requestDigest !== execution.requestDigest ||
          digest(input.request) !== execution.requestDigest ||
          attempt.executionId !== input.executionId ||
          attempt.generation !== BigInt(input.lease.fence) ||
          !attempt.sendStartedAt
        )
          throw forbidden();
        if (
          !attempt.nativeId &&
          replay &&
          (!binding.replayWindowMs ||
            binding.replayWindowMs !== replayWindowMs ||
            Date.now() - attempt.sendStartedAt.getTime() >= binding.replayWindowMs)
        )
          throw forbidden();
        await assertLeaseHeld(tx, input.lease);
        input.lease.signal.throwIfAborted();
        if (!(await isolated(binding, replay ? "replay" : "submit"))) throw forbidden();
        await assertLeaseHeld(tx, input.lease);
        input.lease.signal.throwIfAborted();
        if (attempt.nativeId) return { nativeId: attempt.nativeId };
        let result: { response: Response; body: NativeStatus };
        try {
          result = await http(
            "/v1/runs",
            credential,
            {
              method: "POST",
              headers: {
                "Content-Type": "application/json",
                "Idempotency-Key": binding.idempotencyKey,
              },
              body: binding.nativeRequestBody,
            },
            input.lease.signal,
          );
        } catch (error) {
          if (!(error instanceof ObserverDisconnected)) throw error;
          throw new SubmissionReplyLost("Native admission reply unavailable");
        }
        if (!result.response.ok || !nativeIdValid(result.body.run_id))
          throw new SubmissionReplyLost("Native admission receipt unavailable");
        // This commit is independent of the dispatcher's subsequent receipt write. A killed worker after
        // this commit can inspect by ID; a kill before it retains explicit ambiguity until qualified replay.
        await tx.externalExecutionAttempt.update({
          where: { id: attempt.id },
          data: { nativeId: result.body.run_id },
        });
        await options.seam?.("native_accepted", execution.id);
        return { nativeId: result.body.run_id };
      },
      [],
      { timeout: (options.requestTimeoutMs ?? 10_000) + 3000 },
    ).then(async (receipt) => {
      await options.seam?.("native_receipt_committed", input.executionId);
      return receipt;
    });
  }
  return {
    async prepare(input) {
      const { request } = input;
      if (
        request.target !== "native-runs" ||
        request.targetId !== options.id ||
        request.requiredCapabilities.some(
          (capability) => !HERMES_NATIVE_CAPABILITIES.some((supported) => supported === capability),
        )
      )
        throw new ExternalExecutionError(
          "BAD_REQUEST",
          "Unsupported required native capability or target.",
        );
      const scope = await authScope();
      let isolation: Awaited<ReturnType<NativeIsolation["lookup"]>>;
      try {
        isolation = await options.isolation.lookup({
          attemptId: input.attemptId,
          executionId: input.executionId,
          spaceId: input.actor.spaceId,
          targetId: options.id,
          deadline: input.deadline,
        });
      } catch {
        throw forbidden();
      }
      if (
        !isolation.workspaceId ||
        !isolation.isolationId ||
        !Number.isFinite(isolation.expiresAt.getTime()) ||
        isolation.expiresAt < input.deadline
      )
        throw forbidden();
      const body = nativeRequestBody(request, input.attemptId, options);
      const binding: NativeBinding = {
        protocol: HERMES_NATIVE_PROTOCOL,
        attemptId: input.attemptId,
        executionId: input.executionId,
        spaceId: input.actor.spaceId,
        targetId: options.id,
        targetVersion: options.targetVersion,
        workspaceId: isolation.workspaceId,
        isolationId: isolation.isolationId,
        grantGeneration: input.grantGeneration,
        authScopeId: scope.authScopeId,
        expiresAt: isolation.expiresAt.toISOString(),
        nativeRequestBody: body,
        bodyDigest: hash(body),
        idempotencyKey: input.attemptId,
        replayWindowMs,
      };
      return binding;
    },
    submit: (input) => send(input, false),
    recover: (input) => send(input, true),
    inspect: (attemptId, signal, scope) => observe(attemptId, signal, false, scope),
    stop: (attemptId, signal, scope) => observe(attemptId, signal, true, scope),
  };
}

export function createHermesNativeTarget(
  options: HermesNativeExecutorOptions,
): ExternalExecutionTarget {
  return { id: options.id, executor: createHermesNativeExecutor(options) };
}
