import { describe, expect, it, vi } from "vitest";
import { emitCollectionRecordChanges, emitSpaceEvent } from "./space-events.js";

const statusField = {
  id: "status",
  name: "Status",
  type: "select" as const,
  options: [
    { id: "todo", label: "To do" },
    { id: "doing", label: "In progress" },
  ],
};

function makeChange(
  previousStatus: string | null,
  nextStatus: string,
  memberUserId: string | null = null,
) {
  return {
    action: (previousStatus === null ? "created" : "updated") as "created" | "updated",
    collectionId: "col-1",
    collectionName: "Board",
    memberUserId,
    fields: [{ id: "title", name: "Title", type: "text" as const, primary: true }, statusField],
    previousValues: previousStatus === null ? null : { title: "Fix bug", status: previousStatus },
    record: {
      id: "rec-1",
      collectionId: "col-1",
      spaceId: "space-1",
      values: { title: "Fix bug", status: nextStatus },
      startsAt: null,
      endsAt: null,
      allDay: false,
      keys: [],
      createdByBotId: null,
      createdByUserId: "user-1",
      archivedAt: null,
      createdAt: "2026-12-25T00:00:00.000Z",
      updatedAt: "2026-12-25T00:00:00.000Z",
    },
  };
}

describe("emitCollectionRecordChanges", () => {
  const ticketFields = [
    { id: "assignee", name: "Assignee", type: "text" as const },
    { id: "comments", name: "Comments", type: "text" as const },
  ];
  const sender = { spaceId: "space-1", botId: null, botName: "User", userId: "user-1" };

  it("does not let a bot's generic event tool claim an assignment", async () => {
    const findMany = vi.fn();
    const deps = {
      prisma: { routine: { findMany } } as never,
      jobs: {} as never,
      events: {} as never,
    };
    await expect(
      emitSpaceEvent(deps, sender, {
        topic: "collection.ticket.assigned",
        data: { collectionId: "col-1", recordId: "rec-1" },
        deliveryKey: "forged",
        secrets: [],
      }),
    ).resolves.toMatchObject({ ok: false });
    expect(findMany).not.toHaveBeenCalled();
  });

  it("starts a matching shared assignment once without reading the owner's chat", async () => {
    let queued = false;
    const tx = {
      $queryRaw: vi.fn().mockResolvedValue([]),
      space: { findUnique: vi.fn().mockResolvedValue({ deletingAt: null }) },
      collectionRecord: {
        findFirst: vi
          .fn()
          .mockResolvedValue({
            id: "rec-1",
            values: { assignee: "bot-1", status: "todo" },
            collection: { fields: ticketFields },
          }),
      },
      bot: { findFirst: vi.fn().mockResolvedValue({ id: "bot-1", name: "Coordinator" }) },
      thread: {
        create: vi.fn().mockResolvedValue({ id: "ticket-thread" }),
        update: vi.fn().mockResolvedValue({ nextMessageSeq: 1, spaceId: "space-1" }),
      },
      message: { create: vi.fn().mockResolvedValue({ id: "ticket-source" }) },
      run: {
        findUnique: vi.fn(async () => (queued ? { id: "ticket-run" } : null)),
        create: vi.fn(async () => {
          queued = true;
          return { id: "ticket-run" };
        }),
      },
    };
    const chatRead = vi.fn();
    const routine = {
      id: "routine-1",
      botId: "bot-1",
      memberUserId: null,
      name: "Work the list",
      prompt: "Work the assigned record",
      subscriptions: [{ kind: "event", topic: "collection.ticket.assigned" }],
    };
    const prisma = {
      $transaction: vi.fn(async (fn: (client: typeof tx) => Promise<unknown>) => fn(tx)),
      thread: { findFirst: chatRead },
      space: { findUnique: vi.fn().mockResolvedValue({ pausedAt: null }) },
      routine: {
        findFirst: vi.fn().mockResolvedValue({ id: "routine-1" }),
        findMany: vi.fn().mockResolvedValue([routine]),
      },
    };
    const enqueue = vi.fn();
    const deps = { prisma: prisma as never, jobs: { enqueue } as never, events: {} as never };
    const change = makeChange(null, "todo");
    const assigned = {
      ...change,
      fields: [...change.fields, ...ticketFields],
      record: { ...change.record, values: { ...change.record.values, assignee: "bot-1" } },
    };
    for (let i = 0; i < 2; i++) {
      await emitCollectionRecordChanges(deps, sender, [assigned], { deliveryKey: "save-1" });
    }
    expect(chatRead).not.toHaveBeenCalled();
    expect(tx.thread.create).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ data: expect.objectContaining({ helperBotId: "bot-1" }) }),
    );
    expect(tx.run.create).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        data: expect.objectContaining({
          status: "queued",
          trigger: "tickets",
          botId: "bot-1",
          threadId: "ticket-thread",
          sourceMessageId: "ticket-source",
        }),
      }),
    );
    expect(enqueue).toHaveBeenCalledOnce();
  });

  it("fast-paths with a single subscriber check when no routine subscribes to events", async () => {
    const findFirst = vi.fn().mockResolvedValue(null);
    const findMany = vi.fn();
    const prisma = { routine: { findFirst, findMany } };

    await emitCollectionRecordChanges(
      { prisma: prisma as never, jobs: {} as never, events: {} as never },
      { spaceId: "space-1", botId: null, botName: "User", userId: "user-1" },
      [makeChange("todo", "doing")],
      { deliveryKey: "k1" },
    );

    expect(findFirst).toHaveBeenCalledTimes(1);
    expect(findMany).not.toHaveBeenCalled();
  });

  it("checks event-subscribed routines for saved and moved topics when a select field changes", async () => {
    const findFirst = vi.fn().mockResolvedValue({ id: "r-1" });
    const findMany = vi.fn().mockResolvedValue([]);
    const spaceFindUnique = vi.fn().mockResolvedValue({ pausedAt: null });
    const prisma = {
      routine: { findFirst, findMany },
      space: { findUnique: spaceFindUnique },
    };

    await emitCollectionRecordChanges(
      { prisma: prisma as never, jobs: {} as never, events: {} as never },
      { spaceId: "space-1", botId: null, botName: "User", userId: "user-1" },
      [makeChange("todo", "doing")],
      { deliveryKey: "k2" },
    );

    // One call for collection.record.saved and one for collection.record.moved
    expect(findMany).toHaveBeenCalledTimes(2);
  });

  it("emits only saved (not moved) when select fields did not change", async () => {
    const findFirst = vi.fn().mockResolvedValue({ id: "r-1" });
    const findMany = vi.fn().mockResolvedValue([]);
    const spaceFindUnique = vi.fn().mockResolvedValue({ pausedAt: null });
    const prisma = {
      routine: { findFirst, findMany },
      space: { findUnique: spaceFindUnique },
    };

    await emitCollectionRecordChanges(
      { prisma: prisma as never, jobs: {} as never, events: {} as never },
      { spaceId: "space-1", botId: null, botName: "User", userId: "user-1" },
      [makeChange("doing", "doing")],
      { deliveryKey: "k3" },
    );

    expect(findMany).toHaveBeenCalledTimes(1);
  });

  it("never broadcasts member-only collection changes to Space event routines", async () => {
    const findFirst = vi.fn().mockResolvedValue({ id: "r-1" });
    const findMany = vi.fn();
    const prisma = { routine: { findFirst, findMany } };

    await emitCollectionRecordChanges(
      { prisma: prisma as never, jobs: {} as never, events: {} as never },
      { spaceId: "space-1", botId: null, botName: "User", userId: "user-1" },
      [makeChange("todo", "doing", "member-1")],
      { deliveryKey: "k4" },
    );

    expect(findFirst).not.toHaveBeenCalled();
    expect(findMany).not.toHaveBeenCalled();
  });
});
