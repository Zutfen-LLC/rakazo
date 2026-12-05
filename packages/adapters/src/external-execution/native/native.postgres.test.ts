import { RetryJobLaterError } from "@rakazo/adapter-kit";
import { runAsSystem, withLease } from "@rakazo/db";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ExternalExecutionDeps } from "../contracts.js";
import { decideExternalExecution } from "../decisions.js";
import { dispatchExternalIntent } from "../dispatch.js";
import { createHermesNativeTarget } from "../hermes-native.js";
import { externalDatabaseFixture, postgresAvailable } from "../postgres.test-support.js";
import { readExternalExecution } from "../status.js";
import { createExternalExecutionExecutor } from "./runtime.js";
import { readStoredRequest } from "./stored-request.js";

const describePostgres = postgresAvailable ? describe : describe.skip;
// Real persistence/leases/review, synthetic HTTP only. This suite does not qualify a native runtime.
describePostgres("native adapter durable lifecycle (PostgreSQL)", () => {
  let f: Awaited<ReturnType<typeof externalDatabaseFixture>>;
  let deps: ExternalExecutionDeps;
  let completed: boolean;
  let loseReply: boolean;
  const lookedUpAttempts: string[] = [];
  const claims = new Set<string>();
  const committedClaimOwners = new Map<string, string | null>();
  const nativeId = `run_${"c".repeat(32)}`;
  const request = {
    target: "native-runs",
    targetId: "isolated",
    objective: "Inspect disposable input",
    acceptanceChecks: ["Return a result"],
  };
  const bodies = new Map<string, string>();
  const fetcher = vi.fn<typeof fetch>();
  beforeEach(async () => {
    f = await externalDatabaseFixture({ encryptContent: true });
    await f.enable();
    bodies.clear();
    lookedUpAttempts.length = 0;
    claims.clear();
    committedClaimOwners.clear();
    completed = false;
    loseReply = false;
    fetcher.mockImplementation(async (url, init) => {
      if (String(url).endsWith("/events"))
        return new Response(
          `data: ${JSON.stringify({ run_id: nativeId, event: "run.completed", seq: 4 })}\n\n`,
        );
      if (String(url).endsWith("/v1/runs")) {
        const key = new Headers(init?.headers).get("Idempotency-Key")!;
        const body = String(init?.body);
        if (bodies.has(key)) expect(bodies.get(key)).toBe(body);
        bodies.set(key, body);
        if (loseReply) {
          loseReply = false;
          throw new Error("Lost synthetic admission reply");
        }
        return new Response(JSON.stringify({ run_id: nativeId, status: "queued" }), {
          status: 202,
        });
      }
      return new Response(
        JSON.stringify({
          run_id: nativeId,
          status: completed ? "completed" : "running",
          output: "Disposable result",
          runtime: { provider: "served-provider", model: "served-model" },
        }),
      );
    });
    const target = createHermesNativeTarget({
      prisma: f.app.prisma,
      id: "isolated",
      baseUrl: "http://127.0.0.1:8000",
      profileScopeId: "test-profile",
      provider: "requested-provider",
      model: "requested-model",
      targetVersion: "test-v1",
      replayWindowMs: 20_000,
      resolveCredential: async () => "fake-disposable-key",
      fetch: fetcher,
      isolation: {
        lookup: async ({ attemptId, deadline }) => {
          lookedUpAttempts.push(attemptId);
          return {
            workspaceId: "preallocated-workspace",
            isolationId: "preallocated-boundary",
            expiresAt: deadline,
          };
        },
        check: async (binding, operation) => {
          if (
            binding.spaceId !== f.a.spaceId ||
            binding.workspaceId !== "preallocated-workspace" ||
            binding.isolationId !== "preallocated-boundary"
          )
            return false;
          if (operation === "submit") {
            const committed = await f.db.externalExecutionAttempt.findUnique({
              where: { id: binding.attemptId },
            });
            committedClaimOwners.set(binding.attemptId, committed?.executionId ?? null);
            claims.add(binding.attemptId);
          }
          return claims.has(binding.attemptId);
        },
      },
    });
    deps = {
      ...f.deps,
      executor: createExternalExecutionExecutor({ prisma: f.app.prisma }, [target]),
    };
  });
  afterEach(async () => {
    await f?.close();
  });
  const admit = () => f.admit({ request, dependencies: deps });
  async function dispatch(executionId: string, recover = false) {
    const intent = await f.db.externalExecutionIntent.findUniqueOrThrow({
      where: { correlation: `dispatch:${executionId}` },
    });
    return runAsSystem("test native adapter dispatch", () =>
      withLease(f.app.prisma, `external-execution:${executionId}`, { ttlMs: 30_000 }, (lease) =>
        dispatchExternalIntent(deps, intent.id, executionId, lease, false, recover),
      ),
    );
  }
  it("rolls back a database failure after lookup without leaving an attempt or host claim", async () => {
    const prepare = deps.executor.prepare!;
    deps.executor = {
      ...deps.executor,
      async prepare(input) {
        await prepare(input);
        await input.tx.$queryRaw`SELECT 1 / 0`;
        throw new Error("Expected injected database failure");
      },
    };
    await expect(admit()).rejects.toMatchObject({ code: "P2010" });
    expect(lookedUpAttempts).toHaveLength(1);
    expect(await f.db.externalExecution.count()).toBe(0);
    expect(await f.db.externalExecutionAttempt.count()).toBe(0);
    expect(await f.db.externalExecutionIntent.count()).toBe(0);
    expect(claims.size).toBe(0);
    expect(fetcher).not.toHaveBeenCalled();
  });
  it("retries an actual serialization conflict without claims and claims only the committed attempt at dispatch", async () => {
    const prepare = deps.executor.prepare!;
    let conflictInjected = false;
    deps.executor = {
      ...deps.executor,
      async prepare(input) {
        const binding = await prepare(input);
        if (!conflictInjected) {
          conflictInjected = true;
          // Admission has already read this row. A separate committed update makes its
          // serializable snapshot unable to update it, forcing the normal retry path.
          await f.db.user.update({
            where: { id: f.a.userId },
            data: { name: "Fixture concurrent edit" },
          });
          await input.tx.user.update({
            where: { id: f.a.userId },
            data: { name: "Fixture conflicting edit" },
          });
        }
        return binding;
      },
    };
    const receipt = await admit();
    expect(lookedUpAttempts).toHaveLength(2);
    expect(new Set(lookedUpAttempts).size).toBe(2);
    expect(claims.size).toBe(0);
    expect(fetcher).not.toHaveBeenCalled();
    const attempt = await f.db.externalExecutionAttempt.findUniqueOrThrow({
      where: { executionId: receipt.executionId },
    });
    expect(attempt.id).toBe(lookedUpAttempts[1]);
    expect(await f.db.externalExecutionAttempt.count()).toBe(1);
    expect(
      await f.db.externalExecutionAttempt.findUnique({ where: { id: lookedUpAttempts[0] } }),
    ).toBeNull();
    completed = true;
    await dispatch(receipt.executionId);
    expect([...claims]).toEqual([attempt.id]);
    expect(committedClaimOwners.get(attempt.id)).toBe(receipt.executionId);
    expect(bodies.size).toBe(1);
  });
  it("keeps progress out of review, then seals terminal evidence and records an explicit blocked bot decision", async () => {
    const receipt = await admit();
    const stored = await f.db.externalExecution.findUniqueOrThrow({
      where: { id: receipt.executionId },
    });
    expect(readStoredRequest(stored).binding?.targetId).toBe("isolated");
    const raw = await f.db.$queryRaw<
      Array<{ request: string }>
    >`SELECT request::text FROM external_executions WHERE id = ${stored.id}`;
    expect(raw[0]!.request).toContain("rkz1:");
    expect(raw[0]!.request).not.toContain("Inspect disposable input");
    await expect(dispatch(stored.id)).rejects.toBeInstanceOf(RetryJobLaterError);
    expect(await f.db.externalExecutionOutcome.count()).toBe(0);
    expect(await f.db.externalExecutionObligation.count()).toBe(0);
    await f.db.run.update({
      where: { id: f.a.runId },
      data: { status: "completed", leaseOwner: null, leaseExpiresAt: null },
    });
    completed = true;
    await dispatch(stored.id);
    await dispatch(stored.id);
    expect(await f.db.externalExecutionObligation.count()).toBe(1);
    expect(await f.db.externalExecutionFixtureReceipt.count()).toBe(0);
    const review = (await f.review(stored.id, undefined, deps))!;
    await expect(
      f.tenant(review.actor, () =>
        decideExternalExecution(deps, review.actor, "unsafe-accept", {
          ...review.input,
          kind: "accept",
        }),
      ),
    ).rejects.toMatchObject({ code: "external_effects_unresolved" });
    await f.tenant(review.actor, () =>
      decideExternalExecution(deps, review.actor, "native-review", {
        ...review.input,
        kind: "block",
      }),
    );
    const outcome = await f.db.externalExecutionOutcome.findFirstOrThrow();
    expect(outcome.outcome).toBe("success");
    expect(outcome.effectCertainty).toBe("unknown");
    expect((await f.db.externalExecutionDecision.findFirstOrThrow()).kind).toBe("block");
    expect((await f.db.externalExecutionObligation.findFirstOrThrow()).state).toBe("blocked");
    const view = await f.tenant(f.a, () => readExternalExecution(deps, f.a, stored.id));
    expect(JSON.stringify(view)).not.toContain("adapterBinding");
    await expect(
      f.tenant(f.b, () => readExternalExecution(deps, f.b, stored.id)),
    ).rejects.toMatchObject({ kind: "NOT_FOUND" });
  });
  it("recovers a lost receipt only by explicit same-key replay and leaves read-only recovery ambiguous", async () => {
    const receipt = await admit();
    loseReply = true;
    await dispatch(receipt.executionId);
    await dispatch(receipt.executionId);
    expect(bodies.size).toBe(1);
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect((await f.db.externalExecutionAttempt.findFirstOrThrow()).nativeId).toBeNull();
    completed = true;
    await dispatch(receipt.executionId, true);
    expect(bodies.size).toBe(1);
    expect((await f.db.externalExecutionAttempt.findFirstOrThrow()).nativeId).toBe(nativeId);
    expect(
      (await f.db.externalExecutionOutcome.findFirstOrThrow({ orderBy: { version: "desc" } }))
        .outcome,
    ).toBe("success");
  });
  it("does not admit after an authorized stop commits at the send-marked seam", async () => {
    const receipt = await admit();
    deps.seam = async (point) => {
      if (point === "send_marked") {
        await f.service.stop(f.a, receipt.executionId);
        // Wait for the durable stop intent, not its asynchronously scheduled worker.
        for (let i = 0; i < 100; i++) {
          if (
            await f.db.externalExecutionIntent.findFirst({
              where: { executionId: receipt.executionId, kind: "stop" },
            })
          )
            return;
          await new Promise((resolve) => setTimeout(resolve, 10));
        }
        throw new Error("Authorized stop intent did not commit");
      }
    };
    await expect(dispatch(receipt.executionId)).resolves.toMatchObject({ unresolved: true });
    expect(fetcher).not.toHaveBeenCalled();
  });
  it("denies a revoked grant at the native effect boundary after the committed send marker", async () => {
    const receipt = await admit();
    deps.seam = async (point) => {
      if (point === "send_marked")
        await f.tenant(f.a, () => f.service.grant(f.a, f.a.botId, false));
    };
    await dispatch(receipt.executionId);
    expect(fetcher).not.toHaveBeenCalled();
    deps.seam = undefined;
    await dispatch(receipt.executionId);
    expect((await f.db.externalExecutionOutcome.findFirstOrThrow()).outcome).toBe("unknown");
    expect(fetcher).not.toHaveBeenCalled();
  });
});
