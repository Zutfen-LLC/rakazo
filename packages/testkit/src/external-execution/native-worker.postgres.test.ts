import type { ChildProcess } from "node:child_process";
import { fork } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  externalDatabaseFixture,
  postgresAvailable,
  readStoredRequest,
} from "@rakazo/adapters/external-execution-test-support";
import { ExternalExecutionObservation } from "@rakazo/contracts";
import { abortableDelay, deadlineSignal, withAbort } from "@rakazo/core";
import { readJsonColumn } from "@rakazo/db";
import { redactSensitiveText } from "@rakazo/logging";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { NativeQualificationCase, Worker } from "./native-qualification.test-support.js";
import {
  nativeQualificationCase,
  qualificationHooks,
} from "./native-qualification.test-support.js";

// The controller supplies a trusted target module backed by its isolated real gateway and host
// boundary. No native runtime is started, simulated or implicitly enabled by this test.
const targetsModule = process.env.EXTERNAL_EXECUTION_TEST_TARGETS_MODULE;
const targetId = process.env.EXTERNAL_EXECUTION_TEST_TARGET_ID;
const describeNative = postgresAvailable && targetsModule && targetId ? describe : describe.skip;
describeNative("native external execution through the actual bot and Graphile worker", () => {
  let f: Awaited<ReturnType<typeof externalDatabaseFixture>>;
  let child: ChildProcess | undefined;
  let root: string | undefined;
  let qualificationPrepared = false;
  let output = "";
  let workerError: Error | undefined;
  function assertWorker() {
    if (workerError) throw workerError;
    if (child && (child.exitCode !== null || child.signalCode !== null))
      throw new Error(`Native test worker exited: ${output}`);
  }
  async function waitForWorker(
    check: () => unknown | Promise<unknown>,
    options: { timeout: number; interval: number },
  ) {
    await vi.waitFor(async () => {
      assertWorker();
      await check();
    }, options);
  }
  afterEach(async () => {
    let unexpected: unknown;
    try {
      assertWorker();
    } catch (error) {
      unexpected = error;
    }
    try {
      if (child && child.exitCode === null && child.signalCode === null) {
        const exited = once(child, "exit");
        child.kill("SIGKILL");
        await withAbort(exited, deadlineSignal(10_000));
      }
    } finally {
      try {
        if (qualificationPrepared && f) {
          const execution = await f.db.externalExecution.findFirst();
          const outcomes = await f.db.externalExecutionOutcome.findMany();
          await qualificationHooks!.recordQualificationEvidence(
            "native-positive-originating-turn",
            {
              phase: "positive-before-fixture-deletion",
              expected: { nativeAdmissions: 1, admissionPosts: 1 },
              execution: execution && {
                id: execution.id,
                state: execution.state,
                outcomeVersion: execution.outcomeVersion,
              },
              attempt:
                execution &&
                (await f.db.externalExecutionAttempt.findUnique({
                  where: { executionId: execution.id },
                  select: { id: true, nativeId: true, sendStartedAt: true },
                })),
              originatingRun: await f.db.run.findUnique({
                where: { id: f.a.runId },
                select: { id: true, status: true, taskId: true },
              }),
              outcomes: outcomes.map((outcome) => ({
                id: outcome.id,
                version: outcome.version,
                outcome: outcome.outcome,
                effectCertainty: outcome.effectCertainty,
                sourceVersion: outcome.sourceVersion,
                runtime: readJsonColumn(
                  ExternalExecutionObservation,
                  outcome.evidence,
                  { table: "external_execution_outcomes", column: "evidence", id: outcome.id },
                  "reject",
                ).runtime,
              })),
              decisions: await f.db.externalExecutionDecision.findMany({
                select: { id: true, runId: true, botId: true, kind: true, outcomeVersion: true },
              }),
            },
          );
        }
      } finally {
        try {
          await f?.close();
        } finally {
          try {
            if (root) await rm(root, { recursive: true, force: true });
          } finally {
            if (qualificationPrepared) await qualificationHooks!.cleanupQualificationCase();
          }
        }
      }
    }
    if (unexpected) throw unexpected;
  });
  it("ends the originating turn, persists the native result and has the accountable bot explicitly block unresolved effects", async () => {
    if (qualificationHooks) {
      qualificationPrepared = true;
      await qualificationHooks.prepareQualificationCase("native-positive-originating-turn");
      await qualificationHooks.setQualificationFault("clear");
    }
    f = await externalDatabaseFixture();
    await f.enable();
    await f.db.run.update({
      where: { id: f.a.runId },
      data: { status: "queued", leaseOwner: null, leaseExpiresAt: null },
    });
    root = await mkdtemp(path.join(tmpdir(), "external-native-worker-"));
    const messages: Array<{ type: string; error?: string }> = [];
    child = fork(
      fileURLToPath(new URL("./worker.test-support.ts", import.meta.url)),
      [
        JSON.stringify({
          dataDir: root,
          targetsModule,
          nativeRunId: f.a.runId,
          delegationRequest: {
            target: "native-runs",
            targetId,
            objective: "Inspect the disposable qualification workspace and return a result",
            acceptanceChecks: ["Return a terminal result"],
            limits: { maxDurationMs: 60_000 },
          },
        }),
      ],
      {
        execPath: process.execPath,
        execArgv: ["--import", "tsx"],
        stdio: ["ignore", "pipe", "pipe", "ipc"],
        env: {
          ...process.env,
          WAKEUP_DRIVER: "graphile",
          AGENT_RUNTIME: "scripted",
          RAKAZO_LIVE_MODEL_CATALOG: "off",
        },
      },
    );
    child.on("message", (message) => messages.push(message as (typeof messages)[number]));
    child.on("error", (error) => {
      workerError = new Error(redactSensitiveText(error.message));
    });
    child.stdout?.on("data", (chunk) => {
      output = (output + redactSensitiveText(String(chunk))).slice(-12000);
    });
    child.stderr?.on("data", (chunk) => {
      output = (output + redactSensitiveText(String(chunk))).slice(-12000);
    });
    await waitForWorker(
      () => {
        expect(messages.some((message) => message.type === "ready")).toBe(true);
      },
      { timeout: 30_000, interval: 25 },
    );
    await f.tenant(f.a, () =>
      f.jobs.enqueue({ name: "run.continue", payload: { runId: f.a.runId } }),
    );
    await waitForWorker(
      async () =>
        expect((await f.db.run.findUniqueOrThrow({ where: { id: f.a.runId } })).status).toBe(
          "completed",
        ),
      { timeout: 30_000, interval: 25 },
    );
    const execution = await f.db.externalExecution.findFirstOrThrow();
    // The isolated provider must hold completion long enough to observe this invariant.
    expect(execution.outcomeVersion).toBe(0);
    if (qualificationPrepared)
      await qualificationHooks!.recordQualificationEvidence("native-positive-originating-turn", {
        phase: "positive-origin-ended",
        expected: { originEndedBeforeNativeTerminal: true },
        execution: { id: execution.id, outcomeVersion: execution.outcomeVersion },
        originatingRun: await f.db.run.findUniqueOrThrow({
          where: { id: f.a.runId },
          select: { id: true, status: true },
        }),
      });
    await waitForWorker(
      async () =>
        expect(
          await f.db.externalExecutionDecision.count({
            where: { executionId: execution.id, kind: "block" },
          }),
        ).toBe(1),
      { timeout: 90_000, interval: 50 },
    );
    const attempt = await f.db.externalExecutionAttempt.findUniqueOrThrow({
      where: { executionId: execution.id },
    });
    expect(attempt.nativeId).toMatch(/^run_[a-f0-9]{32}$/);
    const outcome = await f.db.externalExecutionOutcome.findFirstOrThrow({
      where: { executionId: execution.id },
      orderBy: { version: "desc" },
    });
    expect(outcome.outcome).toBe("success");
    expect(outcome.effectCertainty).toBe("unknown");
    expect(
      readJsonColumn(
        ExternalExecutionObservation,
        outcome.evidence,
        { table: "external_execution_outcomes", column: "evidence", id: outcome.id },
        "reject",
      ).runtime,
    ).toMatchObject({ provider: expect.any(String), model: expect.any(String) });
    expect(await f.db.externalExecutionFixtureReceipt.count()).toBe(0);
    expect(
      (
        await f.db.externalExecutionObligation.findFirstOrThrow({
          where: { executionId: execution.id },
        })
      ).state,
    ).toBe("blocked");
  }, 120_000);
});

const describeQualification = qualificationHooks ? describe : describe.skip;
describeQualification("actual-native worker failure and authority qualification", () => {
  let h: NativeQualificationCase | undefined;
  afterEach(async () => {
    const current = h;
    h = undefined;
    await current?.close();
  });
  async function setup(caseId: string) {
    h = await nativeQualificationCase(caseId);
    return h;
  }
  async function reconcile(worker: Worker) {
    expect((await h!.call(worker, "reconcile")).type).toBe("reconciled");
  }
  async function unknown(executionId: string) {
    const evidence = await h!.outcome(executionId, "unknown");
    expect(evidence.effectCertainty).toBe("unknown");
    expect(
      (await h!.f.db.externalExecution.findUniqueOrThrow({ where: { id: executionId } })).state,
    ).toBe("outcome_unknown");
  }
  async function uniqueObligations(executionId: string) {
    const outcomes = await h!.f.db.externalExecutionOutcome.findMany({ where: { executionId } });
    const obligations = await h!.f.db.externalExecutionObligation.findMany({
      where: { executionId },
    });
    expect(obligations).toHaveLength(outcomes.length);
    for (const outcome of outcomes)
      expect(
        obligations.filter(
          (obligation) =>
            obligation.outcomeId === outcome.id && obligation.version === outcome.version,
        ),
      ).toHaveLength(1);
  }

  it("recovers an intent-commit crash and repeated invocation into one native execution", async () => {
    const c = await setup("native-intent-committed-repeated-invocation");
    const original = await c.start({ seam: "intent_committed" });
    original.child.send({
      command: "admit",
      actor: c.f.a,
      toolCallId: "same-invocation",
      input: { request: c.request() },
    });
    const executionId = await c.seam(original, "intent_committed");
    expect((await c.attempt(executionId)).sendStartedAt).toBeNull();
    await c.kill(original);
    const replacement = await c.start();
    const replay = await c.call(replacement, "admit", {
      actor: c.f.a,
      toolCallId: "same-invocation",
      input: { request: c.request() },
    });
    expect(replay).toMatchObject({ type: "admitted", executionId, replay: true });
    expect(await c.f.db.externalExecution.count()).toBe(1);
    expect(await c.f.db.externalExecutionAttempt.count()).toBe(1);
    await c.finishOrigin();
    await reconcile(replacement);
    await c.outcome(executionId, "success");
    await c.blocked(executionId);
    await uniqueObligations(executionId);
    await c.observe("replacement-reviewed", {
      invariant: "One logical invocation, one native admission and one durable review",
      nativeAdmissions: 1,
      admissionPosts: 1,
    });
  }, 120_000);

  it("keeps a send-marker crash unknown across replacement without a native admission POST", async () => {
    const c = await setup("native-send-marked-crash-inspect-only");
    const original = await c.start({ seam: "send_marked" });
    const executionId = await c.admit(original);
    await c.seam(original, "send_marked");
    expect((await c.attempt(executionId)).sendStartedAt).not.toBeNull();
    await c.kill(original);
    await c.finishOrigin();
    const replacement = await c.start();
    await c.leaseIdle(executionId);
    await reconcile(replacement);
    await unknown(executionId);
    await c.blocked(executionId);
    await c.work(replacement, executionId);
    expect((await c.attempt(executionId)).nativeId).toBeNull();
    expect(
      c.workers.flatMap((worker) => worker.messages.filter((message) => message.type === "submit")),
    ).toHaveLength(0);
    await uniqueObligations(executionId);
    await c.observe("inspect-only-replacement", {
      invariant: "A persisted send marker is never permission to resend or switch targets",
      nativeAdmissions: 0,
      admissionPosts: 0,
    });
  }, 120_000);

  it("fences a suspended original after replacement and denies its delayed native send", async () => {
    const c = await setup("native-send-marked-stale-original");
    const original = await c.start({ seam: "send_marked" });
    const executionId = await c.admit(original);
    await c.seam(original, "send_marked");
    const firstFence = (await c.attempt(executionId)).generation;
    expect(original.child.kill("SIGSTOP")).toBe(true);
    await c.leaseIdle(executionId);
    const replacement = await c.start();
    await reconcile(replacement);
    await unknown(executionId);
    expect((await c.attempt(executionId)).generation).toBeGreaterThan(firstFence);
    expect(original.child.kill("SIGCONT")).toBe(true);
    expect((await c.call(original, "resume")).type).toBe("resumed");
    await c.wait(() =>
      expect(
        original.messages.some(
          (message) => message.type === "seam_resumed" && message.point === "send_marked",
        ),
      ).toBe(true),
    );
    await c.wait(() =>
      expect(original.messages.some((message) => message.type === "lease_lost")).toBe(true),
    );
    await reconcile(replacement);
    await c.kill(original);
    expect((await c.attempt(executionId)).nativeId).toBeNull();
    expect(
      c.workers.flatMap((worker) => worker.messages.filter((message) => message.type === "submit")),
    ).toHaveLength(0);
    await c.observe("stale-worker-resumed-and-reaped", {
      invariant: "A resumed stale lease holder cannot send",
      nativeAdmissions: 0,
      admissionPosts: 0,
      originalFence: firstFence.toString(),
    });
  }, 120_000);

  it("retains admission ambiguity before receipt commit and recovers the original ID only through qualified replay", async () => {
    const c = await setup("native-accepted-before-receipt-commit");
    const original = await c.start({ seam: "native_accepted" });
    const executionId = await c.admit(original);
    await c.seam(original, "native_accepted");
    await c.kill(original);
    expect((await c.attempt(executionId)).nativeId).toBeNull();
    await c.observe("accepted-receipt-rolled-back", {
      nativeAdmissions: 1,
      admissionPosts: 1,
      invariant: "Host native journal has an original ID while Rakazo receipt is absent",
    });
    const replacement = await c.start();
    await c.leaseIdle(executionId);
    await reconcile(replacement);
    await unknown(executionId);
    expect((await c.attempt(executionId)).nativeId).toBeNull();
    await c.observe("read-only-replacement", { nativeAdmissions: 1, admissionPosts: 1 });
    await c.work(replacement, executionId, true);
    const recoveredId = await c.knownId(executionId);
    await c.finishOrigin();
    await c.outcome(executionId, "success");
    await c.blocked(executionId);
    await c.observe("explicit-replay-receipt", {
      invariant:
        "Recovered native ID equals the original host-journal ID, frozen key/body unchanged, no second execution",
      recoveredId,
      nativeIdMatchesPhase: "accepted-receipt-rolled-back",
      nativeAdmissions: 1,
      admissionPosts: 2,
    });
  }, 120_000);

  it.each([
    "native_receipt_committed",
    "terminal_writing",
    "terminal_committed",
    "continuation_committed",
  ] as const)(
    "recovers the native %s crash with one receipt and atomic evidence/review custody",
    async (point) => {
      const c = await setup(`native-crash-${point}`);
      const original = await c.start({ seam: point });
      const executionId = await c.admit(original);
      await c.finishOrigin();
      await c.seam(original, point);
      await c.kill(original);
      const nativeId = (await c.attempt(executionId)).nativeId;
      expect(nativeId).toMatch(/^run_[a-f0-9]{32}$/);
      const outcomesAtCrash = await c.f.db.externalExecutionOutcome.count({
        where: { executionId },
      });
      const obligationsAtCrash = await c.f.db.externalExecutionObligation.count({
        where: { executionId },
      });
      expect(obligationsAtCrash).toBe(outcomesAtCrash);
      if (point === "terminal_writing") expect(outcomesAtCrash).toBe(0);
      if (point === "terminal_committed" || point === "continuation_committed")
        expect(outcomesAtCrash).toBe(1);
      await c.observe("crash-committed-state", {
        invariant: "Evidence and obligation commit atomically; receipt survives",
        point,
        nativeAdmissions: 1,
        admissionPosts: 1,
      });
      const replacement = await c.start();
      await c.leaseIdle(executionId);
      await reconcile(replacement);
      await c.outcome(executionId, "success");
      await c.blocked(executionId);
      await uniqueObligations(executionId);
      expect((await c.attempt(executionId)).nativeId).toBe(nativeId);
      expect(await c.f.db.externalExecutionOutcome.count({ where: { executionId } })).toBe(1);
      expect(await c.f.db.externalExecutionReviewRun.count({ where: { executionId } })).toBe(1);
      await c.observe("replacement-review-completed", {
        invariant: "Persisted native identity is inspected without another POST",
        originalNativeId: nativeId,
        nativeAdmissions: 1,
        admissionPosts: 1,
      });
    },
    120_000,
  );

  it("recovers a real lost admission reply with the original invocation and exact qualified replay", async () => {
    const c = await setup("native-transport-lost-admission-response");
    await c.hooks.setQualificationFault("lose_admission_response");
    const worker = await c.start();
    const executionId = await c.admit(worker, "lost-reply-invocation");
    await unknown(executionId);
    expect((await c.attempt(executionId)).nativeId).toBeNull();
    const repeated = await c.call(worker, "admit", {
      actor: c.f.a,
      toolCallId: "lost-reply-invocation",
      input: { request: c.request() },
    });
    expect(repeated).toMatchObject({ type: "admitted", executionId, replay: true });
    await c.work(worker, executionId);
    await c.observe("reply-lost-no-read-only-resend", { nativeAdmissions: 1, admissionPosts: 1 });
    await c.work(worker, executionId, true);
    const recoveredId = await c.knownId(executionId);
    await c.finishOrigin();
    await c.outcome(executionId, "success");
    await c.blocked(executionId);
    expect(await c.f.db.externalExecutionInvocation.count()).toBe(1);
    await c.observe("lost-reply-qualified-replay", {
      invariant: "Recovered ID equals original native journal ID, one native execution",
      recoveredId,
      nativeIdMatchesPhase: "reply-lost-no-read-only-resend",
      nativeAdmissions: 1,
      admissionPosts: 2,
    });
  }, 120_000);

  it("denies expired local replay authority before outbound without aging a native clock or database timestamp", async () => {
    const c = await setup("native-replay-expiry-local-window");
    await c.hooks.setQualificationFault("lose_admission_response");
    const worker = await c.start();
    const executionId = await c.admit(worker);
    await unknown(executionId);
    const execution = await c.f.db.externalExecution.findUniqueOrThrow({
      where: { id: executionId },
    });
    const binding = readStoredRequest(execution).binding!;
    expect(binding.replayWindowMs).toBe(1000);
    await abortableDelay(1100);
    expect(execution.deadline.getTime()).toBeGreaterThan(Date.now());
    expect(new Date(binding.expiresAt).getTime()).toBeGreaterThan(Date.now());
    await c.leaseIdle(executionId);
    const response = await c.call(worker, "recover_admission", {
      input: (await c.intent(executionId)).id,
    });
    expect(response).toMatchObject({ type: "error", kind: "FORBIDDEN" });
    expect((await c.attempt(executionId)).nativeId).toBeNull();
    await c.observe("replay-expired", {
      invariant: "Local replayWindowMs=1000 refuses replay before native network I/O",
      nativeAdmissions: 1,
      admissionPosts: 1,
    });
  }, 120_000);

  it("stops before admission with no native execution", async () => {
    const c = await setup("native-stop-before-admission");
    const worker = await c.start({ seam: "intent_committed" });
    worker.child.send({
      command: "admit",
      actor: c.f.a,
      toolCallId: "stop-before-admission",
      input: { request: c.request() },
    });
    const executionId = await c.seam(worker, "intent_committed");
    expect(
      (await c.call(worker, "stop_execution", { actor: c.f.a, input: executionId })).type,
    ).toBe("stop_requested");
    expect((await c.outcome(executionId, "cancel")).effectCertainty).toBe("none_verified");
    await c.finishOrigin();
    expect((await c.call(worker, "resume")).type).toBe("resumed");
    await reconcile(worker);
    await c.blocked(executionId);
    expect((await c.attempt(executionId)).sendStartedAt).toBeNull();
    await c.observe("stopped-without-admission", { nativeAdmissions: 0, admissionPosts: 0 });
  }, 120_000);

  it("maps actual active native cancellation without treating cancellation as rollback", async () => {
    const c = await setup("native-active-cancellation");
    const worker = await c.start();
    const executionId = await c.admit(
      worker,
      "active-stop",
      c.request("Return text after __hold__"),
    );
    const nativeId = await c.knownId(executionId);
    expect(
      (await c.call(worker, "stop_execution", { actor: c.f.a, input: executionId })).type,
    ).toBe("stop_requested");
    await c.finishOrigin();
    expect((await c.outcome(executionId, "cancel")).effectCertainty).toBe("unknown");
    await c.blocked(executionId);
    expect((await c.attempt(executionId)).nativeId).toBe(nativeId);
    await c.observe("native-cancelled-effects-unknown", { nativeAdmissions: 1, admissionPosts: 1 });
  }, 120_000);

  it("maps actual admitted provider failure to durable failure with unknown effects", async () => {
    const c = await setup("native-provider-failure");
    const worker = await c.start();
    const executionId = await c.admit(
      worker,
      "provider-failure",
      c.request("Return text with __fail__"),
    );
    await c.finishOrigin();
    expect((await c.outcome(executionId, "failure")).effectCertainty).toBe("unknown");
    await c.blocked(executionId);
    expect((await c.attempt(executionId)).nativeId).toMatch(/^run_[a-f0-9]{32}$/);
    await c.observe("native-provider-failure-reviewed", { nativeAdmissions: 1, admissionPosts: 1 });
  }, 120_000);

  it("retains unknown effects through deadline, observer outage and worker restart before bounded native reconciliation", async () => {
    const c = await setup("native-known-admission-observer-outage-deadline");
    const worker = await c.start();
    const executionId = await c.admit(
      worker,
      "observer-deadline",
      c.request("Return text after __hold__", 10_000),
    );
    const nativeId = await c.knownId(executionId);
    await c.hooks.setQualificationFault("status_unavailable");
    await c.finishOrigin();
    await c.wait(async () =>
      expect(
        (
          await c.f.db.externalExecution.findUniqueOrThrow({ where: { id: executionId } })
        ).deadline.getTime(),
      ).toBeLessThanOrEqual(Date.now()),
    );
    await reconcile(worker);
    await unknown(executionId);
    await c.blocked(executionId);
    const unknownVersion = (
      await c.f.db.externalExecution.findUniqueOrThrow({ where: { id: executionId } })
    ).outcomeVersion;
    await c.kill(worker);
    const replacement = await c.start();
    await reconcile(replacement);
    await unknown(executionId);
    expect((await c.attempt(executionId)).nativeId).toBe(nativeId);
    await c.observe("outage-survives-deadline-and-restart", {
      invariant: "Termination remains unverified and effects unknown",
      nativeAdmissions: 1,
      admissionPosts: 1,
    });
    await c.hooks.setQualificationFault("clear");
    await reconcile(replacement);
    await c.wait(async () => {
      const latest = await c.f.db.externalExecutionOutcome.findFirstOrThrow({
        where: { executionId },
        orderBy: { version: "desc" },
      });
      expect(latest.version).toBeGreaterThan(unknownVersion);
      expect(latest.outcome).not.toBe("unknown");
      expect(latest.effectCertainty).toBe("unknown");
    }, 80_000);
    await c.blocked(executionId);
    await uniqueObligations(executionId);
    expect((await c.attempt(executionId)).nativeId).toBe(nativeId);
    await c.observe("observer-restored-native-terminal-evidence", {
      originalNativeId: nativeId,
      nativeAdmissions: 1,
      admissionPosts: 1,
    });
  }, 180_000);

  it("denies wrong-attempt inspection/stop/result and cross-Space read before outbound", async () => {
    const c = await setup("native-scoped-authority-denials");
    await c.f.enable(c.f.b);
    const foreign = await c.f.admit({ actor: c.f.b });
    const foreignExecution = await c.f.db.externalExecution.findUniqueOrThrow({
      where: { id: foreign.executionId },
    });
    const foreignAttempt = await c.attempt(foreign.executionId);
    const worker = await c.start();
    const executionId = await c.admit(worker, "scope-bound-native");
    await c.knownId(executionId);
    await c.finishOrigin();
    await c.outcome(executionId, "success");
    await c.blocked(executionId);
    expect((await c.call(worker, "pause_jobs")).type).toBe("jobs_paused");
    await c.leaseIdle(executionId);
    const execution = await c.f.db.externalExecution.findUniqueOrThrow({
      where: { id: executionId },
    });
    const scope = {
      executionId,
      spaceId: execution.spaceId,
      requestDigest: execution.requestDigest,
    };
    const foreignScope = {
      executionId: foreign.executionId,
      spaceId: foreignExecution.spaceId,
      requestDigest: foreignExecution.requestDigest,
    };
    await c.observe("before-scoped-denials", { nativeAdmissions: 1, admissionPosts: 1 });
    for (const command of ["inspect_target", "stop_target"] as const) {
      expect(
        await c.call(worker, command, { targetId, attemptId: foreignAttempt.id, scope }),
      ).toMatchObject({ type: "error", kind: "FORBIDDEN" });
      expect(
        await c.call(worker, command, {
          targetId,
          attemptId: (await c.attempt(executionId)).id,
          scope: foreignScope,
        }),
      ).toMatchObject({ type: "error", kind: "FORBIDDEN" });
    }
    expect(await c.call(worker, "status", { actor: c.f.b, input: executionId })).toMatchObject({
      type: "error",
      kind: "NOT_FOUND",
    });
    const unassigned = await c.f.actorForBot(c.f.alternateBotId);
    const result = await c.call(worker, "status", { actor: unassigned, input: executionId });
    expect(result).toMatchObject({ type: "status", result: { restricted: true } });
    expect(result.result?.request).toBeUndefined();
    expect(result.result?.outcomes).toBeUndefined();
    await c.observe("after-scoped-denials", {
      invariant:
        "Denied operations add zero native GET/POST/stop requests relative to before-scoped-denials",
      nativeAdmissions: 1,
      admissionPosts: 1,
      outboundDelta: 0,
    });
  }, 120_000);

  it.each(["revoked", "generation-rotated"] as const)(
    "denies a %s grant after the send marker before native admission",
    async (change) => {
      const c = await setup(`native-grant-${change}-after-send-marker`);
      const worker = await c.start({ seam: "send_marked" });
      const executionId = await c.admit(worker);
      await c.seam(worker, "send_marked");
      await c.f.tenant(c.f.a, () => c.f.service.grant(c.f.a, c.f.a.botId, change !== "revoked"));
      expect((await c.call(worker, "resume")).type).toBe("resumed");
      await c.finishOrigin();
      await unknown(executionId);
      await c.blocked(executionId);
      expect((await c.attempt(executionId)).nativeId).toBeNull();
      await c.observe("grant-refused-before-native-network", {
        nativeAdmissions: 0,
        admissionPosts: 0,
      });
    },
    120_000,
  );

  it("rejects a validly shaped unsupported required capability before native dispatch", async () => {
    const c = await setup("native-unsupported-required-capability");
    const worker = await c.start();
    const result = await c.call(worker, "admit", {
      actor: c.f.a,
      toolCallId: "unsupported-hard-deadline",
      input: { request: { ...c.request(), requiredCapabilities: ["hard-deadline"] } },
    });
    expect(result).toMatchObject({ type: "error", kind: "BAD_REQUEST" });
    expect(await c.f.db.externalExecution.count()).toBe(0);
    expect(await c.f.db.externalExecutionAttempt.count()).toBe(0);
    await c.observe("unsupported-capability-before-dispatch", {
      nativeAdmissions: 0,
      admissionPosts: 0,
    });
  }, 120_000);

  it("keeps a failed ordinary native review actionable and unknown across restart, duplicate observations and reassignment", async () => {
    const c = await setup("native-failed-review-restart-reassignment");
    await c.f.tenant(c.f.a, () =>
      c.f.service.configure(c.f.a, { enabled: true, maxReviewRuns: 1 }),
    );
    const worker = await c.start({ reviewMode: "fail" });
    const executionId = await c.admit(worker);
    await c.finishOrigin();
    expect((await c.outcome(executionId, "success")).effectCertainty).toBe("unknown");
    await c.wait(async () => {
      expect(
        (await c.f.db.externalExecutionObligation.findFirstOrThrow({ where: { executionId } }))
          .state,
      ).toBe("blocked");
      expect(
        (
          await c.f.db.externalExecutionAction.findFirstOrThrow({
            where: { executionId, state: "blocked" },
          })
        ).ownerUserId,
      ).toBe(c.f.a.userId);
    }, 90_000);
    const failedReview = await c.f.db.externalExecutionReviewRun.findFirstOrThrow({
      where: { executionId },
    });
    expect((await c.f.db.run.findUniqueOrThrow({ where: { id: failedReview.runId } })).status).toBe(
      "failed",
    );
    expect(await c.f.db.externalExecutionDecision.count({ where: { executionId } })).toBe(0);
    await c.observe("ordinary-review-failed-with-owned-block", {
      nativeAdmissions: 1,
      admissionPosts: 1,
    });
    await c.kill(worker);
    const replacement = await c.start();
    await reconcile(replacement);
    await c.work(replacement, executionId);
    await c.work(replacement, executionId);
    expect(await c.f.db.externalExecutionReviewRun.count({ where: { executionId } })).toBe(1);
    await uniqueObligations(executionId);
    await c.f.tenant(c.f.a, () =>
      c.f.service.reassign(
        { spaceId: c.f.a.spaceId, userId: c.f.a.userId },
        executionId,
        c.f.alternateBotId,
      ),
    );
    await c.blocked(executionId, c.f.alternateBotId);
    expect(
      await c.f.db.externalExecutionDecision.count({
        where: { executionId, kind: { in: ["accept", "retry"] } },
      }),
    ).toBe(0);
    expect(
      (
        await c.f.db.externalExecutionOutcome.findFirstOrThrow({
          where: { executionId },
          orderBy: { version: "desc" },
        })
      ).effectCertainty,
    ).toBe("unknown");
    await uniqueObligations(executionId);
    await c.observe("reassigned-review-blocks-unresolved-effects", {
      invariant:
        "Unknown effects are never accepted/retried; one obligation per evidence version survives recovery",
      nativeAdmissions: 1,
      admissionPosts: 1,
    });
  }, 180_000);
});
