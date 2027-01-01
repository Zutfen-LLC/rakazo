import type { MessageBlock } from "@rakazo/contracts";
import { clampBotMessage, sanitizeMessagingLabel } from "@rakazo/core";
import type { Prisma, PrismaClient } from "@rakazo/db";
import {
  assertRunCanWriteHistory,
  createThreadMessageInTransaction,
  isUniqueViolation,
  lockRows,
  readCollectionFields,
  readRecordValues,
  spaceTakesWork,
  storedMessageBlocks,
  THREAD_LOCK_TRANSACTION_OPTIONS,
  withTransactionRetry,
} from "@rakazo/db";
import { bestEffort } from "@rakazo/logging";
import { runLeaseFor } from "../runs/assembly/run-messages.js";
import type { ExecutorDeps } from "../runs/executor/executor-deps.js";
import { wakeRun } from "../runs/wakeups/wake-run.js";
import { resumeCollectionTicketPrompt } from "./collection-ticket.prompt.js";

export const COLLECTION_TICKET_ASSIGNED_TOPIC = "collection.ticket.assigned";
const PREFIX = "collection-ticket:";
const TICKET_REPLY_RECEIPT = "collection_ticket_reply";

type TicketRecord = { collectionId: string; recordId: string };
type CollectionTicket = TicketRecord & { assigneeBotId: string; threadId: string };
type TicketDeps = Pick<ExecutorDeps, "prisma" | "events" | "jobs" | "runLease">;
type TicketBot = { id: string; name: string };
type TicketRun = { id: string; spaceId: string; threadId: string; botId: string; userId: string };

/** Only server-authored delivery receipts can attach ticket provenance to a run. */
export function collectionTicketFromDelivery(
  source: { clientNonce?: string | null; authorUserId?: string | null } | null | undefined,
  blocks: readonly MessageBlock[],
): CollectionTicket | undefined {
  if (!source?.clientNonce?.startsWith(PREFIX) || source.authorUserId !== null) return;
  if (!blocks.some((block) => block.kind === "delivery" || block.kind === "bot_message_received"))
    return;
  const [collectionId, recordId, assigneeBotId, threadId, key] = source.clientNonce
    .slice(PREFIX.length)
    .split(":");
  if (!collectionId || !recordId || !assigneeBotId || !threadId || !key) return;
  return { collectionId, recordId, assigneeBotId, threadId };
}

export function collectionTicketNonce(ticket: CollectionTicket, key: string): string {
  return `${PREFIX}${ticket.collectionId}:${ticket.recordId}:${ticket.assigneeBotId}:${ticket.threadId}:${key}`;
}

export async function collectionTicketForRun(
  prisma: PrismaClient,
  run: {
    trigger?: string;
    sourceMessageId?: string | null;
    threadId: string;
    botId: string;
  },
) {
  if ((run.trigger !== "tickets" && run.trigger !== "bot_message") || !run.sourceMessageId) return;
  const source = await prisma.message.findUnique({
    where: { id: run.sourceMessageId, threadId: run.threadId },
    select: { id: true, blocks: true, clientNonce: true, authorUserId: true },
  });
  if (!source) return;
  const ticket = collectionTicketFromDelivery(source, storedMessageBlocks(source));
  if (run.trigger === "bot_message") return ticket;
  return ticket?.assigneeBotId === run.botId && ticket.threadId === run.threadId
    ? ticket
    : undefined;
}

async function readLockedTicket(
  tx: Prisma.TransactionClient,
  spaceId: string,
  ticket: TicketRecord,
) {
  await lockRows(tx, { collections: ticket.collectionId }, { spaceId, mode: "share" });
  await lockRows(tx, { collection_records: ticket.recordId }, { spaceId });
  const record = await tx.collectionRecord.findFirst({
    where: {
      id: ticket.recordId,
      spaceId,
      collectionId: ticket.collectionId,
      archivedAt: null,
      collection: { spaceId, memberUserId: null, archivedAt: null, kind: "migrated_board" },
    },
    select: { id: true, values: true, collection: { select: { fields: true } } },
  });
  if (!record) return;
  const fields = readCollectionFields(ticket.collectionId, record.collection.fields);
  if (!fields.some((field) => field.id === "comments" && field.type === "text")) return;
  return readRecordValues(record.id, record.values);
}

async function sharedAssignee(
  tx: Prisma.TransactionClient,
  input: {
    spaceId: string;
    userId: string;
    botId: string;
  },
) {
  return tx.bot.findFirst({
    where: {
      id: input.botId,
      spaceId: input.spaceId,
      userId: input.userId,
      archivedAt: null,
      access: { not: "selected" },
      conversationMode: "shared",
    },
    select: { id: true, name: true },
  });
}

function stillAssigned(values: Record<string, unknown>, bot: TicketBot): boolean {
  return (
    (values.assignee === bot.id || values.assignee === bot.name) &&
    values.status !== "done" &&
    values.status !== "closed"
  );
}

function ticketSourceBlocks(prompt: string, hop: number): MessageBlock[] {
  return [
    { kind: "delivery", ...(hop > 0 ? { hop } : {}) },
    { kind: "text", text: prompt },
  ];
}

/** A matching shared routine is the opt-in and the stable bot identity, not the record's display name. */
export async function startCollectionTicketRun(
  deps: TicketDeps,
  input: TicketRecord & {
    spaceId: string;
    userId: string;
    botId: string;
    assignee: string;
    hop: number;
    key: string;
    prompt: string;
    pin: { modelProvider?: string | null; modelId?: string | null; thinkingLevel?: string | null };
  },
): Promise<void> {
  const clientNonce = `${PREFIX}${input.key}:${input.botId}`;
  const key = { spaceId_clientNonce: { spaceId: input.spaceId, clientNonce } };
  const runId = await withTransactionRetry(() =>
    deps.prisma.$transaction(async (tx) => {
      if (!(await spaceTakesWork(tx, input.spaceId))) return;
      const values = await readLockedTicket(tx, input.spaceId, input);
      if (
        !values ||
        values.assignee !== input.assignee ||
        (await tx.run.findUnique({ where: key, select: { id: true } }))
      )
        return;
      const bot = await sharedAssignee(tx, input);
      if (!bot || !stillAssigned(values, bot)) return;
      if (input.assignee !== bot.id) {
        const names = await tx.bot.findMany({
          where: { spaceId: input.spaceId, name: input.assignee, archivedAt: null },
          select: { id: true },
          take: 2,
        });
        if (names.length !== 1 || names[0]?.id !== bot.id) return;
      }
      const thread = await tx.thread.create({
        data: { spaceId: input.spaceId, userId: input.userId, helperBotId: bot.id },
        select: { id: true },
      });
      const source = await createThreadMessageInTransaction(tx, {
        threadId: thread.id,
        role: "user",
        blocks: ticketSourceBlocks(input.prompt, input.hop),
        clientNonce: collectionTicketNonce(
          { ...input, assigneeBotId: bot.id, threadId: thread.id },
          "start",
        ),
        markUnread: false,
      });
      const run = await tx.run.create({
        data: {
          spaceId: input.spaceId,
          userId: input.userId,
          botId: bot.id,
          threadId: thread.id,
          status: "queued",
          trigger: "tickets",
          prompt: input.prompt,
          sourceMessageId: source.id,
          clientNonce,
          ...input.pin,
        },
        select: { id: true },
      });
      return run.id;
    }, THREAD_LOCK_TRANSACTION_OPTIONS),
  ).catch(async (error: unknown) => {
    if (
      isUniqueViolation(error) &&
      (await deps.prisma.run.findUnique({ where: key, select: { id: true } }))
    )
      return;
    throw error;
  });
  if (runId) await wakeRun(deps.jobs, runId);
}

type TicketOutcome =
  | "recorded"
  | "already_recorded"
  | "unavailable"
  | "settled_unverified"
  | "retryable";
type TicketOutcomeResult = { disposition: TicketOutcome; runId?: string };

/** Commit result claim, list comment and durable continuation together; no requester chat writes. */
export async function returnCollectionTicketOutcome(
  deps: TicketDeps,
  input: {
    run: TicketRun;
    sender: TicketBot;
    ticket: CollectionTicket;
    text: string;
    hop: number;
    from: "running" | "ended" | "waiting";
    terminal: boolean;
    key?: string;
  },
): Promise<TicketOutcome> {
  const { run, ticket, sender, hop } = input;
  const statuses =
    input.from === "ended"
      ? ["completed", "failed", "cancelled"]
      : [input.from === "waiting" ? "waiting_input" : "running"];
  const nonce = collectionTicketNonce(ticket, input.key ?? `answer:${run.id}`);
  const receipt = {
    idempotencyKey: collectionTicketNonce(ticket, `terminal-reply:${run.id}`),
    kind: TICKET_REPLY_RECEIPT,
    runId: run.id,
    spaceId: run.spaceId,
  };
  const result = await withTransactionRetry(() =>
    deps.prisma.$transaction<TicketOutcomeResult>(async (tx) => {
      if (!(await spaceTakesWork(tx, run.spaceId))) return { disposition: "retryable" };
      await lockRows(
        tx,
        { threads: [run.threadId, ticket.threadId], runs: run.id },
        { spaceId: run.spaceId },
      );
      if (input.from !== "ended") {
        const lease = runLeaseFor(deps, run.id);
        if (lease) await assertRunCanWriteHistory(tx, run.id, { lease });
      }
      const origin = await tx.thread.findFirst({
        where: {
          id: ticket.threadId,
          spaceId: run.spaceId,
          helperBotId: ticket.assigneeBotId,
          userId: run.userId,
          memberUserId: null,
        },
        select: { id: true },
      });
      const values = origin ? await readLockedTicket(tx, run.spaceId, ticket) : undefined;
      const where = {
        id: run.id,
        spaceId: run.spaceId,
        threadId: run.threadId,
        botId: run.botId,
        userId: run.userId,
        status: { in: statuses },
      };
      if (input.terminal) {
        const claim = await tx.run.updateMany({
          where: { ...where, botOutcomeReturnedAt: null },
          data: { botOutcomeReturnedAt: new Date() },
        });
        if (!claim.count) {
          const existing = await tx.run.findFirst({
            where,
            select: { botOutcomeReturnedAt: true },
          });
          if (!existing?.botOutcomeReturnedAt) return { disposition: "retryable" };
          const recorded = await tx.externalEffect.findUnique({
            where: receipt,
            select: { id: true },
          });
          if (recorded) return { disposition: "already_recorded" };
          // Older claims also settled missing destinations, so a claim alone proves no write.
          return { disposition: origin && values ? "settled_unverified" : "unavailable" };
        }
      } else {
        if (!(await tx.run.findFirst({ where, select: { id: true } })))
          return { disposition: "retryable" };
        if (
          origin &&
          (await tx.message.findUnique({
            where: { threadId_clientNonce: { threadId: origin.id, clientNonce: nonce } },
            select: { id: true },
          }))
        )
          return { disposition: "already_recorded" };
      }
      if (!origin || !values) return { disposition: "unavailable" };
      const bot = await sharedAssignee(tx, {
        spaceId: run.spaceId,
        userId: run.userId,
        botId: ticket.assigneeBotId,
      });
      const reply = clampBotMessage(input.text);
      // Keep comments on the shared record even if a rename or reassignment now prevents a wake.
      // A display name must never select a replacement bot for an in-flight reply.
      if (!input.terminal && (!bot || !stillAssigned(values, bot)))
        return { disposition: "unavailable" };
      const comments = typeof values.comments === "string" ? values.comments : "";
      await tx.collectionRecord.update({
        where: { id: ticket.recordId },
        data: {
          values: {
            ...values,
            comments: [comments, `${sanitizeMessagingLabel(sender.name)}: ${reply}`]
              .filter(Boolean)
              .join("\n\n"),
          } as Prisma.InputJsonValue,
        },
      });
      // Use the existing effect ledger for proof of the comment even when no wake is warranted.
      if (input.terminal) {
        await tx.externalEffect.create({
          data: { ...receipt, status: "completed", request: {} },
        });
      }
      if (!bot || !stillAssigned(values, bot)) return { disposition: "recorded" };
      const prompt = resumeCollectionTicketPrompt(ticket.recordId, reply);
      const source = await createThreadMessageInTransaction(tx, {
        threadId: origin.id,
        role: "user",
        blocks: ticketSourceBlocks(prompt, hop),
        clientNonce: nonce,
        markUnread: false,
      });
      const next = await tx.run.create({
        data: {
          spaceId: run.spaceId,
          threadId: origin.id,
          botId: bot.id,
          userId: run.userId,
          status: "queued",
          trigger: "tickets",
          prompt,
          sourceMessageId: source.id,
        },
        select: { id: true },
      });
      return { disposition: "recorded", runId: next.id };
    }, THREAD_LOCK_TRANSACTION_OPTIONS),
  );
  if (result.runId) await wakeRun(deps.jobs, result.runId);
  if (result.disposition === "recorded")
    await bestEffort(
      "collection ticket reply notification",
      deps.events.publishSpaceChange?.(run.spaceId, "collections"),
    );
  return result.disposition;
}
