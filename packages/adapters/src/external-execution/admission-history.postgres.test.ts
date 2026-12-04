import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { decideExternalExecution } from "./decisions.js";
import { SubmissionReplyLost } from "./errors.js";
import { externalDatabaseFixture, postgresAvailable } from "./postgres.test-support.js";

const describePostgres = postgresAvailable ? describe : describe.skip;
describePostgres("external admission history and ticket authority (PostgreSQL)", () => {
  let f: Awaited<ReturnType<typeof externalDatabaseFixture>>;
  beforeEach(async () => {
    f = await externalDatabaseFixture();
    await f.enable();
  });
  afterEach(async () => {
    await f?.close();
  });

  it("refuses an older verified predecessor while a later repetition has unknown effects", async () => {
    const first = await f.admit();
    await f.dispatch(first.executionId);
    const repeat = {
      executionId: first.executionId,
      outcomeVersion: 1,
      effectCertainty: "confirmed",
      reason: "Intentional new occurrence",
    };
    const second = await f.admit({ repeat });
    await f.dispatch(second.executionId, {
      ...f.deps.executor,
      submit: async () => {
        throw new SubmissionReplyLost();
      },
      inspect: async () => null,
    });
    expect(second.executionId).not.toBe(first.executionId);
    await expect(f.admit({ repeat })).rejects.toMatchObject({ kind: "CONFLICT" });
    expect((await f.admit()).executionId).toBe(second.executionId);
    expect(await f.db.externalExecution.count()).toBe(2);
    await f.dispatch(second.executionId, {
      ...f.deps.executor,
      inspect: async () => ({
        outcome: "success",
        effectCertainty: "confirmed",
        sourceVersion: "recovered",
        summary: "Verified by inspection",
      }),
    });
    const third = await f.admit({ repeat });
    expect(third.executionId).not.toBe(first.executionId);
    expect(third.executionId).not.toBe(second.executionId);
    await f.dispatch(third.executionId, {
      ...f.deps.executor,
      submit: async () => {
        throw new SubmissionReplyLost();
      },
      inspect: async () => null,
    });
    // The unknown third occurrence is a sibling, not a descendant of the named second.
    await expect(
      f.admit({ repeat: { ...repeat, executionId: second.executionId, outcomeVersion: 2 } }),
    ).rejects.toMatchObject({ kind: "CONFLICT" });
  });

  it("refuses competing repetition calls while a prior occurrence has ambiguous effects", async () => {
    const first = await f.admit();
    await f.dispatch(first.executionId);
    const repeat = {
      executionId: first.executionId,
      outcomeVersion: 1,
      effectCertainty: "confirmed",
      reason: "One deliberate occurrence",
    };
    const ambiguous = await f.admit({ repeat });
    await f.dispatch(ambiguous.executionId, {
      ...f.deps.executor,
      submit: async () => {
        throw new SubmissionReplyLost();
      },
      inspect: async () => null,
    });
    const results = await Promise.allSettled([f.admit({ repeat }), f.admit({ repeat })]);
    expect(results).toHaveLength(2);
    for (const result of results)
      expect(result).toMatchObject({ status: "rejected", reason: { kind: "CONFLICT" } });
    expect(await f.db.externalExecution.count()).toBe(2);
  });

  it("refuses a verified ancestor's review retry while a later occurrence is unknown", async () => {
    const first = await f.admit();
    await f.dispatch(first.executionId);
    const second = await f.admit({
      repeat: {
        executionId: first.executionId,
        outcomeVersion: 1,
        effectCertainty: "confirmed",
        reason: "Deliberate occurrence",
      },
    });
    await f.dispatch(second.executionId, {
      ...f.deps.executor,
      submit: async () => {
        throw new SubmissionReplyLost();
      },
      inspect: async () => null,
    });
    const review = (await f.review(first.executionId))!;
    await expect(
      f.tenant(review.actor, () =>
        decideExternalExecution(f.deps, review.actor, "history-retry", {
          ...review.input,
          kind: "retry",
        }),
      ),
    ).rejects.toMatchObject({ kind: "CONFLICT" });
    expect(await f.db.externalExecution.count()).toBe(2);
    expect(await f.db.externalExecutionDecision.count()).toBe(0);
  });

  it("refuses both matching and nonmatching ticket guesses from a granted non-assignee", async () => {
    const board = await f.db.board.create({ data: { spaceId: f.a.spaceId } });
    const ticket = await f.db.ticket.create({
      data: {
        spaceId: f.a.spaceId,
        boardId: board.id,
        number: 1,
        title: "Owned work",
        assigneeBotId: f.a.botId,
      },
    });
    await f.admit({ ticketId: ticket.id });
    const other = await f.memberActor();
    await f.tenant(f.a, () => f.service.grant(f.a, other.botId, true));
    const count = await f.db.externalExecutionInvocation.count();
    for (const objective of [undefined, "Unmatched guessed request"]) {
      await expect(f.admit({ actor: other, ticketId: ticket.id, objective })).rejects.toMatchObject(
        { kind: "FORBIDDEN" },
      );
    }
    expect(await f.db.externalExecutionInvocation.count()).toBe(count);
    expect(await f.db.externalExecution.count()).toBe(1);
  });
});
