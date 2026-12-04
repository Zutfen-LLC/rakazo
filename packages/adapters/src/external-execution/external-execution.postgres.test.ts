import { randomUUID } from "node:crypto";
import { RetryJobLaterError } from "@rakazo/adapter-kit";
import { approvalEffectKey } from "@rakazo/core/node/approval-effect-key";
import { deferred } from "@rakazo/core/test-async";
import { LeaseLostError, runAsSystem, withLease } from "@rakazo/db";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { RunContext } from "../runs/assembly/run-context.js";
import { applyTool } from "../runs/tools/run-tools.js";
import { withLockedExecution } from "./access.js";
import { admitExternalExecution } from "./admission.js";
import { decideExternalExecution } from "./decisions.js";
import { dispatchExternalIntent } from "./dispatch.js";
import { ObserverDisconnected, SubmissionReplyLost } from "./errors.js";
import { externalExecutionTools } from "./external-execution.tool-definition.js";
import { createDeterministicExecutor } from "./fixture.js";
import { createIntent } from "./intents.js";
import { recordOutcome } from "./outcomes.js";
import { externalDatabaseFixture, postgresAvailable } from "./postgres.test-support.js";
import { externalReviewCanClaim } from "./run-ownership.js";
import { readExternalExecution } from "./status.js";

const describePostgres = postgresAvailable ? describe : describe.skip;
describePostgres("durable external execution (PostgreSQL)", () => {
  let f: Awaited<ReturnType<typeof externalDatabaseFixture>>;
  beforeEach(async () => {
    f = await externalDatabaseFixture();
  });
  afterEach(async () => {
    await f?.close();
  });

  it("requires both an enabled Space policy and an explicit bot grant", async () => {
    await expect(f.admit()).rejects.toMatchObject({ code: "external_admission_disabled" });
    await f.tenant(f.a, () => f.service.configure(f.a, { enabled: true }));
    await expect(f.admit()).rejects.toMatchObject({ code: "external_admission_disabled" });
    expect(await f.db.externalExecution.count()).toBe(0);
  });

  it("binds exact tool replay to one immutable receipt and conflicts on changed arguments", async () => {
    await f.enable();
    const first = await f.admit({ toolCallId: "durable-call" });
    const replay = await f.admit({ toolCallId: "durable-call" });
    expect(replay.executionId).toBe(first.executionId);
    expect(replay.invocationId).toBe(first.invocationId);
    await expect(
      f.admit({ toolCallId: "durable-call", objective: "Changed" }),
    ).rejects.toMatchObject({ code: "external_invocation_conflict" });
    await f.dispatch(first.executionId);
    await f.dispatch(first.executionId);
    expect(await f.db.externalExecutionFixtureReceipt.count()).toBe(1);
    expect(await f.db.externalExecutionObligation.count()).toBe(1);
    expect(await f.db.externalExecutionIntent.count({ where: { kind: "review" } })).toBe(1);
  });

  it("returns an unresolved indistinguishable receipt while explicit repetitions get fresh identities", async () => {
    await f.enable();
    const first = await f.admit();
    const ambiguous = await f.admit();
    expect(ambiguous.executionId).toBe(first.executionId);
    await f.dispatch(first.executionId);
    const repeat = {
      executionId: first.executionId,
      outcomeVersion: 1,
      effectCertainty: "confirmed",
      reason: "Intentional second evaluation",
    };
    const second = await f.admit({ repeat });
    const third = await f.admit({ repeat });
    expect(new Set([first.invocationId, second.invocationId, third.invocationId]).size).toBe(3);
    await f.dispatch(second.executionId);
    await f.dispatch(third.executionId);
    expect(await f.db.externalExecutionFixtureReceipt.count()).toBe(3);
  });

  it("commits request, invocation, attempt, intent and backup job atomically", async () => {
    await f.enable();
    const jobs = new Proxy(f.jobs, {
      get(target, key) {
        if (key === "enqueueIn")
          return async () => {
            throw new Error("rollback admission");
          };
        const value = Reflect.get(target, key);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    const failing = { ...f.deps, jobs };
    await expect(f.admit({ dependencies: failing })).rejects.toThrow("rollback admission");
    expect(await f.db.externalExecution.count()).toBe(0);
    expect(await f.db.externalExecutionInvocation.count()).toBe(0);
    expect(await f.db.externalExecutionAttempt.count()).toBe(0);
    expect(await f.db.externalExecutionIntent.count()).toBe(0);
  });

  it("keeps a keyed backup after the attempt deadline and removes it after verified completion", async () => {
    await f.enable();
    const receipt = await f.admit();
    const execution = await f.db.externalExecution.findUniqueOrThrow({
      where: { id: receipt.executionId },
    });
    const key = `external.work:${receipt.intentId}`;
    const scheduled = await f.owner.pool.query<{ run_at: Date }>(
      "SELECT run_at FROM graphile_worker._private_jobs WHERE key = $1",
      [key],
    );
    expect(scheduled.rows).toHaveLength(1);
    expect(scheduled.rows[0]!.run_at.getTime()).toBeGreaterThanOrEqual(
      execution.deadline.getTime() + 5000,
    );
    await f.dispatch(receipt.executionId);
    expect(
      (
        await f.owner.pool.query("SELECT id FROM graphile_worker._private_jobs WHERE key = $1", [
          key,
        ])
      ).rows,
    ).toHaveLength(0);
  });

  it("fences concurrent claimants and rejects a resumed stale worker before send", async () => {
    await f.enable();
    const started = deferred();
    const resume = deferred();
    const receipt = await f.admit();
    const submit = vi.spyOn(f.deps.executor, "submit");
    const stale = f.dispatch(receipt.executionId, undefined, {
      seam: async (point) => {
        if (point === "send_marked") {
          started.resolve();
          await resume.promise;
        }
      },
    });
    const staleFailure = expect(stale).rejects.toBeInstanceOf(LeaseLostError);
    await started.promise;
    await expect(f.dispatch(receipt.executionId)).rejects.toMatchObject({ name: "LeaseHeldError" });
    await f.db
      .$executeRaw`UPDATE leases SET "expiresAt" = now() - interval '1 minute' WHERE key = ${`external-execution:${receipt.executionId}`}`;
    const recovered = await f.dispatch(receipt.executionId);
    expect(recovered).toMatchObject({ unresolved: true });
    resume.resolve();
    await staleFailure;
    expect(submit).not.toHaveBeenCalled();
    expect(await f.db.externalExecutionFixtureReceipt.count()).toBe(0);
    expect((await f.db.externalExecutionAttempt.findFirstOrThrow()).effectCertainty).toBe(
      "unknown",
    );
  });

  it("rejects a stale worker's commit after fixture admission and lets the new worker reconcile once", async () => {
    await f.enable();
    const receipt = await f.admit();
    const accepted = deferred();
    const release = deferred();
    const fixture = createDeterministicExecutor({
      prisma: f.app.prisma,
      seam: async (point) => {
        if (point === "fixture_accepted") {
          accepted.resolve();
          await release.promise;
        }
      },
    });
    const stale = f.dispatch(receipt.executionId, fixture);
    const refused = expect(stale).rejects.toBeInstanceOf(LeaseLostError);
    await accepted.promise;
    try {
      await f.db
        .$executeRaw`UPDATE leases SET "expiresAt" = now() - interval '1 minute' WHERE key = ${`external-execution:${receipt.executionId}`}`;
      await f.dispatch(receipt.executionId);
    } finally {
      release.resolve();
      await refused;
    }
    expect(await f.db.externalExecutionFixtureReceipt.count()).toBe(1);
    expect(await f.db.externalExecutionOutcome.count()).toBe(1);
    expect(
      (await f.db.externalExecution.findUniqueOrThrow({ where: { id: receipt.executionId } }))
        .outcomeVersion,
    ).toBe(1);
  });

  it("inspects after a lost submission reply without submitting again", async () => {
    await f.enable();
    const receipt = await f.admit();
    const fixture = createDeterministicExecutor({
      prisma: f.app.prisma,
      seam: async (point) => {
        if (point === "fixture_accepted") throw new SubmissionReplyLost();
      },
    });
    const submit = vi.spyOn(fixture, "submit");
    await f.dispatch(receipt.executionId, fixture);
    await f.dispatch(receipt.executionId, fixture);
    expect(submit).toHaveBeenCalledTimes(1);
    expect(await f.db.externalExecutionFixtureReceipt.count()).toBe(1);
    expect(
      (await f.db.externalExecution.findUniqueOrThrow({ where: { id: receipt.executionId } }))
        .state,
    ).toBe("succeeded");
  });

  it("keeps observer disconnect separate from unknown admission and preserves the committed marker", async () => {
    await f.enable();
    const receipt = await f.admit();
    const fixture = {
      ...f.deps.executor,
      inspect: async () => {
        throw new ObserverDisconnected();
      },
    };
    await expect(f.dispatch(receipt.executionId, fixture)).rejects.toBeInstanceOf(
      RetryJobLaterError,
    );
    expect(await f.db.externalExecutionOutcome.count()).toBe(0);
    expect(await f.db.externalExecutionFixtureReceipt.count()).toBe(1);
    expect(
      (await f.db.externalExecution.findUniqueOrThrow({ where: { id: receipt.executionId } }))
        .state,
    ).toBe("contact_lost");
    expect(
      (
        await f.db.externalExecutionAttempt.findUniqueOrThrow({
          where: { executionId: receipt.executionId },
        })
      ).effectCertainty,
    ).toBe("unknown");
    const submit = vi.spyOn(f.deps.executor, "submit");
    await f.dispatch(receipt.executionId);
    expect(submit).not.toHaveBeenCalled();
    expect(await f.db.externalExecutionObligation.count()).toBe(1);
  });

  it("preserves unknown effects on negative lookup and refuses accept, repeat and retry", async () => {
    await f.enable();
    const receipt = await f.admit();
    const unknown = {
      ...f.deps.executor,
      submit: async () => {
        throw new SubmissionReplyLost();
      },
      inspect: async () => null,
    };
    await f.dispatch(receipt.executionId, unknown);
    const review = (await f.review(receipt.executionId))!;
    for (const kind of ["accept", "retry"])
      await expect(
        f.tenant(review.actor, () =>
          decideExternalExecution(f.deps, review.actor, randomUUID(), { ...review.input, kind }),
        ),
      ).rejects.toMatchObject({ code: "external_effects_unresolved" });
    await expect(
      f.admit({
        repeat: {
          executionId: receipt.executionId,
          outcomeVersion: 1,
          effectCertainty: "none_verified",
          reason: "Repeat",
        },
      }),
    ).rejects.toMatchObject({ kind: "CONFLICT" });
    expect(await f.db.externalExecutionDecision.count()).toBe(0);
    expect(
      (await f.db.externalExecution.findUniqueOrThrow({ where: { id: receipt.executionId } }))
        .state,
    ).toBe("outcome_unknown");
  });

  it("rolls back evidence and obligation together and replays identical observations only once", async () => {
    await f.enable();
    const receipt = await f.admit();
    await expect(
      f.dispatch(receipt.executionId, undefined, {
        seam: async (point) => {
          if (point === "terminal_writing") throw new Error("rollback terminal");
        },
      }),
    ).rejects.toThrow("rollback terminal");
    expect(await f.db.externalExecutionOutcome.count()).toBe(0);
    expect(await f.db.externalExecutionObligation.count()).toBe(0);
    await f.dispatch(receipt.executionId);
    const execution = await f.db.externalExecution.findUniqueOrThrow({
      where: { id: receipt.executionId },
    });
    const attempt = await f.db.externalExecutionAttempt.findUniqueOrThrow({
      where: { executionId: receipt.executionId },
    });
    const observation = {
      outcome: "success" as const,
      effectCertainty: "confirmed" as const,
      summary: "Deterministic evaluation completed.",
      sourceVersion: "fixture-result:1",
    };
    await runAsSystem("test repeated observation", () =>
      f.app.prisma.$transaction((tx) => recordOutcome(f.deps, tx, execution, attempt, observation)),
    );
    await expect(
      runAsSystem("test conflicting observation", () =>
        f.app.prisma.$transaction((tx) =>
          recordOutcome(f.deps, tx, execution, attempt, { ...observation, summary: "Changed" }),
        ),
      ),
    ).rejects.toMatchObject({ code: "external_evidence_conflict" });
    expect(await f.db.externalExecutionObligation.count()).toBe(1);
  });

  it("amends unknown evidence with a new version and a new logical obligation", async () => {
    await f.enable();
    const receipt = await f.admit();
    await f.dispatch(receipt.executionId, {
      ...f.deps.executor,
      submit: async () => {
        throw new SubmissionReplyLost();
      },
      inspect: async () => null,
    });
    const oldReview = (await f.review(receipt.executionId))!;
    await f.tenant(oldReview.actor, () =>
      decideExternalExecution(f.deps, oldReview.actor, randomUUID(), {
        ...oldReview.input,
        kind: "block",
      }),
    );
    const inspected = {
      ...f.deps.executor,
      inspect: async () => ({
        outcome: "failure" as const,
        effectCertainty: "partial" as const,
        summary: "Verified partial result",
        sourceVersion: "late:1",
      }),
    };
    await f.dispatch(receipt.executionId, inspected);
    const obligations = await f.db.externalExecutionObligation.findMany({
      orderBy: { version: "asc" },
    });
    expect(obligations.map((o) => [o.version, o.state])).toEqual([
      [1, "superseded"],
      [2, "open"],
    ]);
    expect(await f.db.externalExecutionOutcome.count()).toBe(2);
    expect(await f.db.externalExecutionDecision.count()).toBe(1);
    expect(await f.db.externalExecutionAction.count({ where: { state: "blocked" } })).toBe(0);
  });

  it("does not discharge review on notification, run creation or run completion", async () => {
    await f.enable();
    const receipt = await f.admit();
    await f.dispatch(receipt.executionId);
    const review = (await f.review(receipt.executionId))!;
    expect((await f.db.externalExecutionObligation.findFirstOrThrow()).state).toBe("open");
    await f.db.run.update({ where: { id: review.actor.runId }, data: { status: "completed" } });
    const next = (await f.review(receipt.executionId))!;
    expect(next.actor.runId).not.toBe(review.actor.runId);
    expect((await f.db.externalExecutionObligation.findFirstOrThrow()).state).toBe("open");
  });

  it("bounds failed, cancelled and decisionless continuation runs with an authorized blocked action", async () => {
    await f.enable();
    const receipt = await f.admit();
    await f.dispatch(receipt.executionId);
    for (const status of ["failed", "cancelled", "completed"]) {
      const review = (await f.review(receipt.executionId))!;
      await f.db.run.update({ where: { id: review.actor.runId }, data: { status } });
    }
    expect(await f.review(receipt.executionId)).toBeNull();
    const action = await f.db.externalExecutionAction.findFirstOrThrow({
      where: { state: "blocked" },
    });
    expect(action.ownerUserId).toBe(f.a.userId);
    expect(action.restricted).toBe(false);
    expect((await f.db.externalExecutionObligation.findFirstOrThrow()).state).toBe("blocked");
  });

  it("makes a retry decision and its executable successor atomic and conflict checked", async () => {
    await f.enable();
    const receipt = await f.admit();
    await f.dispatch(receipt.executionId);
    const review = (await f.review(receipt.executionId))!;
    const value = { ...review.input, kind: "retry" };
    const call = () =>
      f.tenant(review.actor, () =>
        decideExternalExecution(f.deps, review.actor, "retry-decision", value),
      );
    await expect(
      f.tenant(review.actor, () =>
        decideExternalExecution(
          {
            ...f.deps,
            seam: async (point) => {
              if (point === "decision_writing") throw new Error("rollback decision");
            },
          },
          review.actor,
          "retry-decision",
          value,
        ),
      ),
    ).rejects.toThrow("rollback decision");
    expect(await f.db.externalExecutionDecision.count()).toBe(0);
    expect(await f.db.externalExecution.count()).toBe(1);
    const saved = await call();
    expect((await call()).decisionId).toBe(saved.decisionId);
    expect(await f.db.externalExecution.count()).toBe(2);
    expect(
      (await f.db.externalExecutionAction.findFirstOrThrow()).successorExecutionId,
    ).toBeTruthy();
    await expect(
      f.tenant(review.actor, () =>
        decideExternalExecution(f.deps, review.actor, "retry-decision", {
          ...value,
          kind: "accept",
        }),
      ),
    ).rejects.toMatchObject({ kind: "CONFLICT" });
  });

  it.each(["redirect", "request_review"] as const)(
    "advances a %s decision to a uniquely correlated ordinary successor run",
    async (kind) => {
      await f.enable();
      const receipt = await f.admit();
      await f.dispatch(receipt.executionId);
      const review = (await f.review(receipt.executionId))!;
      const saved = await f.tenant(review.actor, () =>
        decideExternalExecution(f.deps, review.actor, randomUUID(), {
          ...review.input,
          kind,
          targetBotId: f.alternateBotId,
        }),
      );
      const successor = (await f.review(receipt.executionId, saved.actionId))!;
      expect(successor.actor.botId).toBe(f.alternateBotId);
      expect(
        (await f.db.run.findUniqueOrThrow({ where: { id: successor.actor.runId } })).trigger,
      ).toBe("external_review");
      await f.tenant(successor.actor, () =>
        decideExternalExecution(f.deps, successor.actor, randomUUID(), {
          ...successor.input,
          kind: "accept",
        }),
      );
      expect(
        (await f.db.externalExecutionAction.findUniqueOrThrow({ where: { id: saved.actionId } }))
          .state,
      ).toBe("advanced");
    },
  );

  it("refuses a stale ticket owner and refuses its queued continuation at the actual claim seam", async () => {
    await f.enable();
    const board = await f.db.board.create({
      data: { spaceId: f.a.spaceId, name: "Fixture", ticketPrefix: "FIX" },
    });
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
    await f.dispatch(receipt.executionId);
    const review = (await f.review(receipt.executionId))!;
    await f.db.ticket.update({
      where: { id: ticket.id },
      data: { assigneeBotId: f.alternateBotId },
    });
    await expect(
      f.tenant(review.actor, () =>
        decideExternalExecution(f.deps, review.actor, randomUUID(), {
          ...review.input,
          kind: "accept",
        }),
      ),
    ).rejects.toMatchObject({ code: "external_stale_owner" });
    await f.db.run.update({ where: { id: review.actor.runId }, data: { status: "queued" } });
    await f.tenant(f.a, () =>
      f.app.prisma.$transaction(async (tx) => {
        expect(await externalReviewCanClaim(tx, review.actor.runId)).toBe(false);
      }),
    );
    expect((await f.db.run.findUniqueOrThrow({ where: { id: review.actor.runId } })).status).toBe(
      "cancelled",
    );
    const successor = (await f.review(receipt.executionId))!;
    expect(successor.actor.botId).toBe(f.alternateBotId);
  });

  it("keeps ticketless fallback restricted when membership disappears and prevents cross-Space reads and links", async () => {
    await f.enable();
    const receipt = await f.admit();
    await f.dispatch(receipt.executionId);
    await expect(
      f.tenant(f.b, () => readExternalExecution(f.deps, f.b, receipt.executionId)),
    ).rejects.toMatchObject({ kind: "NOT_FOUND" });
    expect(await f.tenant(f.b, () => f.app.prisma.externalExecutionOutcome.findMany())).toEqual([]);
    await expect(
      f.db.externalExecutionRouting.update({
        where: { executionId: receipt.executionId },
        data: { accountableBotId: f.b.botId, generation: { increment: 1 } },
      }),
    ).rejects.toThrow();
    await f.db.spaceMember.delete({
      where: { spaceId_userId: { spaceId: f.a.spaceId, userId: f.a.userId } },
    });
    await f.review(receipt.executionId);
    const action = await f.db.externalExecutionAction.findFirstOrThrow({
      where: { state: "blocked" },
    });
    expect(action.restricted).toBe(true);
    expect(action.ownerUserId).toBeNull();
    await expect(
      f.tenant(f.a, () => readExternalExecution(f.deps, f.a, receipt.executionId)),
    ).rejects.toMatchObject({ kind: "FORBIDDEN" });
  });

  it("stops pre-send after grant revocation and still reconciles existing evidence while admission is off", async () => {
    await f.enable();
    const receipt = await f.admit();
    await f.tenant(f.a, () => f.service.configure(f.a, { enabled: false }));
    await f.dispatch(receipt.executionId);
    expect(await f.db.externalExecutionFixtureReceipt.count()).toBe(0);
    expect((await f.db.externalExecutionOutcome.findFirstOrThrow()).effectCertainty).toBe(
      "none_verified",
    );
    expect(await f.review(receipt.executionId)).toBeTruthy();
    expect(
      (await f.tenant(f.a, () => readExternalExecution(f.deps, f.a, receipt.executionId)))
        .restricted,
    ).toBe(false);
  });

  it("rejects cross-Space foreign keys and mutations of the immutable request", async () => {
    await f.enable();
    const receipt = await f.admit();
    await expect(
      f.db.externalExecution.update({
        where: { id: receipt.executionId },
        data: { request: { changed: true } },
      }),
    ).rejects.toThrow();
    await expect(
      f.db.externalExecutionIntent.create({
        data: {
          spaceId: f.b.spaceId,
          executionId: receipt.executionId,
          kind: "dispatch",
          correlation: randomUUID(),
        },
      }),
    ).rejects.toThrow();
  });

  it("rolls back continuation mapping, task and run together", async () => {
    await f.enable();
    const receipt = await f.admit();
    await f.dispatch(receipt.executionId);
    await expect(
      f.review(receipt.executionId, undefined, {
        seam: async (point) => {
          if (point === "continuation_writing") throw new Error("rollback continuation");
        },
      }),
    ).rejects.toThrow("rollback continuation");
    expect(await f.db.externalExecutionReviewRun.count()).toBe(0);
    expect(await f.db.run.count({ where: { trigger: "external_review" } })).toBe(0);
    expect(await f.review(receipt.executionId)).toBeTruthy();
  });
  it("retains a pre-send stop intent and verifies cancellation without any fixture submission", async () => {
    await f.enable();
    const receipt = await f.admit();
    await runAsSystem("test durable stop intent", () =>
      f.app.prisma.$transaction((tx) =>
        createIntent(f.deps, tx, {
          spaceId: f.a.spaceId,
          executionId: receipt.executionId,
          kind: "stop",
          correlation: `stop:${receipt.executionId}`,
        }),
      ),
    );
    await f.dispatch(receipt.executionId);
    expect(await f.db.externalExecutionFixtureReceipt.count()).toBe(0);
    expect(await f.db.externalExecutionOutcome.findFirstOrThrow()).toMatchObject({
      outcome: "cancel",
      effectCertainty: "none_verified",
    });
    expect(await f.db.externalExecutionObligation.count()).toBe(1);
  });

  it("preserves a verified result when completion beats a stop request", async () => {
    await f.enable();
    const receipt = await f.admit();
    await f.dispatch(receipt.executionId);
    const intent = await runAsSystem("test late stop", () =>
      f.app.prisma.$transaction((tx) =>
        createIntent(f.deps, tx, {
          spaceId: f.a.spaceId,
          executionId: receipt.executionId,
          kind: "stop",
          correlation: `stop:${receipt.executionId}`,
        }),
      ),
    );
    await runAsSystem("test stop worker", () =>
      withLease(
        f.app.prisma,
        `external-execution:${receipt.executionId}`,
        { ttlMs: 30_000 },
        (lease) => dispatchExternalIntent(f.deps, intent.id, receipt.executionId, lease, true),
      ),
    );
    expect(await f.db.externalExecutionOutcome.count()).toBe(1);
    expect((await f.db.externalExecutionOutcome.findFirstOrThrow()).outcome).toBe("success");
    expect(
      (await f.db.externalExecutionIntent.findUniqueOrThrow({ where: { id: intent.id } })).state,
    ).toBe("completed");
  });

  it("rechecks revoked authority at the fixture admission boundary after persisting the send marker", async () => {
    await f.enable();
    const receipt = await f.admit();
    await expect(
      f.dispatch(receipt.executionId, undefined, {
        seam: async (point) => {
          if (point === "send_marked")
            await f.tenant(f.a, () => f.service.grant(f.a, f.a.botId, false));
        },
      }),
    ).rejects.toMatchObject({ kind: "FORBIDDEN" });
    expect(await f.db.externalExecutionFixtureReceipt.count()).toBe(0);
    await f.dispatch(receipt.executionId);
    expect((await f.db.externalExecutionOutcome.findFirstOrThrow()).effectCertainty).toBe(
      "unknown",
    );
  });

  it("serializes ticket reassignment against continuation routing without losing the next owner", async () => {
    await f.enable();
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
    await f.dispatch(receipt.executionId);
    const held = deferred();
    const release = deferred();
    const routing = runAsSystem("test held routing transaction", () =>
      withLockedExecution(f.deps, receipt.executionId, async (_tx, locked) => {
        expect(locked.owner?.botId).toBe(f.a.botId);
        held.resolve();
        await release.promise;
      }),
    );
    await held.promise;
    const moved = f.db.ticket.update({
      where: { id: ticket.id },
      data: { assigneeBotId: f.alternateBotId },
    });
    const moving = Promise.resolve(moved);
    release.resolve();
    await Promise.all([routing, moving]);
    expect((await f.review(receipt.executionId))!.actor.botId).toBe(f.alternateBotId);
  });
  it("validates native invocation conflicts before the generic completed-effect cache", async () => {
    await f.enable();
    const ctx = {
      deps: {
        externalExecutions: {
          ...f.service,
          admit: (actor: typeof f.a, callId: string, input: unknown) =>
            admitExternalExecution(f.deps, actor, callId, input),
        },
      },
      run: { ...f.a, trigger: "user" },
      runId: f.a.runId,
      workerId: f.a.lease.owner,
      fence: f.a.lease.fence,
      context: { signal: new AbortController().signal },
      state: {},
      source: {},
      tools: {
        disabled: new Set(),
        offered: externalExecutionTools,
        builtins: externalExecutionTools,
      },
    } as unknown as RunContext;
    const original = {
      request: {
        target: "deterministic-fixture",
        objective: "Original",
        acceptanceChecks: ["Observed"],
      },
    };
    await f.tenant(f.a, () =>
      applyTool(ctx, "delegate_external_execution", original, "native-call"),
    );
    const changed = { request: { ...original.request, objective: "Changed" } };
    await f.db.externalEffect.create({
      data: {
        spaceId: f.a.spaceId,
        runId: f.a.runId,
        kind: "delegate_external_execution",
        idempotencyKey: approvalEffectKey(f.a.runId, "delegate_external_execution", changed),
        request: changed,
        status: "completed",
        result: { cached: true },
      },
    });
    const result = await f.tenant(f.a, () =>
      applyTool(ctx, "delegate_external_execution", changed, "native-call"),
    );
    expect(result).toMatchObject({ code: "external_invocation_conflict" });
    expect(await f.db.externalExecution.count()).toBe(1);
  });

  it("keeps a harness failure with unknown effects unresolved and inspects for a later correction", async () => {
    await f.enable();
    const receipt = await f.admit();
    await f.dispatch(receipt.executionId, {
      ...f.deps.executor,
      inspect: async () => ({
        outcome: "failure",
        effectCertainty: "unknown",
        summary: "Failure with unverified effects",
        sourceVersion: "failure:1",
      }),
    });
    expect(
      (await f.db.externalExecution.findUniqueOrThrow({ where: { id: receipt.executionId } }))
        .state,
    ).toBe("outcome_unknown");
    const submit = vi.spyOn(f.deps.executor, "submit");
    await f.dispatch(receipt.executionId);
    expect(submit).not.toHaveBeenCalled();
    expect(await f.db.externalExecutionOutcome.count()).toBe(2);
    expect(await f.db.externalExecutionFixtureReceipt.count()).toBe(1);
  });
  it("blocks review for a paused Space without discarding its outcome or waking a bot", async () => {
    await f.enable();
    const receipt = await f.admit();
    await f.dispatch(receipt.executionId);
    await f.db.space.update({ where: { id: f.a.spaceId }, data: { pausedAt: new Date() } });
    expect(await f.review(receipt.executionId)).toBeNull();
    expect(await f.db.externalExecutionOutcome.count()).toBe(1);
    expect(await f.db.externalExecutionReviewRun.count()).toBe(0);
    expect(await f.db.externalExecutionAction.findFirstOrThrow()).toMatchObject({
      state: "blocked",
      ownerUserId: f.a.userId,
      restricted: false,
    });
  });

  it("retains custody when the original native thread and run are deleted", async () => {
    await f.enable();
    const receipt = await f.admit();
    await f.dispatch(receipt.executionId);
    await f.db.thread.delete({ where: { id: f.a.threadId } });
    expect(await f.db.run.findUnique({ where: { id: f.a.runId } })).toBeNull();
    expect(await f.db.externalExecutionInvocation.count()).toBe(1);
    expect(await f.review(receipt.executionId)).toBeNull();
    expect(await f.db.externalExecutionAction.findFirstOrThrow()).toMatchObject({
      state: "blocked",
      ownerUserId: f.a.userId,
    });
  });

  it("routes an inactive owner's blocked review to the configured supervisor without exposing evidence to the stale bot", async () => {
    await f.enable();
    await f.tenant(f.a, () =>
      f.service.configure(f.a, { enabled: true, supervisorBotId: f.alternateBotId }),
    );
    const receipt = await f.admit();
    await f.dispatch(receipt.executionId);
    await f.db.bot.update({ where: { id: f.a.botId }, data: { archivedAt: new Date() } });
    expect(await f.review(receipt.executionId)).toBeNull();
    expect(await f.db.externalExecutionAction.findFirstOrThrow()).toMatchObject({
      state: "blocked",
      ownerBotId: f.alternateBotId,
      restricted: false,
    });
    const stale = await f.tenant(f.a, () =>
      readExternalExecution(f.deps, f.a, receipt.executionId),
    );
    expect(stale.restricted).toBe(true);
    expect(stale).not.toHaveProperty("outcomes");
    const supervisor = await f.tenant(f.a, () =>
      readExternalExecution(f.deps, { ...f.a, botId: f.alternateBotId }, receipt.executionId),
    );
    expect(supervisor.restricted).toBe(false);
    expect(supervisor.outcomes).toHaveLength(1);
  });
});
