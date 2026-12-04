import type { ChildProcess } from "node:child_process";
import { fork } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { ExternalSeam } from "@rakazo/adapters/external-execution-test-support";
import {
  externalDatabaseFixture,
  postgresAvailable,
  readStoredRequest,
} from "@rakazo/adapters/external-execution-test-support";
import { deadlineSignal, retry, withAbort } from "@rakazo/core";
import { redactSensitiveText } from "@rakazo/logging";
import { expect, vi } from "vitest";

export type QualificationHooks = {
  prepareQualificationCase(caseId: string): Promise<void>;
  setQualificationFault(
    fault: "clear" | "lose_admission_response" | "status_unavailable",
  ): Promise<void>;
  recordQualificationEvidence(caseId: string, observation: Record<string, unknown>): Promise<void>;
  cleanupQualificationCase(): Promise<void>;
};
export const targetsModule = process.env.EXTERNAL_EXECUTION_TEST_TARGETS_MODULE;
export const targetId = process.env.EXTERNAL_EXECUTION_TEST_TARGET_ID;
const configured: Partial<QualificationHooks> | undefined =
  postgresAvailable && targetsModule && targetId
    ? await import(pathToFileURL(targetsModule).href)
    : undefined;
export const qualificationHooks =
  configured &&
  typeof configured.prepareQualificationCase === "function" &&
  typeof configured.setQualificationFault === "function" &&
  typeof configured.recordQualificationEvidence === "function" &&
  typeof configured.cleanupQualificationCase === "function"
    ? (configured as QualificationHooks)
    : undefined;

export type WorkerMessage = {
  type: string;
  requestId?: string;
  executionId?: string;
  attemptId?: string;
  point?: ExternalSeam;
  runId?: string;
  error?: string;
  kind?: string;
  code?: string;
  retryable?: boolean;
  delayMs?: number;
  replay?: boolean;
  result?: { restricted?: boolean; request?: unknown; outcomes?: unknown };
};
export type WorkerOptions = {
  seam?: ExternalSeam;
  reviewMode?: "fail";
};
export type Worker = {
  child: ChildProcess;
  messages: WorkerMessage[];
  expectedExit: boolean;
  output: string;
  spawnError?: Error;
};

// The lease must outlive the bounded native admission transport and receipt transaction.
const QUALIFICATION_LEASE_MS = 10_000;
class QualificationLeaseBusy extends Error {}

export async function nativeQualificationCase(caseId: string) {
  if (!qualificationHooks || !targetsModule || !targetId)
    throw new Error("Native qualification hooks unavailable");
  const hooks = qualificationHooks;
  let f: Awaited<ReturnType<typeof externalDatabaseFixture>>;
  let root: string;
  try {
    // Capsule preparation must finish before any native admission transaction can begin.
    await hooks.prepareQualificationCase(caseId);
    await hooks.setQualificationFault("clear");
    f = await externalDatabaseFixture();
    await f.enable();
    root = await mkdtemp(path.join(tmpdir(), "native-qualification-"));
  } catch (error) {
    try {
      if (f!) await f.close();
    } finally {
      await hooks.cleanupQualificationCase();
    }
    throw error;
  }
  const workers: Worker[] = [];
  const setup: string[] = [];
  const commands: Array<{ command: string; requestId: string }> = [];
  function assertWorkers() {
    for (const worker of workers) {
      if (worker.spawnError) throw worker.spawnError;
      if (
        !worker.expectedExit &&
        (worker.child.exitCode !== null || worker.child.signalCode !== null)
      )
        throw new Error(`Qualification worker exited unexpectedly: ${worker.output}`);
    }
  }
  async function wait(check: () => unknown | Promise<unknown>, timeout = 30_000) {
    await vi.waitFor(
      async () => {
        assertWorkers();
        await check();
      },
      { timeout, interval: 50 },
    );
  }
  async function start(options: WorkerOptions = {}) {
    const child = fork(
      fileURLToPath(new URL("./worker.test-support.ts", import.meta.url)),
      [
        JSON.stringify({
          dataDir: path.join(root, String(workers.length)),
          targetsModule,
          leaseMs: QUALIFICATION_LEASE_MS,
          ...options,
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
    const worker: Worker = { child, messages: [], expectedExit: false, output: "" };
    workers.push(worker);
    child.on("error", (error) => {
      worker.spawnError = new Error(redactSensitiveText(error.message));
    });
    child.on("message", (message) => worker.messages.push(message as WorkerMessage));
    const capture = (chunk: Buffer) => {
      worker.output = (worker.output + redactSensitiveText(String(chunk))).slice(-12000);
    };
    child.stdout?.on("data", capture);
    child.stderr?.on("data", capture);
    await wait(() =>
      expect(worker.messages.some((message) => message.type === "ready")).toBe(true),
    );
    return worker;
  }
  async function call(
    worker: Worker,
    command: string,
    fields: Record<string, unknown> = {},
    timeout = 30_000,
  ) {
    assertWorkers();
    const requestId = randomUUID();
    commands.push({ command, requestId });
    worker.child.send({ command, requestId, ...fields });
    await wait(
      () => expect(worker.messages.some((message) => message.requestId === requestId)).toBe(true),
      timeout,
    );
    return worker.messages.find((message) => message.requestId === requestId)!;
  }
  async function kill(worker: Worker) {
    assertWorkers();
    worker.expectedExit = true;
    if (worker.child.exitCode !== null || worker.child.signalCode !== null) return;
    const exited = once(worker.child, "exit");
    worker.child.kill("SIGKILL");
    await withAbort(exited, deadlineSignal(10_000));
  }
  async function seam(worker: Worker, point: ExternalSeam) {
    await wait(() =>
      expect(
        worker.messages.some((message) => message.type === "seam" && message.point === point),
      ).toBe(true),
    );
    return worker.messages.find((message) => message.type === "seam" && message.point === point)!
      .executionId!;
  }
  async function attempt(executionId: string) {
    return f.db.externalExecutionAttempt.findUniqueOrThrow({ where: { executionId } });
  }
  async function intent(executionId: string) {
    return f.db.externalExecutionIntent.findUniqueOrThrow({
      where: { correlation: `dispatch:${executionId}` },
    });
  }
  async function leaseIdle(executionId: string) {
    await wait(async () => {
      const lease = await f.db.lease.findUnique({
        where: { key: `external-execution:${executionId}` },
      });
      expect(!lease || lease.expiresAt.getTime() <= Date.now()).toBe(true);
    });
  }
  async function work(worker: Worker, executionId: string, recover = false) {
    return retry(
      async () => {
        await leaseIdle(executionId);
        const reply = await call(worker, recover ? "recover_admission" : "work", {
          input: (await intent(executionId)).id,
        });
        // A backup job can take the lease between the read and IPC. Retry only that refusal,
        // never an ambiguous native admission or a completed replay operation.
        if (reply.type === "error" && reply.retryable && reply.delayMs === QUALIFICATION_LEASE_MS)
          throw new QualificationLeaseBusy();
        if (reply.type === "error" && !reply.retryable)
          throw new Error(`Qualification dispatch refused: ${reply.kind ?? reply.error}`);
        return reply;
      },
      {
        attempts: 4,
        delayMs: 50,
        retryable: (error) => error instanceof QualificationLeaseBusy,
        signal: deadlineSignal(30_000),
      },
    );
  }
  function request(
    objective = "Return a bounded text-only qualification result",
    maxDurationMs = 60_000,
  ) {
    return {
      target: "native-runs",
      targetId,
      objective,
      acceptanceChecks: ["Return a terminal text result"],
      limits: { maxDurationMs },
    };
  }
  async function admit(
    worker: Worker,
    toolCallId = "native-matrix-call",
    value: unknown = request(),
  ) {
    const reply = await call(worker, "admit", {
      actor: f.a,
      toolCallId,
      input: { request: value },
    });
    expect(reply.type, reply.error).toBe("admitted");
    expect(reply.executionId).toBeTruthy();
    return reply.executionId!;
  }
  async function finishOrigin() {
    await f.db.run.update({
      where: { id: f.a.runId },
      data: { status: "completed", leaseOwner: null, leaseExpiresAt: null },
    });
    setup.push(
      "Originating fixture actor run marked completed by test setup; ordinary originating turn is covered by the positive native-worker test",
    );
  }
  async function knownId(executionId: string) {
    await wait(async () =>
      expect((await attempt(executionId)).nativeId).toMatch(/^run_[a-f0-9]{32}$/),
    );
    return (await attempt(executionId)).nativeId!;
  }
  async function outcome(executionId: string, expected: string) {
    await wait(
      async () =>
        expect(
          (
            await f.db.externalExecutionOutcome.findFirst({
              where: { executionId },
              orderBy: { version: "desc" },
            })
          )?.outcome,
        ).toBe(expected),
      80_000,
    );
    return f.db.externalExecutionOutcome.findFirstOrThrow({
      where: { executionId },
      orderBy: { version: "desc" },
    });
  }
  async function blocked(executionId: string, botId = f.a.botId) {
    await wait(async () => {
      const latest = await f.db.externalExecutionObligation.findFirstOrThrow({
        where: { executionId },
        orderBy: { version: "desc" },
      });
      expect(latest.state).toBe("blocked");
      const decision = await f.db.externalExecutionDecision.findFirstOrThrow({
        where: { obligationId: latest.id, botId, kind: "block" },
        orderBy: { createdAt: "desc" },
      });
      expect((await f.db.run.findUniqueOrThrow({ where: { id: decision.runId } })).status).toBe(
        "completed",
      );
    }, 90_000);
  }
  async function observe(phase: string, expected: Record<string, unknown> = {}) {
    const executions = await f.db.externalExecution.findMany({
      where: { spaceId: f.a.spaceId },
      orderBy: { createdAt: "asc" },
    });
    const observations = await Promise.all(
      executions.map(async (execution) => {
        const bound = readStoredRequest(execution).binding;
        const executionId = execution.id;
        const outcomes = await f.db.externalExecutionOutcome.findMany({
          where: { executionId },
          select: {
            id: true,
            version: true,
            sourceVersion: true,
            digest: true,
            outcome: true,
            effectCertainty: true,
          },
        });
        const obligations = await f.db.externalExecutionObligation.findMany({
          where: { executionId },
          select: {
            id: true,
            outcomeId: true,
            version: true,
            state: true,
            routingGeneration: true,
            activeSubjectKey: true,
          },
        });
        const decisions = await f.db.externalExecutionDecision.findMany({
          where: { executionId },
          select: {
            id: true,
            obligationId: true,
            outcomeVersion: true,
            routingGeneration: true,
            runId: true,
            botId: true,
            kind: true,
          },
        });
        const reviews = await f.db.externalExecutionReviewRun.findMany({ where: { executionId } });
        const runs = await f.db.run.findMany({
          where: { id: { in: reviews.map((review) => review.runId) } },
          select: { id: true, taskId: true, botId: true, status: true, trigger: true },
        });
        return {
          execution: {
            id: executionId,
            spaceId: execution.spaceId,
            originatingRunId: execution.originatingRunId,
            operationKey: execution.operationKey,
            state: execution.state,
            outcomeVersion: execution.outcomeVersion,
            requestDigest: execution.requestDigest,
            grantGeneration: execution.grantGeneration,
            deadline: execution.deadline,
          },
          binding: bound && {
            attemptId: bound.attemptId,
            idempotencyKey: bound.idempotencyKey,
            bodyDigest: bound.bodyDigest,
            targetId: bound.targetId,
            targetVersion: bound.targetVersion,
            workspaceId: bound.workspaceId,
            isolationId: bound.isolationId,
            replayWindowMs: bound.replayWindowMs,
          },
          originatingRun: await f.db.run.findUniqueOrThrow({
            where: { id: execution.originatingRunId },
            select: { id: true, taskId: true, status: true, trigger: true },
          }),
          invocations: await f.db.externalExecutionInvocation.findMany({
            where: { executionId },
            select: { id: true, runId: true, toolCallId: true, requestDigest: true },
          }),
          routing: await f.db.externalExecutionRouting.findUniqueOrThrow({
            where: { executionId },
          }),
          intents: await f.db.externalExecutionIntent.findMany({
            where: { executionId },
            select: { id: true, kind: true, state: true, correlation: true },
          }),
          attempt: await attempt(executionId),
          outcomes,
          obligations,
          decisions,
          reviews,
          runs,
          tasks: await f.db.task.findMany({
            where: { id: { in: runs.map((run) => run.taskId) } },
            select: { id: true, status: true },
          }),
          actions: await f.db.externalExecutionAction.findMany({
            where: { executionId },
            select: {
              id: true,
              obligationId: true,
              state: true,
              kind: true,
              ownerBotId: true,
              ownerUserId: true,
              routingGeneration: true,
            },
          }),
        };
      }),
    );
    await hooks.recordQualificationEvidence(
      caseId,
      JSON.parse(
        JSON.stringify(
          {
            phase,
            expected,
            policy: await f.db.externalExecutionPolicy.findUnique({
              where: { spaceId: f.a.spaceId },
            }),
            setup,
            observations,
            workerSubmits: workers.flatMap((worker) =>
              worker.messages.filter((message) => message.type === "submit"),
            ),
            workerReplies: workers.flatMap((worker) =>
              worker.messages
                .filter((message) => message.requestId !== undefined)
                .map(({ requestId, type, executionId, kind, code, retryable, delayMs }) => ({
                  requestId,
                  type,
                  executionId,
                  kind,
                  code,
                  retryable,
                  delayMs,
                })),
            ),
            commands,
            expectedWorkerExits: workers.map((worker) => ({
              expected: worker.expectedExit,
              exitCode: worker.child.exitCode,
              signal: worker.child.signalCode,
            })),
          },
          (_key, value) => (typeof value === "bigint" ? value.toString() : value),
        ),
      ) as Record<string, unknown>,
    );
  }
  async function close() {
    let unexpected: Error | undefined;
    try {
      assertWorkers();
    } catch (error) {
      unexpected = error as Error;
    }
    try {
      const reaped = await Promise.allSettled(
        workers.map(async (worker) => {
          if (worker.child.exitCode !== null || worker.child.signalCode !== null) {
            worker.expectedExit = true;
            return;
          }
          // All remaining children are owned by this case, including a SIGSTOPped stale worker.
          worker.expectedExit = true;
          const exited = once(worker.child, "exit");
          worker.child.kill("SIGKILL");
          await withAbort(exited, deadlineSignal(10_000));
        }),
      );
      const failed = reaped.find((result) => result.status === "rejected");
      if (failed?.status === "rejected")
        unexpected ??= new Error("An owned qualification worker could not be reaped", {
          cause: failed.reason,
        });
      await observe("cleanup-before-database-deletion");
    } finally {
      try {
        await f.close();
      } finally {
        try {
          await rm(root, { recursive: true, force: true });
        } finally {
          await hooks.cleanupQualificationCase();
        }
      }
    }
    if (unexpected) throw unexpected;
  }
  return {
    f,
    hooks,
    start,
    call,
    kill,
    seam,
    wait,
    attempt,
    intent,
    leaseIdle,
    work,
    request,
    admit,
    finishOrigin,
    knownId,
    outcome,
    blocked,
    observe,
    close,
    workers,
  };
}
export type NativeQualificationCase = Awaited<ReturnType<typeof nativeQualificationCase>>;
