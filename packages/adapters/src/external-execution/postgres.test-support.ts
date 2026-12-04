import { randomUUID } from "node:crypto";
import type { DbClientOptions } from "@rakazo/db";
import { asSystem, createDb, runAsSystem, runAsTenant, withLease } from "@rakazo/db";
import { GraphileJobPublisher } from "../runs/wakeups/wakeup.js";
import { admitExternalExecution } from "./admission.js";
import { advanceExternalReview } from "./continuation.js";
import type { ExternalActor, ExternalExecutionDeps, FixtureExecutor } from "./contracts.js";
import { dispatchExternalIntent } from "./dispatch.js";
import { createDeterministicExecutor } from "./fixture.js";
import { createExternalExecutionService } from "./service.js";

export const fixtureRequest = {
  target: "deterministic-fixture",
  objective: "Evaluate a disposable fixture",
  acceptanceChecks: ["A structured outcome exists"],
};
export const postgresAvailable =
  process.env.VERIFY_DATABASE === "1" &&
  Boolean(process.env.DATABASE_URL) &&
  Boolean(process.env.DATABASE_MIGRATION_URL) &&
  process.env.DATABASE_URL !== process.env.DATABASE_MIGRATION_URL;

export async function externalDatabaseFixture(
  options: Pick<DbClientOptions, "encryptContent" | "keyProvider"> = {},
) {
  const stamp = randomUUID();
  const owner = createDb(process.env.DATABASE_MIGRATION_URL!, options);
  const app = createDb(process.env.DATABASE_URL!, { ...options, poolMax: 12 });
  const db = asSystem(owner.prisma);
  const jobs = new GraphileJobPublisher(app.pool, app.prisma);
  const orgId = `ea-org-${stamp}`;
  const tenants = ["a", "b"].map((name) => ({
    spaceId: `ea-space-${name}-${stamp}`,
    userId: `ea-user-${name}-${stamp}`,
    botId: `ea-bot-${name}-${stamp}`,
    threadId: `ea-thread-${name}-${stamp}`,
  }));
  await db.organization.create({
    data: { id: orgId, name: "Fixture", slug: orgId, createdAt: new Date() },
  });
  const actors: Array<ExternalActor & { threadId: string }> = [];
  const computerFor = (tenant: { spaceId: string; userId: string; botId: string }) =>
    db.computer.create({
      data: {
        spaceId: tenant.spaceId,
        userId: tenant.userId,
        scopeKey: `ea-computer:${tenant.botId}`,
        homeKey: `ea-home:${tenant.botId}`,
        kind: "fake",
      },
    });
  for (const tenant of tenants) {
    await db.user.create({
      data: {
        id: tenant.userId,
        name: "Fixture",
        email: `${tenant.userId}@example.test`,
        emailVerified: true,
      },
    });
    await db.member.create({
      data: {
        id: randomUUID(),
        organizationId: orgId,
        userId: tenant.userId,
        role: "owner",
        createdAt: new Date(),
      },
    });
    await db.space.create({ data: { id: tenant.spaceId, organizationId: orgId, name: "Fixture" } });
    await db.spaceMember.create({
      data: {
        id: randomUUID(),
        organizationId: orgId,
        spaceId: tenant.spaceId,
        userId: tenant.userId,
        role: "owner",
        createdAt: new Date(),
      },
    });
    await db.bot.create({
      data: {
        id: tenant.botId,
        computerId: (await computerFor(tenant)).id,
        spaceId: tenant.spaceId,
        userId: tenant.userId,
        name: "Fixture",
        color: "#000000",
      },
    });
    await db.thread.create({
      data: {
        id: tenant.threadId,
        spaceId: tenant.spaceId,
        userId: tenant.userId,
        botId: tenant.botId,
      },
    });
    const task = await db.task.create({
      data: {
        spaceId: tenant.spaceId,
        botId: tenant.botId,
        threadId: tenant.threadId,
        userId: tenant.userId,
        prompt: "Fixture",
        status: "running",
      },
    });
    const run = await db.run.create({
      data: {
        spaceId: tenant.spaceId,
        botId: tenant.botId,
        threadId: tenant.threadId,
        userId: tenant.userId,
        taskId: task.id,
        trigger: "user",
        status: "running",
        leaseOwner: "fixture-worker",
        leaseFence: 1,
        leaseExpiresAt: new Date(Date.now() + 300_000),
      },
    });
    actors.push({ ...tenant, runId: run.id, lease: { owner: "fixture-worker", fence: 1 } });
  }
  const a = actors[0]!;
  const b = actors[1]!;
  const userIds = tenants.map((tenant) => tenant.userId);
  const alternateBotId = `ea-alternate-${stamp}`;
  const alternateThreadId = `ea-alternate-thread-${stamp}`;
  await db.bot.create({
    data: {
      id: alternateBotId,
      computerId: (await computerFor({ ...a, botId: alternateBotId })).id,
      spaceId: a.spaceId,
      userId: a.userId,
      name: "Reviewer",
      color: "#000000",
    },
  });
  await db.thread.create({
    data: { id: alternateThreadId, spaceId: a.spaceId, userId: a.userId, botId: alternateBotId },
  });
  async function actorForBot(botId: string) {
    const bot = await db.bot.findUniqueOrThrow({ where: { id: botId }, include: { thread: true } });
    const threadId = bot.thread!.id;
    const task = await db.task.create({
      data: {
        spaceId: bot.spaceId,
        userId: bot.userId,
        botId,
        threadId,
        prompt: "Fixture",
        status: "running",
      },
    });
    const run = await db.run.create({
      data: {
        spaceId: bot.spaceId,
        userId: bot.userId,
        botId,
        threadId,
        taskId: task.id,
        trigger: "user",
        status: "running",
        leaseOwner: "fixture-worker",
        leaseFence: 1,
        leaseExpiresAt: new Date(Date.now() + 300_000),
      },
    });
    return {
      spaceId: bot.spaceId,
      userId: bot.userId,
      botId,
      threadId,
      runId: run.id,
      lease: { owner: "fixture-worker", fence: 1 },
    };
  }
  async function memberActor() {
    const userId = `ea-member-${randomUUID()}`;
    userIds.push(userId);
    await db.user.create({
      data: { id: userId, name: "Member", email: `${userId}@example.test`, emailVerified: true },
    });
    await db.member.create({
      data: {
        id: randomUUID(),
        organizationId: orgId,
        userId,
        role: "member",
        createdAt: new Date(),
      },
    });
    await db.spaceMember.create({
      data: {
        id: randomUUID(),
        organizationId: orgId,
        spaceId: a.spaceId,
        userId,
        role: "member",
        createdAt: new Date(),
      },
    });
    const botId = `ea-member-bot-${randomUUID()}`;
    await db.bot.create({
      data: {
        id: botId,
        spaceId: a.spaceId,
        userId,
        computerId: (await computerFor({ spaceId: a.spaceId, userId, botId })).id,
        name: "Member",
        color: "#000000",
      },
    });
    await db.thread.create({ data: { spaceId: a.spaceId, userId, botId } });
    return actorForBot(botId);
  }
  const deps: ExternalExecutionDeps = {
    prisma: app.prisma,
    jobs,
    executor: createDeterministicExecutor({ prisma: app.prisma }),
  };
  const service = createExternalExecutionService(deps);
  const tenant = <T>(actor: Pick<ExternalActor, "spaceId" | "userId">, work: () => Promise<T>) =>
    runAsTenant({ spaceId: actor.spaceId, userId: actor.userId }, work);
  async function enable(actor = a) {
    await tenant(actor, () => service.configure(actor, { enabled: true }));
    await tenant(actor, () => service.grant(actor, actor.botId, true));
  }
  async function admit(
    options: {
      actor?: ExternalActor;
      toolCallId?: string;
      objective?: string;
      ticketId?: string;
      repeat?: unknown;
      dependencies?: ExternalExecutionDeps;
      request?: unknown;
    } = {},
  ) {
    const actor = options.actor ?? a;
    return tenant(actor, () =>
      admitExternalExecution(
        options.dependencies ?? deps,
        actor,
        options.toolCallId ?? randomUUID(),
        {
          request: options.request ?? {
            ...fixtureRequest,
            objective: options.objective ?? fixtureRequest.objective,
          },
          ticketId: options.ticketId,
          repeat: options.repeat,
        },
      ),
    );
  }
  async function dispatch(
    executionId: string,
    executor?: FixtureExecutor,
    extra: Partial<ExternalExecutionDeps> = {},
  ) {
    const intent = await db.externalExecutionIntent.findUniqueOrThrow({
      where: { correlation: `dispatch:${executionId}` },
    });
    return runAsSystem("test fixture worker dispatch", () =>
      withLease(app.prisma, `external-execution:${executionId}`, { ttlMs: 30_000 }, (lease) =>
        dispatchExternalIntent(
          { ...deps, ...extra, executor: executor ?? deps.executor },
          intent.id,
          executionId,
          lease,
        ),
      ),
    );
  }
  async function review(
    executionId: string,
    actionId?: string,
    extra: Partial<ExternalExecutionDeps> = {},
  ) {
    const obligation = await db.externalExecutionObligation.findFirstOrThrow({
      where: { executionId },
      orderBy: { version: "desc" },
    });
    const intent = await db.externalExecutionIntent.findUniqueOrThrow({
      where: { correlation: actionId ? `action:${actionId}` : `review:${obligation.id}` },
    });
    const runId = await runAsSystem("test fixture review dispatcher", () =>
      withLease(app.prisma, `external-execution:${executionId}`, { ttlMs: 30_000 }, (lease) =>
        advanceExternalReview({ ...deps, ...extra }, intent.id, executionId, lease),
      ),
    );
    if (!runId) return null;
    const run = await db.run.update({
      where: { id: runId },
      data: {
        status: "running",
        leaseOwner: "review-worker",
        leaseFence: 1,
        leaseExpiresAt: new Date(Date.now() + 300_000),
      },
    });
    const route = await db.externalExecutionRouting.findUniqueOrThrow({ where: { executionId } });
    return {
      actor: {
        spaceId: run.spaceId,
        userId: run.userId,
        botId: run.botId,
        runId,
        lease: { owner: "review-worker", fence: 1 },
      },
      input: {
        executionId,
        obligationId: obligation.id,
        actionId,
        outcomeVersion: obligation.version,
        routingGeneration: route.generation,
        reason: "Reviewed structured fixture evidence",
      },
    };
  }
  async function close() {
    const intents = await db.externalExecutionIntent.findMany({
      where: { spaceId: { in: tenants.map((t) => t.spaceId) } },
      select: { id: true },
    });
    for (const intent of intents) await jobs.cancel(`external.work:${intent.id}`);
    // Break the deliberate successor references before removing this disposable fixture's receipts.
    await db.externalExecutionAction.deleteMany({
      where: { spaceId: { in: tenants.map((t) => t.spaceId) } },
    });
    const executions = await db.externalExecution.findMany({
      where: { spaceId: { in: tenants.map((t) => t.spaceId) } },
      orderBy: { createdAt: "desc" },
      select: { id: true },
    });
    for (const execution of executions)
      await db.externalExecution.delete({ where: { id: execution.id } });
    await db.organization.delete({ where: { id: orgId } });
    await db.user.deleteMany({ where: { id: { in: userIds } } });
    await jobs.close();
    for (const handle of [app, owner]) {
      await handle.prisma.$disconnect();
      await handle.pool.end();
    }
  }
  return {
    db,
    app,
    owner,
    jobs,
    deps,
    service,
    a,
    b,
    alternateBotId,
    alternateThreadId,
    actorForBot,
    memberActor,
    enable,
    admit,
    dispatch,
    review,
    tenant,
    close,
  };
}
