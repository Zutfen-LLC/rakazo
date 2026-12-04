import { pathToFileURL } from "node:url";
import type { AgentRuntimeEvent, BackgroundJobHandlers } from "@rakazo/adapter-kit";
import type { ExternalExecutionTarget } from "@rakazo/adapters";
import { createExternalExecutionExecutor, createExternalExecutionService } from "@rakazo/adapters";
import type { ExternalActor, ExternalSeam } from "@rakazo/adapters/external-execution-test-support";
import {
  createBackgroundJobHandlers,
  fixtureRequest,
  GraphileJobWorkerHost,
} from "@rakazo/adapters/external-execution-test-support";
import { createApp } from "@rakazo/api/app";
import { deferred } from "@rakazo/core/test-async";
import type { PrismaClient } from "@rakazo/db";
import { createDb, runAsSystem, runAsTenant } from "@rakazo/db";

// Standalone subprocess fixture. No failpoint is reachable from model arguments or product configuration.
const config = JSON.parse(process.argv[2]!) as {
  dataDir: string;
  /** Trusted fixture module exports createTargets({ prisma, seam }); never model input. */
  targetsModule?: string;
  delegationRequest?: unknown;
  seam?: ExternalSeam;
  executionId?: string;
  nativeRunId?: string;
  reviewMode?: "accept" | "finish" | "fail";
  initialDecision?: "retry" | "redirect" | "request_review" | "block";
  targetBotId?: string;
};
const send = (value: object) => process.send?.(value);
const pause = deferred();
const seam = async (point: ExternalSeam, executionId: string) => {
  if (point === config.seam && (!config.executionId || config.executionId === executionId)) {
    send({ type: "seam", point, executionId });
    await pause.promise;
  }
};
const configured = config.targetsModule
  ? ((await import(pathToFileURL(config.targetsModule).href)) as {
      createTargets(input: {
        prisma: PrismaClient;
        seam: typeof seam;
      }): Promise<readonly ExternalExecutionTarget[]>;
    })
  : undefined;
const handles = await createApp({
  externalExecutionTargets: configured && ((prisma) => configured.createTargets({ prisma, seam })),
  databaseUrl: process.env.DATABASE_URL!,
  dataDir: config.dataDir,
  sandboxProvider: "fake",
  agentRuntime: "scripted",
  wakeupDriver: "graphile",
  defaultProvider: "scripted",
  defaultModel: "scripted",
});
const db = createDb(process.env.DATABASE_URL!, { poolMax: 10 });
const targets = await configured?.createTargets({ prisma: db.prisma, seam });
const fixture = createExternalExecutionExecutor({ prisma: db.prisma, seam }, targets);
const submit = fixture.submit.bind(fixture);
fixture.submit = async (input) => {
  send({ type: "submit", executionId: input.executionId, attemptId: input.attemptId });
  return submit(input);
};
const service = createExternalExecutionService({
  prisma: db.prisma,
  jobs: handles.jobs,
  executor: fixture,
  seam,
  leaseMs: targets?.length ? 30_000 : 1000,
});
const original = handles.runtime.run.bind(handles.runtime);
handles.runtime.run = async function* (request, context): AsyncIterable<AgentRuntimeEvent> {
  if (request.runId === config.nativeRunId) {
    send({ type: "native_tools", names: request.tools.map((tool) => tool.name) });
    yield {
      type: "tool",
      name: "delegate_external_execution",
      args: { request: config.delegationRequest ?? fixtureRequest },
      executionId: "native-delegation",
    };
    yield { type: "done", text: "Delegated." };
    return;
  }
  const run = await runAsSystem("inspect fixture model's assigned task", () =>
    db.prisma.run.findUniqueOrThrow({ where: { id: request.runId }, include: { task: true } }),
  );
  if (run.trigger !== "external_review") {
    yield* original(request, context);
    return;
  }
  send({ type: "review_started", runId: run.id });
  if (config.reviewMode === "fail") throw new Error("Fixture review failed");
  if (config.reviewMode !== "finish") {
    const input = JSON.parse(
      run.task.prompt.slice(run.task.prompt.lastIndexOf("\n") + 1),
    ) as Record<string, unknown>;
    const { evidence: _evidence, ...decision } = input;
    const execution = await runAsSystem("inspect fixture decision plan", () =>
      db.prisma.externalExecution.findUniqueOrThrow({ where: { id: String(input.executionId) } }),
    );
    const kind =
      config.initialDecision && !execution.predecessorId && !input.actionId
        ? config.initialDecision
        : config.targetsModule
          ? "block"
          : "accept";
    yield {
      type: "tool",
      name: "external_execution_status",
      args: { executionId: input.executionId },
      executionId: `review-status:${run.id}`,
    };
    yield {
      type: "tool",
      name: "external_execution_decide",
      args: {
        ...decision,
        kind,
        ...(kind === "redirect" || kind === "request_review"
          ? { targetBotId: config.targetBotId }
          : {}),
        reason: "Reviewed deterministic fixture evidence",
      },
      executionId: `review-decision:${run.id}`,
    };
  }
  yield { type: "done", text: "Review completed." };
};
const handlers = createBackgroundJobHandlers({
  prisma: db.prisma,
  jobs: handles.jobs,
  executor: handles.executor,
  events: {},
  externalExecutions: service,
  workerId: "ea-fixture-worker",
} as unknown as Parameters<typeof createBackgroundJobHandlers>[0]);
const host = new GraphileJobWorkerHost(db.pool, { concurrency: 4, pollInterval: 25 });
await host.start(handlers as BackgroundJobHandlers);
send({ type: "ready" });
process.on(
  "message",
  async (message: {
    command?: string;
    actor?: ExternalActor;
    input?: unknown;
    toolCallId?: string;
  }) => {
    try {
      if (message.command === "resume") pause.resolve();
      if (message.command === "admit" && message.actor) {
        const actor = message.actor;
        const receipt = await runAsTenant({ spaceId: actor.spaceId, userId: actor.userId }, () =>
          service.admit(actor, message.toolCallId!, message.input),
        );
        send({ type: "admitted", ...receipt });
      }
      if (
        message.command === "recover_admission" &&
        message.input &&
        typeof message.input === "string"
      ) {
        await service.recoverAdmission(message.input);
        send({ type: "recovered" });
      }
      if (message.command === "reconcile") {
        await service.reconcile();
        send({ type: "reconciled" });
      }
      if (message.command === "stop") {
        await host.stop();
        await handles.stop();
        await db.prisma.$disconnect();
        await db.pool.end();
        send({ type: "stopped" });
        process.disconnect();
      }
    } catch (error) {
      send({ type: "error", error: error instanceof Error ? error.message : String(error) });
    }
  },
);
