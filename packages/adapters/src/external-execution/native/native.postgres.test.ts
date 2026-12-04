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
        bind: async ({ attemptId, deadline }) => ({
          workspaceId: `workspace-${attemptId}`,
          isolationId: `identity-${attemptId}`,
          expiresAt: deadline,
        }),
        check: async (binding) =>
          binding.spaceId === f.a.spaceId &&
          binding.workspaceId === `workspace-${binding.attemptId}` &&
          binding.isolationId === `identity-${binding.attemptId}`,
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
