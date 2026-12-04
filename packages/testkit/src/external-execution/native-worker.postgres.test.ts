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
} from "@rakazo/adapters/external-execution-test-support";
import { afterEach, describe, expect, it, vi } from "vitest";

// The controller supplies a trusted target module backed by its isolated real gateway and host
// boundary. No native runtime is started, simulated or implicitly enabled by this test.
const targetsModule = process.env.EXTERNAL_EXECUTION_TEST_TARGETS_MODULE;
const targetId = process.env.EXTERNAL_EXECUTION_TEST_TARGET_ID;
const describeNative = postgresAvailable && targetsModule && targetId ? describe : describe.skip;
describeNative("native external execution through the actual bot and Graphile worker", () => {
  let f: Awaited<ReturnType<typeof externalDatabaseFixture>>;
  let child: ChildProcess | undefined;
  let root: string | undefined;
  afterEach(async () => {
    if (child && child.exitCode === null && child.signalCode === null) {
      const exited = once(child, "exit");
      child.kill("SIGKILL");
      await exited;
    }
    await f?.close();
    if (root) await rm(root, { recursive: true, force: true });
  });
  it("ends the originating turn, persists the native result and has the accountable bot explicitly block unresolved effects", async () => {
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
    let output = "";
    child.stdout?.on("data", (chunk) => {
      output = (output + String(chunk)).slice(-12000);
    });
    child.stderr?.on("data", (chunk) => {
      output = (output + String(chunk)).slice(-12000);
    });
    await vi.waitFor(
      () => {
        if (child!.exitCode !== null) throw new Error(`Native test worker exited: ${output}`);
        expect(messages.some((message) => message.type === "ready")).toBe(true);
      },
      { timeout: 30_000, interval: 25 },
    );
    await f.tenant(f.a, () =>
      f.jobs.enqueue({ name: "run.continue", payload: { runId: f.a.runId } }),
    );
    await vi.waitFor(
      async () =>
        expect((await f.db.run.findUniqueOrThrow({ where: { id: f.a.runId } })).status).toBe(
          "completed",
        ),
      { timeout: 30_000, interval: 25 },
    );
    const execution = await f.db.externalExecution.findFirstOrThrow();
    // The isolated provider must hold completion long enough to observe this invariant.
    expect(execution.outcomeVersion).toBe(0);
    await vi.waitFor(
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
