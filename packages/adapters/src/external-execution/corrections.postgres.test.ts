import { randomUUID } from "node:crypto";
import { RetryJobLaterError } from "@rakazo/adapter-kit";
import { BACKGROUND_HELPER_TRIGGER } from "@rakazo/core";
import { deferred } from "@rakazo/core/test-async";
import { runAsSystem, withLease } from "@rakazo/db";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { advanceExternalReview } from "./continuation.js";
import { decideExternalExecution } from "./decisions.js";
import { ObserverDisconnected, SubmissionReplyLost } from "./errors.js";
import { externalDatabaseFixture, postgresAvailable } from "./postgres.test-support.js";
import { reassignExternalExecution } from "./reassignment.js";
import { externalReviewCanClaim } from "./run-ownership.js";
import { readExternalExecution, ticketExternalStatus } from "./status.js";

const describePostgres = postgresAvailable ? describe : describe.skip;
describePostgres("external execution review corrections (PostgreSQL)", () => {
  let f: Awaited<ReturnType<typeof externalDatabaseFixture>>;
  beforeEach(async () => {
    f = await externalDatabaseFixture();
    await f.enable();
  });
  afterEach(async () => {
    vi.useRealTimers();
    await f?.close();
  });
  const human = () => ({ spaceId: f.a.spaceId, userId: f.a.userId });
  const reassign = (executionId: string, botId: string) =>
    f.tenant(f.a, () => reassignExternalExecution(f.deps, human(), executionId, botId));
  async function ticket() {
    const board = await f.db.board.create({ data: { spaceId: f.a.spaceId } });
    return f.db.ticket.create({
      data: {
        spaceId: f.a.spaceId,
        boardId: board.id,
        number: 1,
        title: "Fixture",
        assigneeBotId: f.a.botId,
      },
    });
  }

  it("binds an explicit repetition to the verified predecessor's request and ticket", async () => {
    const unresolved = await f.admit({ objective: "Unresolved work" });
    await f.dispatch(unresolved.executionId, {
      ...f.deps.executor,
      submit: async () => {
        throw new SubmissionReplyLost();
      },
      inspect: async () => null,
    });
    const verified = await f.admit({ objective: "Different verified work" });
    await f.dispatch(verified.executionId);
    const repeat = {
      executionId: verified.executionId,
      outcomeVersion: 1,
      effectCertainty: "confirmed",
      reason: "Repeat deliberately",
    };
    await expect(f.admit({ objective: "Unresolved work", repeat })).rejects.toMatchObject({
      kind: "CONFLICT",
    });
    const task = await ticket();
    await expect(
      f.admit({ objective: "Different verified work", ticketId: task.id, repeat }),
    ).rejects.toMatchObject({ kind: "CONFLICT" });
  });

  it("returns retained ticket work to a new assignee instead of admitting an implicit repetition", async () => {
    const task = await ticket();
    const receipt = await f.admit({ ticketId: task.id });
    await f.dispatch(receipt.executionId, {
      ...f.deps.executor,
      submit: async () => {
        throw new SubmissionReplyLost();
      },
      inspect: async () => null,
    });
    const next = await f.memberActor();
    await f.tenant(f.a, () => f.service.grant(human(), next.botId, true));
    await f.db.ticket.update({ where: { id: task.id }, data: { assigneeBotId: next.botId } });
    const replay = await f.admit({ actor: next, ticketId: task.id });
    expect(replay.executionId).toBe(receipt.executionId);
    expect(replay.repeatRequired).toBe(true);
    expect(await f.db.externalExecution.count()).toBe(1);
  });

  it("denies an owner-backed bot's custody mutation while allowing the configured supervisor and human owner", async () => {
    const receipt = await f.admit();
    const ordinary = await f.actorForBot(f.alternateBotId);
    await expect(
      f.tenant(ordinary, () =>
        reassignExternalExecution(f.deps, ordinary, receipt.executionId, ordinary.botId, ordinary),
      ),
    ).rejects.toMatchObject({ kind: "FORBIDDEN" });
    const supervisor = await f.memberActor();
    await f.tenant(f.a, () =>
      f.service.configure(human(), { enabled: true, supervisorBotId: supervisor.botId }),
    );
    await f.tenant(supervisor, () =>
      reassignExternalExecution(
        f.deps,
        supervisor,
        receipt.executionId,
        ordinary.botId,
        supervisor,
      ),
    );
    expect(
      (
        await f.db.externalExecutionRouting.findUniqueOrThrow({
          where: { executionId: receipt.executionId },
        })
      ).accountableBotId,
    ).toBe(ordinary.botId);
    await reassign(receipt.executionId, f.a.botId);
    expect(
      (
        await f.db.externalExecutionRouting.findUniqueOrThrow({
          where: { executionId: receipt.executionId },
        })
      ).accountableBotId,
    ).toBe(f.a.botId);
  });

  it("rejects an archived supervisor and a run whose native lease is no longer current", async () => {
    const receipt = await f.admit();
    const supervisor = await f.actorForBot(f.alternateBotId);
    await f.tenant(f.a, () =>
      f.service.configure(human(), { enabled: true, supervisorBotId: supervisor.botId }),
    );
    await f.db.bot.update({ where: { id: supervisor.botId }, data: { archivedAt: new Date() } });
    await expect(
      f.tenant(supervisor, () =>
        reassignExternalExecution(f.deps, supervisor, receipt.executionId, f.a.botId, supervisor),
      ),
    ).rejects.toMatchObject({ kind: "FORBIDDEN" });
    await f.db.bot.update({ where: { id: supervisor.botId }, data: { archivedAt: null } });
    await f.db.run.update({ where: { id: supervisor.runId }, data: { leaseFence: 2 } });
    await expect(
      f.tenant(supervisor, () =>
        reassignExternalExecution(f.deps, supervisor, receipt.executionId, f.a.botId, supervisor),
      ),
    ).rejects.toMatchObject({ code: "external_stale_run" });
  });

  it("refuses authoritative admission from an actual native helper run", async () => {
    await f.db.run.update({
      where: { id: f.a.runId },
      data: { trigger: BACKGROUND_HELPER_TRIGGER },
    });
    await expect(f.admit()).rejects.toMatchObject({ code: "external_helper_delegation" });
    expect(await f.db.externalExecution.count()).toBe(0);
  });

  it.each(["ticket", "explicit"] as const)(
    "revokes a former action owner's bot and person reads immediately after %s reassignment",
    async (mode) => {
      const former = await f.memberActor();
      const current = await f.memberActor();
      const task = mode === "ticket" ? await ticket() : undefined;
      const receipt = await f.admit({ ticketId: task?.id });
      await f.dispatch(receipt.executionId);
      const review = (await f.review(receipt.executionId))!;
      await f.tenant(review.actor, () =>
        decideExternalExecution(f.deps, review.actor, "independent", {
          ...review.input,
          kind: "request_review",
          targetBotId: former.botId,
        }),
      );
      expect(
        (await f.tenant(former, () => f.service.status(former, receipt.executionId))).restricted,
      ).toBe(false);
      if (task)
        await f.db.ticket.update({
          where: { id: task.id },
          data: { assigneeBotId: current.botId },
        });
      else await reassign(receipt.executionId, current.botId);
      for (const scope of [former, { spaceId: former.spaceId, userId: former.userId }]) {
        const status = await f.tenant(former, () => f.service.status(scope, receipt.executionId));
        expect(status.restricted).toBe(true);
        expect(status).not.toHaveProperty("request");
        expect(status).not.toHaveProperty("outcomes");
      }
      expect(
        (await f.tenant(current, () => f.service.status(current, receipt.executionId))).restricted,
      ).toBe(false);
    },
  );

  it("resumes exhausted review debt with one authoritative subject while the destination thread is busy", async () => {
    await f.tenant(f.a, () => f.service.configure(human(), { enabled: true, maxReviewRuns: 1 }));
    await f.tenant(f.a, () => f.service.grant(human(), f.alternateBotId, true));
    const receipt = await f.admit();
    await f.dispatch(receipt.executionId);
    const old = (await f.review(receipt.executionId))!;
    await f.db.run.update({ where: { id: old.actor.runId }, data: { status: "failed" } });
    expect(await f.review(receipt.executionId)).toBeNull();
    const blocked = await f.db.externalExecutionAction.findFirstOrThrow({
      where: { state: "blocked" },
    });
    const busy = await f.actorForBot(f.alternateBotId);
    await reassign(receipt.executionId, f.alternateBotId);
    const intent = await f.db.externalExecutionIntent.findUniqueOrThrow({
      where: { correlation: `action:${blocked.id}` },
    });
    const advance = () =>
      runAsSystem("exercise resumed review behind a busy thread", () =>
        withLease(
          f.app.prisma,
          `external-execution:${receipt.executionId}`,
          { ttlMs: 30_000 },
          (lease) => advanceExternalReview(f.deps, intent.id, receipt.executionId, lease),
        ),
      );
    const queued = await advance();
    expect(queued).toBeTruthy();
    expect(await advance()).toBe(queued);
    expect(await f.review(receipt.executionId)).toBeNull();
    expect(await f.db.externalExecutionReviewRun.count()).toBe(2);
    await f.db.run.update({ where: { id: old.actor.runId }, data: { status: "queued" } });
    expect(
      await runAsSystem("reject displaced native review claim", () =>
        f.app.prisma.$transaction((tx) => externalReviewCanClaim(tx, old.actor.runId)),
      ),
    ).toBe(false);
    await f.db.run.update({
      where: { id: busy.runId },
      data: { status: "completed", leaseOwner: null, leaseExpiresAt: null },
    });
    const resumed = (await f.review(receipt.executionId, blocked.id))!;
    const input = { ...resumed.input, kind: "retry" };
    const decide = () =>
      f.tenant(resumed.actor, () =>
        decideExternalExecution(f.deps, resumed.actor, "only-retry", input),
      );
    const decision = await decide();
    expect((await decide()).decisionId).toBe(decision.decisionId);
    await expect(
      f.tenant(resumed.actor, () =>
        decideExternalExecution(f.deps, resumed.actor, "second-retry", input),
      ),
    ).rejects.toMatchObject({ code: "external_stale_owner" });
    const successor = await f.db.externalExecution.findFirstOrThrow({
      where: { predecessorId: receipt.executionId },
    });
    await f.dispatch(successor.id);
    expect(
      await f.db.externalExecution.count({ where: { predecessorId: receipt.executionId } }),
    ).toBe(1);
    expect(await f.db.externalExecutionFixtureReceipt.count()).toBe(2);
    expect(
      (
        await f.db.externalExecutionObligation.findUniqueOrThrow({
          where: { id: old.input.obligationId },
        })
      ).activeSubjectKey,
    ).toBeNull();
  });

  it("keeps an authorized block closed through reconciliation until an authorized resume", async () => {
    const receipt = await f.admit();
    await f.dispatch(receipt.executionId);
    const review = (await f.review(receipt.executionId))!;
    const decision = await f.tenant(review.actor, () =>
      decideExternalExecution(f.deps, review.actor, "block", { ...review.input, kind: "block" }),
    );
    await f.db.run.update({ where: { id: review.actor.runId }, data: { status: "completed" } });
    await f.service.reconcile();
    expect(await f.review(receipt.executionId)).toBeNull();
    expect(await f.db.externalExecutionReviewRun.count()).toBe(1);
    expect((await f.db.externalExecutionObligation.findFirstOrThrow()).state).toBe("blocked");
    await reassign(receipt.executionId, f.a.botId);
    const resumed = (await f.review(receipt.executionId, decision.actionId))!;
    await f.tenant(resumed.actor, () =>
      decideExternalExecution(f.deps, resumed.actor, "accept-after-resume", {
        ...resumed.input,
        kind: "accept",
      }),
    );
    expect((await f.db.externalExecutionObligation.findFirstOrThrow()).state).toBe("decided");
    expect(
      (await f.db.externalExecutionDecision.findMany({ orderBy: { createdAt: "asc" } })).map(
        (d) => d.kind,
      ),
    ).toEqual(["block", "accept"]);
  });

  it("discovers and resumes ticketless fallback debt without an out-of-band receipt", async () => {
    await f.tenant(f.a, () =>
      f.service.configure(human(), { enabled: true, supervisorBotId: f.alternateBotId }),
    );
    const receipt = await f.admit();
    await f.dispatch(receipt.executionId);
    await f.db.bot.delete({ where: { id: f.a.botId } });
    expect(await f.review(receipt.executionId)).toBeNull();
    const supervisor = await f.actorForBot(f.alternateBotId);
    const page = await f.tenant(supervisor, () => f.service.outstanding(supervisor, {}));
    expect(page.items).toHaveLength(1);
    expect(page.items[0]?.nextAction).toBe("reassign_or_resume");
    const found = page.items[0]!;
    await f.tenant(supervisor, () =>
      reassignExternalExecution(
        f.deps,
        supervisor,
        found.executionId,
        supervisor.botId,
        supervisor,
      ),
    );
    const resumed = (await f.review(found.executionId, found.actionId))!;
    await f.tenant(resumed.actor, () =>
      decideExternalExecution(f.deps, resumed.actor, "found-review", {
        ...resumed.input,
        kind: "accept",
      }),
    );
    expect((await f.tenant(supervisor, () => f.service.outstanding(supervisor, {}))).items).toEqual(
      [],
    );
  });

  it("authorizes outstanding work before pagination and carries a stable oldest-first cursor", async () => {
    const unrelated = await f.memberActor();
    const ids = [];
    for (let i = 0; i < 3; i++) {
      const receipt = await f.admit({ objective: `Page ${i}` });
      await f.dispatch(receipt.executionId);
      await f.db.externalExecutionObligation.updateMany({
        where: { executionId: receipt.executionId },
        data: { createdAt: new Date(1_700_000_000_000 + i * 1000) },
      });
      ids.push(receipt.executionId);
    }
    expect(
      (await f.tenant(unrelated, () => f.service.outstanding(unrelated, { limit: 1 }))).items,
    ).toEqual([]);
    expect((await f.tenant(f.b, () => f.service.outstanding(f.b, { limit: 1 }))).items).toEqual([]);
    const first = await f.tenant(f.a, () => f.service.outstanding(human(), { limit: 2 }));
    expect(first.items.map((item) => item.executionId)).toEqual(ids.slice(0, 2));
    expect(first.hasMore).toBe(true);
    const second = await f.tenant(f.a, () =>
      f.service.outstanding(human(), { limit: 2, cursor: first.nextCursor }),
    );
    expect(second.items.map((item) => item.executionId)).toEqual(ids.slice(2));
    expect(second.hasMore).toBe(false);
    expect(second.nextCursor).toBeNull();
    await expect(
      f.tenant(f.a, () => f.service.outstanding(human(), { limit: 21 })),
    ).rejects.toMatchObject({ kind: "BAD_REQUEST" });
    await expect(
      f.tenant(f.a, () =>
        f.service.outstanding(human(), {
          cursor: { createdAt: "bad", obligationId: randomUUID() },
        }),
      ),
    ).rejects.toMatchObject({ kind: "BAD_REQUEST" });
    await f.db.spaceMember.delete({
      where: { spaceId_userId: { spaceId: unrelated.spaceId, userId: unrelated.userId } },
    });
    await expect(
      f.tenant(unrelated, () => f.service.outstanding(unrelated, {})),
    ).rejects.toMatchObject({ kind: "FORBIDDEN" });
  });

  it("keeps old ticket debt ahead of newer decided receipts and only reroutes active ownership", async () => {
    const task = await ticket();
    const old = await f.admit({ ticketId: task.id, objective: "Old debt" });
    await f.dispatch(old.executionId);
    const settled: string[] = [];
    for (let i = 0; i < 64; i++) {
      const receipt = await f.admit({ ticketId: task.id, objective: `Settled ${i}` });
      await f.dispatch(receipt.executionId);
      const review = (await f.review(receipt.executionId))!;
      await f.tenant(review.actor, () =>
        decideExternalExecution(f.deps, review.actor, randomUUID(), {
          ...review.input,
          kind: "accept",
        }),
      );
      await f.db.run.update({ where: { id: review.actor.runId }, data: { status: "completed" } });
      settled.push(receipt.executionId);
    }
    expect((await ticketExternalStatus(f.db, f.a.spaceId, task.id))[0]?.executionId).toBe(
      old.executionId,
    );
    const before = await f.db.externalExecutionRouting.findMany({
      where: { executionId: { in: settled } },
      orderBy: { executionId: "asc" },
    });
    await f.db.ticket.update({ where: { id: task.id }, data: { assigneeBotId: f.alternateBotId } });
    expect(
      await f.db.externalExecutionRouting.findMany({
        where: { executionId: { in: settled } },
        orderBy: { executionId: "asc" },
      }),
    ).toEqual(before);
    expect(
      (
        await f.db.externalExecutionRouting.findUniqueOrThrow({
          where: { executionId: old.executionId },
        })
      ).accountableBotId,
    ).toBe(f.alternateBotId);
    expect(
      (
        await f.tenant(f.a, () =>
          f.service.status({ ...f.a, botId: f.alternateBotId }, settled[0]!),
        )
      ).accountableBotId,
    ).toBe(f.alternateBotId);
  }, 120_000);

  it("escalates persistent known-admission disconnect at the deadline and recovers by inspection", async () => {
    const receipt = await f.admit();
    const disconnected = {
      ...f.deps.executor,
      inspect: async () => {
        throw new ObserverDisconnected();
      },
    };
    const submit = vi.spyOn(disconnected, "submit");
    await expect(f.dispatch(receipt.executionId, disconnected)).rejects.toBeInstanceOf(
      RetryJobLaterError,
    );
    await expect(f.dispatch(receipt.executionId, disconnected)).rejects.toBeInstanceOf(
      RetryJobLaterError,
    );
    expect(await f.db.externalExecutionOutcome.count()).toBe(0);
    const deadline = (
      await f.db.externalExecution.findUniqueOrThrow({ where: { id: receipt.executionId } })
    ).deadline;
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(deadline.getTime() + 1);
    await f.dispatch(receipt.executionId, disconnected);
    await f.dispatch(receipt.executionId, disconnected);
    expect(submit).toHaveBeenCalledTimes(1);
    expect(await f.db.externalExecutionOutcome.count()).toBe(1);
    expect(await f.db.externalExecutionObligation.count()).toBe(1);
    expect(
      (await f.db.externalExecution.findUniqueOrThrow({ where: { id: receipt.executionId } }))
        .state,
    ).toBe("outcome_unknown");
    const attempt = await f.db.externalExecutionAttempt.findFirstOrThrow();
    expect(attempt.nativeId).toBe(attempt.id);
    expect(attempt.sendStartedAt).not.toBeNull();
    await f.review(receipt.executionId);
    expect((await f.tenant(f.a, () => f.service.outstanding(human(), {}))).items).toHaveLength(1);
    await f.dispatch(receipt.executionId);
    expect(
      (await f.db.externalExecution.findUniqueOrThrow({ where: { id: receipt.executionId } }))
        .state,
    ).toBe("succeeded");
    expect(await f.db.externalExecutionOutcome.count()).toBe(2);
    expect(await f.db.externalExecutionFixtureReceipt.count()).toBe(1);
    vi.useRealTimers();
  });

  it("reads a coherent outcome version when a terminal writer commits after the initial lookup", async () => {
    const receipt = await f.admit();
    const located = deferred();
    const release = deferred();
    const reading = f.tenant(f.a, () =>
      readExternalExecution(
        {
          ...f.deps,
          seam: async (point) => {
            if (point === "status_located") {
              located.resolve();
              await release.promise;
            }
          },
        },
        f.a,
        receipt.executionId,
      ),
    );
    await located.promise;
    try {
      await f.dispatch(receipt.executionId);
    } finally {
      release.resolve();
    }
    const status = await reading;
    expect(status.outcomeVersion).toBe(1);
    expect(status.outcomes?.[0]?.version).toBe(status.outcomeVersion);
    expect(status.obligations?.[0]?.version).toBe(status.outcomeVersion);
    expect(status.effectCertainty).toBe("confirmed");
  });
});
