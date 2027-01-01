import { randomUUID } from "node:crypto";
import { runContinueJob } from "@rakazo/adapter-kit";
import {
  asSystem,
  createDb,
  createThreadEvents,
  provisionMessagingIdentity,
  runAsSystem,
  storedMessageBlocks,
} from "@rakazo/db";
import { describe, expect, it } from "vitest";
import { collectionTicketNonce } from "../../messaging/collection-ticket.js";
import { createJobReconciler } from "./job-reconciler.js";
import { GraphileJobPublisher } from "./wakeup.js";

const databaseUrl = process.env.DATABASE_URL;
const describePostgres = process.env.VERIFY_DATABASE && databaseUrl ? describe : describe.skip;

describePostgres("collection ticket recovery", () => {
  it("records a recovered reply once and reconstructs a lost assignee wake", async () => {
    const db = createDb(databaseUrl!);
    const system = asSystem(db.prisma);
    const queue = new GraphileJobPublisher(db.pool);
    const address = `ticket-recovery-${randomUUID()}@example.test`;
    let spaceId: string | undefined;
    let userId: string | undefined;
    let continuationKey: string | undefined;
    try {
      const identity = await runAsSystem("ticket recovery fixture", () =>
        provisionMessagingIdentity(db.prisma, { provider: "email", address }),
      );
      ({ spaceId, userId } = identity);
      const bot = await system.bot.create({
        data: { spaceId, userId, name: "Researcher", color: "gray" },
      });
      const origin = await system.thread.create({
        data: { spaceId, userId, helperBotId: identity.botId },
      });
      const target = await system.thread.create({ data: { spaceId, userId, botId: bot.id } });
      const collection = await system.collection.create({
        data: {
          spaceId,
          name: "Work",
          kind: "migrated_board",
          fields: [
            { id: "assignee", name: "Assignee", type: "text" },
            { id: "comments", name: "Comments", type: "text" },
          ],
          views: [],
        },
      });
      const record = await system.collectionRecord.create({
        data: { spaceId, collectionId: collection.id, values: { assignee: identity.botId } },
      });
      const request = await system.message.create({
        data: {
          threadId: target.id,
          seq: 0,
          role: "user",
          blocks: [
            {
              kind: "bot_message_received",
              fromBotId: identity.botId,
              fromBotName: "Assignee",
              text: "What is the count?",
              hop: 3,
              intent: "question",
            },
          ],
          clientNonce: collectionTicketNonce(
            {
              collectionId: collection.id,
              recordId: record.id,
              assigneeBotId: identity.botId,
              threadId: origin.id,
            },
            "recovery-fixture",
          ),
        },
      });
      const terminal = await system.run.create({
        data: {
          threadId: target.id,
          botId: bot.id,
          spaceId,
          userId,
          trigger: "bot_message",
          status: "completed",
          prompt: "Count the sample",
          sourceMessageId: request.id,
        },
      });
      await system.message.create({
        data: {
          threadId: target.id,
          seq: 1,
          role: "bot",
          runId: terminal.id,
          blocks: [{ kind: "text", text: "The count is 42." }],
        },
      });
      const events = createThreadEvents(db.prisma);
      const reconcile = (jobs: Pick<GraphileJobPublisher, "enqueue">) =>
        runAsSystem("reconcile jobs", () =>
          createJobReconciler({
            prisma: db.prisma,
            jobs: {
              enqueue: jobs.enqueue.bind(jobs),
              enqueueIn: queue.enqueueIn.bind(queue),
              enqueueManyIn: queue.enqueueManyIn.bind(queue),
              cancelIn: queue.cancelIn.bind(queue),
              cancel: queue.cancel.bind(queue),
              close: queue.close.bind(queue),
            },
            events,
          }).reconcileOnce(),
        );
      await reconcile({
        enqueue: async () => {
          throw new Error("simulated unavailable queue");
        },
      });
      const continuations = await system.run.findMany({ where: { threadId: origin.id } });
      expect(continuations).toHaveLength(1);
      expect(continuations[0]).toMatchObject({
        status: "queued",
        trigger: "tickets",
        botId: identity.botId,
      });
      const continuation = continuations[0]!;
      continuationKey = runContinueJob(continuation.id).replaceKey!;
      await reconcile(queue);
      await reconcile(queue);
      const jobs = await db.pool.query("SELECT key FROM graphile_worker.jobs WHERE key = $1", [
        continuationKey,
      ]);
      expect(jobs.rows).toEqual([{ key: continuationKey }]);
      const finalRecord = await system.collectionRecord.findUniqueOrThrow({
        where: { id: record.id },
      });
      expect(finalRecord.values).toMatchObject({ comments: "Researcher: The count is 42." });
      const claim = await system.run.findUniqueOrThrow({ where: { id: terminal.id } });
      expect(claim.botOutcomeReturnedAt).toBeInstanceOf(Date);
      expect(await system.run.count({ where: { threadId: origin.id } })).toBe(1);
      const [delivery] = await system.message.findMany({ where: { threadId: origin.id } });
      expect(delivery?.id).toBe(continuation.sourceMessageId);
      expect(storedMessageBlocks(delivery!)).toContainEqual({ kind: "delivery", hop: 3 });
      expect(await system.message.count({ where: { threadId: identity.threadId } })).toBe(0);
    } finally {
      if (continuationKey) await queue.cancel(continuationKey);
      await queue.close();
      if (spaceId && userId) {
        await system.messagingIdentity.deleteMany({ where: { address } });
        await system.organization.deleteMany({ where: { id: spaceId } });
        await system.user.deleteMany({ where: { id: userId } });
      }
      await db.prisma.$disconnect();
      await db.pool.end();
    }
  });
});
