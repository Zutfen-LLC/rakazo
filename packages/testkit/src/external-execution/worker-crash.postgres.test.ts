import type { ChildProcess } from "node:child_process";
import { fork } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { ExternalSeam } from "@rakazo/adapters/external-execution-test-support";
import {
  externalDatabaseFixture,
  externalIntentJob,
  postgresAvailable,
} from "@rakazo/adapters/external-execution-test-support";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const describePostgres = postgresAvailable ? describe : describe.skip;
describePostgres("external execution real Graphile worker crash recovery", () => {
  let f: Awaited<ReturnType<typeof externalDatabaseFixture>>;
  let root = "";
  const children: ChildProcess[] = [];
  const messages: Array<{
    type: string;
    point?: string;
    runId?: string;
    names?: string[];
    executionId?: string;
  }> = [];
  beforeEach(async () => {
    f = await externalDatabaseFixture();
    await f.enable();
    root = await mkdtemp(path.join(tmpdir(), "ea-worker-"));
    messages.length = 0;
  });
  afterEach(async () => {
    for (const child of children.splice(0)) {
      if (child.exitCode === null && child.signalCode === null) {
        const exited = once(child, "exit");
        child.kill("SIGKILL");
        await exited;
      }
    }
    await f?.close();
    if (root) await rm(root, { recursive: true, force: true });
  });
  async function start(
    options: {
      seam?: ExternalSeam;
      executionId?: string;
      nativeRunId?: string;
      reviewMode?: "accept" | "finish" | "fail";
      initialDecision?: "retry" | "redirect" | "request_review" | "block";
      targetBotId?: string;
    } = {},
  ) {
    const child = fork(
      fileURLToPath(new URL("./worker.test-support.ts", import.meta.url)),
      [JSON.stringify({ dataDir: path.join(root, String(children.length)), ...options })],
      {
        execPath: process.execPath,
        execArgv: ["--import", "tsx"],
        env: {
          ...process.env,
          WAKEUP_DRIVER: "graphile",
          AGENT_RUNTIME: "scripted",
          RAKAZO_LIVE_MODEL_CATALOG: "off",
        },
        stdio: ["ignore", "pipe", "pipe", "ipc"],
      },
    );
    children.push(child);
    const local: typeof messages = [];
    let output = "";
    child.stdout?.on("data", (chunk) => {
      output = (output + String(chunk)).slice(-12000);
    });
    child.stderr?.on("data", (chunk) => {
      output = (output + String(chunk)).slice(-12000);
    });
    child.on("message", (message) => {
      const parsed = message as (typeof messages)[number];
      local.push(parsed);
      messages.push(parsed);
    });
    await vi.waitFor(
      () => {
        if (child.exitCode !== null) throw new Error(`Worker exited: ${output}`);
        expect(local.some((m) => m.type === "ready")).toBe(true);
      },
      { timeout: 30_000, interval: 25 },
    );
    return { child, local };
  }
  async function kill(child: ChildProcess) {
    const exited = once(child, "exit");
    child.kill("SIGKILL");
    await exited;
  }
  async function settle(executionId: string) {
    await vi.waitFor(
      async () => {
        const obligation = await f.db.externalExecutionObligation.findFirst({
          where: { executionId },
        });
        expect(obligation?.state).toBe("decided");
        const decision = await f.db.externalExecutionDecision.findFirst({ where: { executionId } });
        expect(decision?.kind).toBe("accept");
      },
      { timeout: 30_000, interval: 50 },
    );
    const decision = await f.db.externalExecutionDecision.findFirstOrThrow({
      where: { executionId },
    });
    const review = await f.db.externalExecutionReviewRun.findUniqueOrThrow({
      where: { runId: decision.runId },
    });
    await vi.waitFor(
      async () =>
        expect((await f.db.run.findUniqueOrThrow({ where: { id: review.runId } })).status).toBe(
          "completed",
        ),
      { timeout: 10_000, interval: 25 },
    );
  }

  it("runs native tool admission through Graphile and an ordinary leased bot continuation", async () => {
    await f.db.run.update({
      where: { id: f.a.runId },
      data: { status: "queued", leaseOwner: null, leaseExpiresAt: null },
    });
    const worker = await start({ nativeRunId: f.a.runId });
    await f.tenant(f.a, () =>
      f.jobs.enqueue({ name: "run.continue", payload: { runId: f.a.runId } }),
    );
    await vi.waitFor(async () => expect(await f.db.externalExecution.count()).toBe(1), {
      timeout: 30_000,
      interval: 25,
    });
    const execution = await f.db.externalExecution.findFirstOrThrow();
    await settle(execution.id);
    expect(worker.local.find((m) => m.type === "native_tools")?.names).toContain(
      "delegate_external_execution",
    );
    expect(await f.db.externalExecutionFixtureReceipt.count()).toBe(1);
    expect(await f.db.externalExecutionInvocation.count()).toBe(1);
    expect(
      await f.db.attempt.count({
        where: {
          runId: {
            in: [f.a.runId, (await f.db.externalExecutionReviewRun.findFirstOrThrow()).runId],
          },
        },
      }),
    ).toBe(2);
  });

  it.each([
    "fixture_accepted",
    "terminal_writing",
    "terminal_committed",
    "continuation_writing",
    "continuation_committed",
    "pre_wake",
  ] as const)(
    "survives SIGKILL at %s without duplicate fixture submission or lost review",
    async (seam) => {
      const receipt = await f.admit();
      // The initiating native run has ended; external work does not keep that model session open.
      await f.db.run.update({
        where: { id: f.a.runId },
        data: { status: "completed", leaseOwner: null, leaseExpiresAt: null },
      });
      const worker = await start({ seam, executionId: receipt.executionId });
      await f.jobs.enqueue(externalIntentJob(receipt.intentId!));
      await vi.waitFor(
        () => expect(worker.local.some((m) => m.type === "seam" && m.point === seam)).toBe(true),
        { timeout: 30_000, interval: 25 },
      );
      await kill(worker.child);
      const successor = await start();
      successor.child.send({ command: "reconcile" });
      await settle(receipt.executionId);
      expect(
        messages.filter((m) => m.type === "submit" && m.executionId === receipt.executionId),
      ).toHaveLength(1);
      expect(await f.db.externalExecutionFixtureReceipt.count()).toBe(1);
      expect(await f.db.externalExecutionOutcome.count()).toBe(1);
      expect(await f.db.externalExecutionObligation.count()).toBe(1);
      expect(await f.db.externalExecutionReviewRun.count()).toBe(1);
    },
  );

  it("recovers a committed intent after the admitting process is killed before dispatch", async () => {
    const worker = await start({ seam: "intent_committed" });
    worker.child.send({
      command: "admit",
      actor: f.a,
      toolCallId: "crash-before-nudge",
      input: {
        request: {
          target: "deterministic-fixture",
          objective: "Durable intent",
          acceptanceChecks: ["Recovered"],
        },
      },
    });
    await vi.waitFor(
      () =>
        expect(worker.local.some((m) => m.type === "seam" && m.point === "intent_committed")).toBe(
          true,
        ),
      { timeout: 20_000, interval: 25 },
    );
    const executionId = worker.local.find((m) => m.type === "seam")!.executionId!;
    await kill(worker.child);
    await f.db.run.update({
      where: { id: f.a.runId },
      data: { status: "completed", leaseOwner: null },
    });
    const recovered = await start();
    recovered.child.send({ command: "reconcile" });
    await settle(executionId);
    expect(await f.db.externalExecutionFixtureReceipt.count()).toBe(1);
  });

  it("keeps an inspect-only unknown disposition after SIGKILL between send marker and I/O", async () => {
    const receipt = await f.admit();
    await f.db.run.update({
      where: { id: f.a.runId },
      data: { status: "completed", leaseOwner: null },
    });
    const worker = await start({ seam: "send_marked", executionId: receipt.executionId });
    await f.jobs.enqueue(externalIntentJob(receipt.intentId!));
    await vi.waitFor(() => expect(worker.local.some((m) => m.type === "seam")).toBe(true), {
      timeout: 20_000,
      interval: 25,
    });
    await kill(worker.child);
    const recovered = await start({ reviewMode: "finish" });
    recovered.child.send({ command: "reconcile" });
    await vi.waitFor(
      async () =>
        expect(
          (await f.db.externalExecution.findUniqueOrThrow({ where: { id: receipt.executionId } }))
            .state,
        ).toBe("outcome_unknown"),
      { timeout: 20_000, interval: 25 },
    );
    expect(await f.db.externalExecutionFixtureReceipt.count()).toBe(0);
    expect(messages.filter((m) => m.type === "submit")).toHaveLength(0);
    expect(await f.db.externalExecutionObligation.count()).toBe(1);
    expect(await f.db.externalExecutionDecision.count()).toBe(0);
  });
  it("queues a continuation behind a busy native thread and survives cancellation of the initiating run", async () => {
    const receipt = await f.admit();
    const worker = await start();
    await f.jobs.enqueue(externalIntentJob(receipt.intentId!));
    await vi.waitFor(async () => expect(await f.db.externalExecutionReviewRun.count()).toBe(1), {
      timeout: 20_000,
      interval: 25,
    });
    const mapping = await f.db.externalExecutionReviewRun.findFirstOrThrow();
    expect((await f.db.run.findUniqueOrThrow({ where: { id: mapping.runId } })).status).toBe(
      "queued",
    );
    expect(await f.db.attempt.count({ where: { runId: mapping.runId } })).toBe(0);
    expect((await f.db.externalExecutionObligation.findFirstOrThrow()).state).toBe("open");
    await f.db.run.update({
      where: { id: f.a.runId },
      data: { status: "cancelled", leaseOwner: null, leaseExpiresAt: null },
    });
    worker.child.send({ command: "reconcile" });
    await settle(receipt.executionId);
  });

  it("reassigns between continuation commit and wake without starting the stale bot", async () => {
    const board = await f.db.board.create({ data: { spaceId: f.a.spaceId } });
    const ticket = await f.db.ticket.create({
      data: {
        spaceId: f.a.spaceId,
        boardId: board.id,
        number: 1,
        title: "Fixture",
        assigneeBotId: f.a.botId,
      },
    });
    const receipt = await f.admit({ ticketId: ticket.id });
    await f.db.run.update({
      where: { id: f.a.runId },
      data: { status: "completed", leaseOwner: null, leaseExpiresAt: null },
    });
    const worker = await start({ seam: "pre_wake", executionId: receipt.executionId });
    await f.jobs.enqueue(externalIntentJob(receipt.intentId!));
    await vi.waitFor(
      () =>
        expect(worker.local.some((m) => m.type === "seam" && m.point === "pre_wake")).toBe(true),
      { timeout: 20_000, interval: 25 },
    );
    const old = await f.db.externalExecutionReviewRun.findFirstOrThrow();
    await f.db.ticket.update({
      where: { id: ticket.id },
      data: { assigneeBotId: f.alternateBotId },
    });
    worker.child.send({ command: "resume" });
    await vi.waitFor(
      async () =>
        expect((await f.db.run.findUniqueOrThrow({ where: { id: old.runId } })).status).toBe(
          "cancelled",
        ),
      { timeout: 20_000, interval: 25 },
    );
    // A second worker has no paused test seam and uses the same production reconciliation path.
    const recovered = await start();
    recovered.child.send({ command: "reconcile" });
    await settle(receipt.executionId);
    expect(worker.local.some((m) => m.type === "review_started" && m.runId === old.runId)).toBe(
      false,
    );
    expect((await f.db.externalExecutionDecision.findFirstOrThrow()).botId).toBe(f.alternateBotId);
  });
  it.each(["retry", "redirect", "request_review"] as const)(
    "runs a native %s decision and its durable successor through the ordinary lifecycle",
    async (kind) => {
      const receipt = await f.admit();
      await f.db.run.update({
        where: { id: f.a.runId },
        data: { status: "completed", leaseOwner: null, leaseExpiresAt: null },
      });
      await start({ initialDecision: kind, targetBotId: f.alternateBotId });
      await f.jobs.enqueue(externalIntentJob(receipt.intentId!));
      await vi.waitFor(
        async () => {
          expect(await f.db.externalExecutionDecision.count()).toBe(2);
          expect((await f.db.externalExecutionAction.findFirstOrThrow()).state).toBe("advanced");
        },
        { timeout: 30_000, interval: 25 },
      );
      const decisions = await f.db.externalExecutionDecision.findMany({
        orderBy: { createdAt: "asc" },
      });
      expect(decisions.map((decision) => decision.kind)).toEqual([kind, "accept"]);
      expect(await f.db.externalExecutionFixtureReceipt.count()).toBe(kind === "retry" ? 2 : 1);
      for (const decision of decisions)
        await vi.waitFor(
          async () =>
            expect(
              (await f.db.run.findUniqueOrThrow({ where: { id: decision.runId } })).status,
            ).toBe("completed"),
          { timeout: 10_000, interval: 25 },
        );
    },
  );

  it("retains an authorized blocked action when real native review runs fail", async () => {
    const receipt = await f.admit();
    await f.db.run.update({
      where: { id: f.a.runId },
      data: { status: "completed", leaseOwner: null, leaseExpiresAt: null },
    });
    await start({ reviewMode: "fail" });
    await f.jobs.enqueue(externalIntentJob(receipt.intentId!));
    await vi.waitFor(
      async () => {
        expect((await f.db.externalExecutionObligation.findFirstOrThrow()).state).toBe("blocked");
        expect(
          (await f.db.externalExecutionAction.findFirstOrThrow({ where: { state: "blocked" } }))
            .ownerUserId,
        ).toBe(f.a.userId);
      },
      { timeout: 110_000, interval: 50 },
    );
    const reviews = await f.db.externalExecutionReviewRun.findMany();
    expect(reviews).toHaveLength(3);
    expect(
      await f.db.run.count({
        where: { id: { in: reviews.map((review) => review.runId) }, status: "failed" },
      }),
    ).toBe(3);
    expect(await f.db.externalExecutionDecision.count()).toBe(0);
  }, 120_000);
  it("keeps a native block through reconciliation and resumes only after authorized reassignment", async () => {
    const receipt = await f.admit();
    await f.db.run.update({
      where: { id: f.a.runId },
      data: { status: "completed", leaseOwner: null, leaseExpiresAt: null },
    });
    const worker = await start({ initialDecision: "block" });
    await f.jobs.enqueue(externalIntentJob(receipt.intentId!));
    await vi.waitFor(
      async () => {
        expect((await f.db.externalExecutionObligation.findFirstOrThrow()).state).toBe("blocked");
        const decision = await f.db.externalExecutionDecision.findFirstOrThrow();
        expect(decision.kind).toBe("block");
        expect((await f.db.run.findUniqueOrThrow({ where: { id: decision.runId } })).status).toBe(
          "completed",
        );
      },
      { timeout: 30_000, interval: 25 },
    );
    worker.child.send({ command: "reconcile" });
    await vi.waitFor(
      () => expect(worker.local.some((message) => message.type === "reconciled")).toBe(true),
      { timeout: 10_000, interval: 25 },
    );
    expect(await f.db.externalExecutionReviewRun.count()).toBe(1);
    expect((await f.db.externalExecutionObligation.findFirstOrThrow()).state).toBe("blocked");
    await f.tenant(f.a, () =>
      f.service.reassign(
        { spaceId: f.a.spaceId, userId: f.a.userId },
        receipt.executionId,
        f.alternateBotId,
      ),
    );
    await vi.waitFor(
      async () => {
        expect((await f.db.externalExecutionObligation.findFirstOrThrow()).state).toBe("decided");
        const decisions = await f.db.externalExecutionDecision.findMany({
          orderBy: { createdAt: "asc" },
        });
        expect(decisions.map((decision) => decision.kind)).toEqual(["block", "accept"]);
        expect(
          (await f.db.run.findUniqueOrThrow({ where: { id: decisions[1]!.runId } })).status,
        ).toBe("completed");
      },
      { timeout: 30_000, interval: 25 },
    );
    expect(await f.db.externalExecutionFixtureReceipt.count()).toBe(1);
  });
});
