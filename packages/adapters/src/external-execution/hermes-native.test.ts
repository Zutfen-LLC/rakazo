import { randomUUID } from "node:crypto";
import { RetryJobLaterError } from "@rakazo/adapter-kit";
import { ExternalExecutionRequest } from "@rakazo/contracts";
import { deferred } from "@rakazo/core/test-async";
import type { HeldLease, PrismaClient } from "@rakazo/db";
import { describe, expect, it, vi } from "vitest";
import { digest } from "./contracts.js";
import { dispatchExternalIntent } from "./dispatch.js";
import { ObserverDisconnected, SubmissionReplyLost } from "./errors.js";
import type { HermesNativeExecutorOptions } from "./hermes-native.js";
import { createHermesNativeExecutor } from "./hermes-native.js";
import { createExternalExecutionExecutor } from "./native/runtime.js";
import { readStoredRequest } from "./native/stored-request.js";

const nativeId = `run_${"a".repeat(32)}`;
const status = (body: object, code = 200) =>
  new Response(JSON.stringify({ run_id: nativeId, ...body }), { status: code });
async function fixture(overrides: Partial<HermesNativeExecutorOptions> = {}) {
  const attemptId = randomUUID();
  const executionId = randomUUID();
  const request = ExternalExecutionRequest.parse({
    target: "native-runs",
    targetId: "isolated",
    objective: "Check a disposable workspace",
    acceptanceChecks: ["Return evidence"],
  });
  const attempt = {
    id: attemptId,
    executionId,
    spaceId: "space",
    generation: 7n,
    sendStartedAt: new Date(),
    state: "running",
    effectCertainty: "unknown",
    nativeId: null as string | null,
  };
  const execution = {
    state: "running",
    outcomeVersion: 0,
    id: executionId,
    spaceId: "space",
    initiatingBotId: "bot",
    userId: "user",
    grantGeneration: 3,
    deadline: new Date(Date.now() + 60_000),
    request: request as unknown,
    requestDigest: digest(request),
  };
  const grant = { enabled: true, generation: 3 };
  const findExecution = async () => execution;
  const findBot = async () => ({
    id: "bot",
    userId: "user",
    thread: { id: "thread", spaceId: "space" },
  });
  const db = {
    $queryRaw: async () => [{}],
    $transaction: async <T>(fn: (tx: unknown) => Promise<T>) => fn(db),
    externalExecution: {
      findUnique: findExecution,
      findUniqueOrThrow: findExecution,
      update: async ({ data }: { data: Partial<typeof execution> }) =>
        Object.assign(execution, data),
    },
    externalExecutionIntent: {
      findUniqueOrThrow: async () => ({ state: "pending" }),
      findFirst: async () => null,
    },
    externalExecutionOutcome: { create: vi.fn() },
    externalExecutionObligation: { create: vi.fn() },
    externalExecutionAttempt: {
      findUniqueOrThrow: async ({ where }: { where: { id?: string; executionId?: string } }) => {
        if (where.id ? where.id !== attempt.id : where.executionId !== executionId)
          throw new Error("Attempt unavailable");
        return attempt;
      },
      update: async ({ data }: { data: Partial<typeof attempt> }) => Object.assign(attempt, data),
    },
    externalExecutionRouting: {
      findUniqueOrThrow: async () => ({ generation: 1, accountableBotId: "bot" }),
    },
    bot: { findUnique: findBot, findFirst: findBot },
    space: { findUnique: async () => ({}) },
    externalExecutionPolicy: { findUnique: async () => ({ enabled: true }) },
    externalExecutionGrant: { findUnique: async () => grant },
    spaceMember: { findUnique: async () => ({ role: "owner" }) },
    user: { findUnique: async () => ({}) },
  };
  const prisma = db as unknown as PrismaClient;
  const fetcher = vi.fn<typeof fetch>(async () => status({ status: "queued" }, 202));
  const lookup = vi.fn(async ({ deadline }: { deadline: Date }) => ({
    workspaceId: `workspace-${attemptId}`,
    isolationId: `isolation-${attemptId}`,
    expiresAt: deadline,
  }));
  const check = vi.fn(
    async (binding: { workspaceId: string; isolationId: string }) =>
      binding.workspaceId === `workspace-${attemptId}` &&
      binding.isolationId === `isolation-${attemptId}`,
  );
  const options: HermesNativeExecutorOptions = {
    prisma,
    id: "isolated",
    baseUrl: "http://127.0.0.1:8000",
    profileScopeId: "profile-v1",
    targetVersion: "target-v1",
    provider: "approved-provider",
    model: "approved-model",
    resolveCredential: async () => "fake-native-credential",
    replayWindowMs: 30_000,
    isolation: {
      lookup,
      check,
    },
    fetch: fetcher,
    ...overrides,
  };
  const executor = createHermesNativeExecutor(options);
  const binding = await executor.prepare!({
    tx: prisma as never,
    attemptId,
    executionId,
    actor: { spaceId: "space" } as never,
    grantGeneration: 3,
    deadline: execution.deadline,
    request,
  });
  execution.request = { ...request, adapterBinding: binding };
  const input = {
    attemptId,
    executionId,
    spaceId: "space",
    request,
    requestDigest: digest(request),
    lease: {
      key: `external-execution:${executionId}`,
      fence: 7,
      signal: new AbortController().signal,
    } as HeldLease,
  };
  return {
    db,
    prisma,
    attempt,
    execution,
    grant,
    request,
    binding,
    executor,
    fetcher,
    check,
    lookup,
    input,
    options,
  };
}

describe("integrated native executor boundary", () => {
  it("prepares through read-only target lookup without claiming host authority", async () => {
    const f = await fixture();
    expect(f.lookup).toHaveBeenCalledExactlyOnceWith({
      attemptId: f.attempt.id,
      executionId: f.execution.id,
      spaceId: f.execution.spaceId,
      targetId: "isolated",
      deadline: f.execution.deadline,
    });
    expect(f.check).not.toHaveBeenCalled();
    expect(f.fetcher).not.toHaveBeenCalled();
  });
  it("freezes the body before sending and commits the native receipt before returning", async () => {
    const f = await fixture();
    expect(readStoredRequest(f.execution)).toEqual({ request: f.request, binding: f.binding });
    expect(JSON.stringify(f.execution.request)).not.toContain("fake-native-credential");
    await expect(f.executor.submit(f.input)).resolves.toEqual({ nativeId });
    expect(f.attempt.nativeId).toBe(nativeId);
    const sent = f.fetcher.mock.calls[0]![1]!;
    expect(sent.body).toBe(f.binding.nativeRequestBody);
    expect(new Headers(sent.headers).get("Idempotency-Key")).toBe(f.attempt.id);
    expect(JSON.parse(String(sent.body))).toMatchObject({
      provider: "approved-provider",
      model: "approved-model",
      session_id: `rakazo-${f.attempt.id}`,
    });
  });
  it("requires the post-admission host claim check before native submission", async () => {
    const f = await fixture();
    f.check.mockResolvedValue(false);
    await expect(f.executor.submit(f.input)).rejects.toThrow(/authority/);
    expect(f.check).toHaveBeenCalledExactlyOnceWith(f.binding, "submit");
    expect(f.fetcher).not.toHaveBeenCalled();
  });
  it("refuses native requests when no target is configured", async () => {
    const f = await fixture();
    const registry = createExternalExecutionExecutor({ prisma: f.prisma });
    await expect(registry.submit(f.input)).rejects.toThrow(/disabled/);
    expect(f.fetcher).not.toHaveBeenCalled();
  });
  it("refuses unsupported hard capabilities before binding or networking", async () => {
    const f = await fixture();
    await expect(
      f.executor.prepare!({
        tx: f.prisma as never,
        ...f.input,
        actor: { spaceId: "space" } as never,
        grantGeneration: 3,
        deadline: f.execution.deadline,
        request: { ...f.request, requiredCapabilities: ["hard-deadline"] } as typeof f.request,
      }),
    ).rejects.toThrow(/unsupported required/i);
    expect(f.fetcher).not.toHaveBeenCalled();
  });
  it("returns running as progress with no terminal evidence", async () => {
    const f = await fixture();
    f.attempt.nativeId = nativeId;
    f.fetcher.mockImplementation(async () => status({ status: "running" }));
    await expect(f.executor.inspect(f.attempt.id, f.input.lease.signal, f.input)).resolves.toEqual({
      pending: true,
      state: "running",
    });
  });
  it("keeps the dispatcher pending instead of creating outcome or review debt on the first active snapshot", async () => {
    const f = await fixture();
    f.attempt.nativeId = nativeId;
    f.fetcher.mockImplementation(async () => status({ status: "running" }));
    await expect(
      dispatchExternalIntent(
        { prisma: f.prisma, executor: f.executor, jobs: {} as never },
        randomUUID(),
        f.execution.id,
        f.input.lease,
      ),
    ).rejects.toBeInstanceOf(RetryJobLaterError);
    expect(f.execution.state).toBe("running");
    expect(f.attempt.state).toBe("running");
    expect(f.execution.outcomeVersion).toBe(0);
    expect(f.db.externalExecutionOutcome.create).not.toHaveBeenCalled();
    expect(f.db.externalExecutionObligation.create).not.toHaveBeenCalled();
    expect(f.fetcher).toHaveBeenCalledTimes(1);
  });
  it("does not post admission during inspect or stop when a reply was lost", async () => {
    const f = await fixture();
    f.fetcher.mockRejectedValue(new Error("fake-native-credential should never reach diagnostics"));
    await expect(f.executor.submit(f.input)).rejects.toThrow(SubmissionReplyLost);
    await expect(
      f.executor.inspect(f.attempt.id, f.input.lease.signal, f.input),
    ).resolves.toBeNull();
    await expect(f.executor.stop(f.attempt.id, f.input.lease.signal, f.input)).resolves.toBeNull();
    expect(f.fetcher).toHaveBeenCalledTimes(1);
  });
  it("uses the exact same key and body only for explicit qualified recovery", async () => {
    const f = await fixture();
    f.fetcher.mockRejectedValueOnce(new Error("reply lost"));
    await expect(f.executor.submit(f.input)).rejects.toThrow(SubmissionReplyLost);
    await expect(f.executor.recover!(f.input)).resolves.toEqual({ nativeId });
    expect(f.fetcher.mock.calls[1]![1]!.body).toBe(f.fetcher.mock.calls[0]![1]!.body);
    expect(new Headers(f.fetcher.mock.calls[1]![1]!.headers).get("Idempotency-Key")).toBe(
      f.binding.idempotencyKey,
    );
  });
  it("refuses expired replay relative to the first send marker", async () => {
    const f = await fixture();
    f.attempt.sendStartedAt = new Date(Date.now() - 30_001);
    await expect(f.executor.recover!(f.input)).rejects.toThrow(/authority/);
    expect(f.fetcher).not.toHaveBeenCalled();
  });
  it("refuses scope rotation even with the original target name", async () => {
    const f = await fixture();
    const rotated = createHermesNativeExecutor({
      ...f.options,
      resolveCredential: async () => "rotated-fake-credential",
    });
    await expect(rotated.recover!(f.input)).rejects.toThrow(/authority/);
    expect(f.fetcher).not.toHaveBeenCalled();
  });
  it("rechecks revocation at submission", async () => {
    const f = await fixture();
    f.grant.enabled = false;
    await expect(f.executor.submit(f.input)).rejects.toThrow(/disabled/);
    expect(f.check).not.toHaveBeenCalled();
    expect(f.fetcher).not.toHaveBeenCalled();
  });
  it("denies substituted workspace bindings before network access", async () => {
    const f = await fixture();
    f.binding.workspaceId = "another-workspace";
    await expect(f.executor.inspect(f.attempt.id, f.input.lease.signal, f.input)).rejects.toThrow(
      /authority/,
    );
    expect(f.fetcher).not.toHaveBeenCalled();
  });
  it("denies another attempt instead of inspecting its run", async () => {
    const f = await fixture();
    await expect(f.executor.inspect(randomUUID(), f.input.lease.signal, f.input)).rejects.toThrow();
    expect(f.fetcher).not.toHaveBeenCalled();
  });
  it("denies a valid attempt inspected under a different execution scope", async () => {
    const f = await fixture();
    f.attempt.nativeId = nativeId;
    await expect(
      f.executor.inspect(f.attempt.id, f.input.lease.signal, {
        ...f.input,
        executionId: randomUUID(),
      }),
    ).rejects.toThrow(/authority/);
    await expect(
      f.executor.stop(f.attempt.id, f.input.lease.signal, { ...f.input, spaceId: "another-space" }),
    ).rejects.toThrow(/authority/);
    expect(f.fetcher).not.toHaveBeenCalled();
  });
  it("rejects a validly shaped foreign run identity", async () => {
    const f = await fixture();
    f.attempt.nativeId = nativeId;
    f.fetcher.mockImplementation(async () =>
      status({ run_id: `run_${"b".repeat(32)}`, status: "completed", output: "foreign" }),
    );
    await expect(f.executor.inspect(f.attempt.id, f.input.lease.signal, f.input)).rejects.toThrow(
      ObserverDisconnected,
    );
  });
  it("rejects malformed admission identifiers without persisting them", async () => {
    const f = await fixture();
    f.fetcher.mockImplementation(async () => status({ run_id: "../foreign", status: "queued" }));
    await expect(f.executor.submit(f.input)).rejects.toThrow(SubmissionReplyLost);
    expect(f.attempt.nativeId).toBeNull();
  });
  it("redacts credentials before truncating output and served identity, and bounds event custody", async () => {
    const f = await fixture();
    f.attempt.nativeId = nativeId;
    f.fetcher.mockImplementation(async (url) =>
      String(url).endsWith("/events")
        ? new Response(
            `id: 9\ndata: ${JSON.stringify({ run_id: nativeId, event: "run.completed", seq: 9, output: "fake-native-credential" })}\n\n`,
            { headers: { "Content-Type": "text/event-stream" } },
          )
        : status({
            status: "completed",
            output: "fake-native-credential done",
            runtime: {
              provider: "fake-native-credential",
              model: "served",
              route_source: "explicit",
            },
          }),
    );
    const result = await f.executor.inspect(f.attempt.id, f.input.lease.signal, f.input);
    expect(result).toMatchObject({
      outcome: "success",
      effectCertainty: "unknown",
      summary: "[redacted] done",
      runtime: { provider: "[redacted]", model: "served", requestedModel: "approved-model" },
      progress: { cursor: 9, events: [{ name: "run.completed", sequence: 9 }] },
    });
    expect(JSON.stringify(result)).not.toContain("fake-native-credential");
  });
  it("reads completion after a terminal stop race instead of claiming the acknowledgement is evidence", async () => {
    const f = await fixture();
    f.attempt.nativeId = nativeId;
    f.fetcher.mockImplementation(async (url) =>
      String(url).endsWith("/events")
        ? new Response(": closed\n\n")
        : status({ status: "completed", output: "done" }),
    );
    await expect(
      f.executor.stop(f.attempt.id, f.input.lease.signal, f.input),
    ).resolves.toMatchObject({
      outcome: "success",
      effectCertainty: "unknown",
    });
    expect(f.fetcher.mock.calls.map((call) => call[1]!.method)).toEqual(["POST", "GET", "GET"]);
    expect(String(f.fetcher.mock.calls[0]![0])).toMatch(/\/stop$/);
  });
  it("preserves unknown effects after a confirmed native cancellation", async () => {
    const f = await fixture();
    f.attempt.nativeId = nativeId;
    f.fetcher.mockImplementation(async (url) =>
      String(url).endsWith("/events")
        ? new Response(": closed\n\n")
        : status({ status: "cancelled" }),
    );
    await expect(
      f.executor.inspect(f.attempt.id, f.input.lease.signal, f.input),
    ).resolves.toMatchObject({ outcome: "cancel", effectCertainty: "unknown" });
  });
  it("retains only scoped stop authority after the admission grant is revoked", async () => {
    const f = await fixture();
    f.attempt.nativeId = nativeId;
    f.grant.enabled = false;
    f.fetcher.mockImplementation(async () => status({ status: "stopping" }));
    await expect(f.executor.stop(f.attempt.id, f.input.lease.signal, f.input)).resolves.toEqual({
      pending: true,
      state: "stopping",
    });
    expect(String(f.fetcher.mock.calls[0]![0])).toMatch(/\/stop$/);
    expect(f.fetcher).toHaveBeenCalledTimes(1);
  });
  it("denies a stale admission fence before host claims or network access", async () => {
    const f = await fixture();
    f.check.mockClear();
    f.attempt.generation = 8n;
    await expect(f.executor.submit(f.input)).rejects.toThrow(/authority/);
    expect(f.check).not.toHaveBeenCalled();
    expect(f.fetcher).not.toHaveBeenCalled();
  });
  it("rejects oversized response bodies without returning partial terminal evidence", async () => {
    const f = await fixture({ maxResponseBytes: 256 });
    f.attempt.nativeId = nativeId;
    f.fetcher.mockImplementation(async () =>
      status({ status: "completed", output: "x".repeat(512) }),
    );
    await expect(f.executor.inspect(f.attempt.id, f.input.lease.signal, f.input)).rejects.toThrow(
      ObserverDisconnected,
    );
  });
  it("bounds response bodies even when the server sends headers and never finishes", async () => {
    const pending = deferred<ReadableStreamReadResult<Uint8Array>>();
    const f = await fixture({ requestTimeoutMs: 10 });
    f.attempt.nativeId = nativeId;
    f.fetcher.mockImplementation(
      async () =>
        new Response(new ReadableStream({ pull: () => pending.promise.then(() => undefined) })),
    );
    await expect(f.executor.inspect(f.attempt.id, f.input.lease.signal, f.input)).rejects.toThrow(
      ObserverDisconnected,
    );
    pending.resolve({ done: true, value: undefined });
  });
});
