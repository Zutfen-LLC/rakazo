import { createDb, migrateContent, runAsSystem } from "@rakazo/db";
import { afterEach, describe, expect, it } from "vitest";
import type { RunContext } from "../runs/assembly/run-context.js";
import { applyTool } from "../runs/tools/run-tools.js";
import { decideExternalExecution } from "./decisions.js";
import { externalExecutionTools } from "./external-execution.tool-definition.js";
import { externalDatabaseFixture, postgresAvailable } from "./postgres.test-support.js";

const describePostgres = postgresAvailable ? describe : describe.skip;
describePostgres("external execution encrypted custody (PostgreSQL)", () => {
  let f: Awaited<ReturnType<typeof externalDatabaseFixture>>;
  afterEach(async () => {
    await f?.close();
  });

  it("seals requests, evidence, reasons and fixture observations while native review and replay survive data-key rotation", async () => {
    f = await externalDatabaseFixture({ encryptContent: true });
    await f.enable();
    const secretText = "Private disposable fixture context";
    const receipt = await f.admit({ objective: secretText, toolCallId: "encrypted-call" });
    await f.dispatch(receipt.executionId, {
      ...f.deps.executor,
      inspect: async () => ({
        outcome: "success",
        effectCertainty: "confirmed",
        summary: secretText,
        sourceVersion: "private-result:1",
      }),
    });
    const review = (await f.review(receipt.executionId))!;
    const input = { ...review.input, kind: "block", reason: secretText };
    const decision = await f.tenant(review.actor, () =>
      decideExternalExecution(f.deps, review.actor, "encrypted-block", input),
    );
    const raw = await f.db.$queryRaw<
      Array<{
        request: string;
        evidence: string;
        decision: string;
        action: string;
        observation: string;
        prompt: string;
      }>
    >`
      SELECT e.request::text AS request, o.evidence::text AS evidence, d.reason AS decision,
        a.reason AS action, j.observation::text AS observation, t.prompt
      FROM external_executions e JOIN external_execution_outcomes o ON o."executionId" = e.id
      JOIN external_execution_decisions d ON d."executionId" = e.id
      JOIN external_execution_actions a ON a."decisionId" = d.id
      JOIN external_execution_fixture_receipts j ON j."executionId" = e.id
      JOIN runs r ON r.id = d."runId" JOIN tasks t ON t.id = r."taskId"
      WHERE e.id = ${receipt.executionId}`;
    expect(raw).toHaveLength(1);
    for (const value of Object.values(raw[0]!)) {
      expect(value).not.toContain(secretText);
      expect(value).toContain("rkz1:");
    }
    expect(raw[0]!.observation).not.toContain("Deterministic evaluation completed.");
    expect(
      (
        await f.db.task.findUniqueOrThrow({
          where: {
            id: (await f.db.run.findUniqueOrThrow({ where: { id: review.actor.runId } })).taskId,
          },
        })
      ).prompt,
    ).toContain(secretText);
    const ctx = {
      deps: { externalExecutions: f.service },
      run: { ...review.actor, trigger: "external_review" },
      runId: review.actor.runId,
      workerId: review.actor.lease.owner,
      fence: review.actor.lease.fence,
      context: { signal: new AbortController().signal },
      state: {},
      source: {},
      tools: {
        disabled: new Set(),
        offered: externalExecutionTools,
        builtins: externalExecutionTools,
      },
    } as unknown as RunContext;
    const before = await f.tenant(review.actor, () =>
      applyTool(
        ctx,
        "external_execution_status",
        { executionId: receipt.executionId },
        "encrypted-status",
      ),
    );
    expect(before).toMatchObject({
      request: { objective: secretText },
      outcomes: [{ evidence: { summary: secretText } }],
    });
    const digest = (
      await f.db.externalExecutionDecision.findUniqueOrThrow({ where: { id: decision.decisionId } })
    ).digest;
    await runAsSystem("rotate disposable external custody content", async () => {
      await f.app.contentKeys.rotate(f.a.spaceId);
      const progress = await migrateContent(f.app.prisma, { mode: "reencrypt" });
      for (const table of [
        "external_executions",
        "external_execution_outcomes",
        "external_execution_decisions",
        "external_execution_actions",
        "external_execution_fixture_receipts",
      ])
        expect(progress.find((p) => p.table === table)?.updated).toBe(1);
    });
    expect(
      (await f.admit({ objective: secretText, toolCallId: "encrypted-call" })).executionId,
    ).toBe(receipt.executionId);
    expect(
      (
        await f.tenant(review.actor, () =>
          decideExternalExecution(f.deps, review.actor, "encrypted-block", input),
        )
      ).decisionId,
    ).toBe(decision.decisionId);
    expect(
      (
        await f.db.externalExecutionDecision.findUniqueOrThrow({
          where: { id: decision.decisionId },
        })
      ).digest,
    ).toBe(digest);
    const after = await f.tenant(review.actor, () =>
      applyTool(
        ctx,
        "external_execution_status",
        { executionId: receipt.executionId },
        "rotated-status",
      ),
    );
    expect(after).toMatchObject(before as object);
    await expect(
      f.db.externalExecution.update({
        where: { id: receipt.executionId },
        data: { request: { changed: true } },
      }),
    ).rejects.toThrow("immutable");
    await expect(
      f.db.externalExecutionDecision.update({
        where: { id: decision.decisionId },
        data: { reason: "Changed" },
      }),
    ).rejects.toThrow("append only");
    await expect(
      f.tenant(f.a, () =>
        f.app.prisma.$transaction(async (tx) => {
          await tx.$queryRaw`SELECT set_config('app.content_rewrite', 'on', true)`;
          await tx.externalExecution.update({
            where: { id: receipt.executionId },
            data: { request: { changed: true } },
          });
        }),
      ),
    ).rejects.toThrow("immutable");
  });

  it("migrates existing plaintext receipts without changing immutable digests or deferred review custody", async () => {
    f = await externalDatabaseFixture({ encryptContent: false });
    await f.enable();
    const receipt = await f.admit({
      objective: "Legacy fixture context",
      toolCallId: "legacy-call",
    });
    await f.dispatch(receipt.executionId);
    const encrypted = createDb(process.env.DATABASE_URL!, { encryptContent: true });
    try {
      await runAsSystem("migrate disposable retained external receipts", () =>
        migrateContent(encrypted.prisma, { mode: "encrypt" }),
      );
      const raw = await f.db.$queryRaw<
        Array<{ request: string }>
      >`SELECT request::text AS request FROM external_executions WHERE id = ${receipt.executionId}`;
      expect(raw[0]!.request).not.toContain("Legacy fixture context");
      const status = await f.tenant(f.a, () => f.service.status(f.a, receipt.executionId));
      expect(status.request?.objective).toBe("Legacy fixture context");
      expect(status.obligations).toHaveLength(1);
      expect(
        (await f.admit({ objective: "Legacy fixture context", toolCallId: "legacy-call" }))
          .executionId,
      ).toBe(receipt.executionId);
    } finally {
      await encrypted.prisma.$disconnect();
      await encrypted.pool.end();
    }
  });
});
