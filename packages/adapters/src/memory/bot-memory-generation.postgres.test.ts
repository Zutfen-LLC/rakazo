import { generateKeyPairSync, randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentRunRequest } from "@rakazo/adapter-kit";
import {
  answerRunInput,
  asSystem,
  botMemoryActivationStatus,
  createDb,
  createThreadEvents,
  describeRowSecurity,
  installAuditEventStore,
  lockRows,
  Prisma,
  runAsSystem,
  runAsTenant,
} from "@rakazo/db";
import { describe, expect, it, vi } from "vitest";
import {
  claimApprovedEffect,
  isApprovalPausedResult,
  resolveDuplicateEffectGate,
} from "../approvals/approval-effect.js";
import { InMemoryRealtimeFanout } from "../notifications/realtime.js";
import { FakeSandboxProvider } from "../providers/computer/fake/fake-sandbox.js";
import { assemblyTiming } from "../runs/assembly/assembly-timing.js";
import { recalledMemoryHistory } from "../runs/assembly/run-assembly-context.js";
import { loadTurnContext } from "../runs/assembly/run-assembly-history.js";
import { connectRun } from "../runs/assembly/run-assembly-records.js";
import { createRunExecutor } from "../runs/executor/executor.js";
import { memoryTools, privateMemorySaveApproval } from "../runs/tools/run-tools-memory.js";
import { ScriptedAgentRuntime } from "../runtime/scripted-runtime.js";
import { EncryptedSecretStore } from "../secrets/secrets.js";
import { LocalAgentHomeStore } from "../storage/home.js";
import {
  memoryProviderPrincipalBinding,
  SpaceMemoryProviderResolver,
} from "./memory-provider-factory.js";

const url = process.env.DATABASE_URL;
const ownerUrl = process.env.DATABASE_MIGRATION_URL;
const suite = process.env.VERIFY_DATABASE && url && ownerUrl ? describe : describe.skip;

suite("bot memory authority on an attested runtime", () => {
  it("admits only the current owner-direct run and the exact claimed save", async ({ skip }) => {
    const db = createDb(url!, { encryptContent: false });
    const owner = createDb(ownerUrl!, { encryptContent: false });
    const o = asSystem(owner.prisma);
    const org = randomUUID();
    const spaceId = randomUUID();
    const userId = randomUUID();
    const botId = randomUUID();
    const threadId = randomUUID();
    const message = randomUUID();
    const runId = randomUUID();
    const secret = randomUUID();
    const tenant = randomUUID();
    const principal = randomUUID();
    const revision = randomUUID();
    const actor = { spaceId, userId };
    const profileKey = { botId_spaceId: { botId, spaceId } };
    const baseUrl = "http://127.0.0.1:1";
    const settings = {
      baseUrl,
      endpointTrust: "private",
      bindingTenant: tenant,
      bindingPrincipal: principal,
    };
    const apiKey = "eng_example_fixture_only";
    const receiptId = randomUUID();
    const publicKey = generateKeyPairSync("rsa", {
      modulusLength: 2048,
      publicKeyEncoding: { type: "spki", format: "der" },
      privateKeyEncoding: { type: "pkcs8", format: "pem" },
    }).publicKey.toString("base64");
    const calls: string[] = [];
    const writes: unknown[] = [];
    try {
      // Ordinary CI fixtures do not confer deployment attestation. This test needs a
      // dedicated database with the migration owner and attested restricted login.
      if (
        (await runAsSystem("check fixture activation", () =>
          botMemoryActivationStatus(db.prisma),
        )) !== "ready"
      ) {
        skip();
        return;
      }
      const security = await describeRowSecurity(db.prisma);
      expect(security.enforced).toBe(true);
      await o.user.create({
        data: { id: userId, email: `${userId}@example.test`, name: "Memory fixture" },
      });
      await o.organization.create({
        data: { id: org, name: "Fixture organization", slug: org, createdAt: new Date() },
      });
      await o.member.create({
        data: {
          id: randomUUID(),
          organizationId: org,
          userId,
          role: "owner",
          createdAt: new Date(),
        },
      });
      await o.space.create({
        data: { id: spaceId, organizationId: org, createdByUserId: userId, name: "Fixture Space" },
      });
      await o.spaceMember.create({
        data: {
          id: randomUUID(),
          organizationId: org,
          spaceId,
          userId,
          role: "owner",
          createdAt: new Date(),
        },
      });
      await o.bot.create({
        data: { id: botId, spaceId, userId, name: "Fixture bot", color: "blue" },
      });
      await o.thread.create({ data: { id: threadId, botId, spaceId, userId, nextMessageSeq: 2 } });
      await o.message.create({
        data: {
          id: message,
          threadId,
          role: "user",
          seq: 1,
          searchTokens: [],
          authorUserId: userId,
          blocks: [{ kind: "text", text: "Fixture query" }],
        },
      });
      await o.run.create({
        data: {
          id: runId,
          botId,
          threadId,
          prompt: "Fixture query",
          spaceId,
          userId,
          status: "running",
          trigger: "user",
          leaseFence: 1,
          sourceMessageId: message,
        },
      });
      await o.secret.create({
        data: {
          id: secret,
          kind: "bot-memory-provider",
          spaceId,
          userId,
          ciphertext: "fixture-sealed-value",
        },
      });
      await o.botMemoryConnection.create({
        data: {
          botId,
          spaceId,
          mode: "CUSTOM",
          revision,
          secretId: secret,
          settings,
          provider: "engram",
          principalBinding: memoryProviderPrincipalBinding("engram", settings),
        },
      });

      vi.stubEnv("MCP_ALLOW_PRIVATE_ENDPOINT", "true");
      vi.stubEnv("SEMANTIC_MEMORY_TRUSTED_ORIGINS", baseUrl);
      vi.stubGlobal("fetch", async (input: string, init?: RequestInit) => {
        const parsed = new URL(input);
        expect(parsed.origin).toBe(baseUrl);
        calls.push(parsed.pathname);
        switch (parsed.pathname) {
          case "/whoami":
            return Response.json({
              tenant_id: tenant,
              principal_id: principal,
              principal_type: "agent",
              api_key_id: randomUUID(),
              scopes: ["read", "write"],
            });
          case "/v1/recall/privacy-capability":
            return Response.json({
              contract: "semantic-recall-sealed-v1",
              ready: true,
              public_key: publicKey,
            });
          case "/v1/recall/privacy/v1":
            return Response.json({
              recall_log_id: randomUUID(),
              receipt_status: "recorded",
              receipt_id: receiptId,
              working_set: "not injected",
              item_count: 1,
              byte_count: 26,
              omitted_count: 0,
              items: [
                {
                  id: randomUUID(),
                  content: "The fixture likes tea.",
                  visibility: "private",
                  domain: { id: randomUUID(), type: "agent", owner_ref: principal },
                },
              ],
            });
          case "/v1/remember":
            writes.push(JSON.parse(String(init?.body)));
            return Response.json({ id: randomUUID(), status: "created" });
          default:
            throw new Error("Unexpected fixture request");
        }
      });
      const resolver = new SpaceMemoryProviderResolver(
        db.prisma,
        { load: async () => JSON.stringify({ apiKey }) },
        true,
      );
      const openAgainstWrongLogin = vi.fn(async () => JSON.stringify({ apiKey }));
      const wrongLogin = new SpaceMemoryProviderResolver(
        owner.prisma,
        { load: openAgainstWrongLogin },
        true,
      );
      await expect(wrongLogin.resolve(spaceId, { botId })).resolves.toBeNull();
      expect(openAgainstWrongLogin).not.toHaveBeenCalled();
      const resolve = () => runAsTenant(actor, () => resolver.resolve(spaceId, { botId }));
      await expect(
        runAsTenant({ ...actor, spaceId: randomUUID() }, () =>
          resolver.resolve(spaceId, { botId }),
        ),
      ).resolves.toBeNull();
      expect(await resolver.hasNonRetainingProfile(spaceId, botId)).toBe(true);
      const configured = await resolve();
      expect(configured?.provider.describe().id).toBe("engram");
      const provider = configured!.provider;
      expect(provider).not.toHaveProperty("retainConversation");
      expect(provider).not.toHaveProperty("indexNotes");
      const context = {
        ...actor,
        botId,
        runId,
        memoryRunFence: 1,
        operationId: runId,
        traceId: runId,
        signal: new AbortController().signal,
      };
      const request = { botId, query: "Fixture query", scope: "isolated" as const, limit: 2 };
      const recall = (
        changes: Partial<typeof context> = {},
        scope: "isolated" | "shared" = "isolated",
      ) => provider.recall({ ...request, scope }, { ...context, ...changes });
      for (const change of [
        { userId: randomUUID() },
        { spaceId: randomUUID() },
        { runId: randomUUID() },
        { memoryRunFence: 2 },
      ]) {
        await expect(recall(change)).resolves.toMatchObject({ ok: false });
      }
      await expect(recall({}, "shared")).resolves.toMatchObject({ ok: false });
      await expect(
        runAsTenant({ ...actor, userId: randomUUID() }, () => recall()),
      ).resolves.toMatchObject({ ok: false });
      await expect(provider.recall({ ...request, query: apiKey }, context)).resolves.toMatchObject({
        ok: false,
      });
      await o.message.update({ where: { id: message }, data: { authorUserId: null } });
      await expect(recall()).resolves.toMatchObject({ ok: false });
      await o.message.update({ where: { id: message }, data: { authorUserId: userId } });
      await o.run.update({ where: { id: runId }, data: { trigger: "routine" } });
      await expect(recall()).resolves.toMatchObject({ ok: false });
      await o.run.update({ where: { id: runId }, data: { trigger: "user" } });
      expect(calls).toEqual([]);
      let waitingRecall: ReturnType<typeof recall> | undefined;
      try {
        await o.$transaction(async (tx) => {
          const [holder] = await tx.$queryRaw<
            Array<{ pid: number }>
          >`SELECT pg_backend_pid() AS pid`;
          await lockRows(tx, { secrets: secret }, { spaceId });
          waitingRecall = recall();
          await vi.waitFor(async () => {
            const { rows } = await owner.pool.query(
              `SELECT 1 FROM pg_stat_activity
              WHERE datname = current_database() AND usename = $1
                AND $2 = ANY(pg_blocking_pids(pid))`,
              [security.role, holder!.pid],
            );
            expect(rows).toHaveLength(1);
          });
          // A rotation holding the secret must be able to take the later bot lock.
          await lockRows(tx, { bots: botId }, { spaceId, wait: "noWait" });
          await tx.bot.update({ where: { id: botId }, data: { memoryScope: "shared" } });
        });
      } finally {
        await waitingRecall;
      }
      await expect(waitingRecall).resolves.toMatchObject({ ok: false });
      expect(calls).toEqual([]);
      await o.bot.update({ where: { id: botId }, data: { memoryScope: null } });
      await expect(recall()).resolves.toMatchObject({
        ok: true,
        value: [{ memory: "The fixture likes tea." }],
        recallAudit: { receipt: { id: receiptId } },
      });
      expect(calls).toEqual(["/whoami", "/v1/recall/privacy-capability", "/v1/recall/privacy/v1"]);

      const turn = (trigger: "user" | "routine") =>
        runAsTenant(actor, async () => {
          const [bot, thread, run, sourceMessage] = await Promise.all([
            db.prisma.bot.findUniqueOrThrow({ where: { id: botId } }),
            db.prisma.thread.findUniqueOrThrow({ where: { id: threadId } }),
            db.prisma.run.findUniqueOrThrow({ where: { id: runId } }),
            db.prisma.message.findUniqueOrThrow({ where: { id: message } }),
          ]);
          const timing = assemblyTiming();
          const deps = {
            prisma: db.prisma,
            events: { append: async () => undefined },
            memory: { read: async () => ({ documents: [] }) },
            runtime: { describe: () => ({ capabilities: {} }) },
          };
          const hold = {
            deps,
            run: { ...run, trigger },
            runId,
            fence: 1,
            current: { startedAt: null },
            lease: { valid: true },
            computerLease: null,
            abort: {},
            secrets: [],
          } as never;
          const records = {
            bot,
            thread,
            conversationThread: thread,
            configuredMemory: configured,
            sourceMessage,
            task: { prompt: "Fixture query" },
            storedConnections: [],
          } as never;
          const connected = await connectRun({ executorDeps: deps } as never, hold, {
            records,
            timing,
          });
          const loaded = await loadTurnContext(hold, {
            records,
            timing,
            connected,
            thread: {
              compactedHistory: { history: [], usedLocalSummary: false },
              messages: [],
              threadContext: { includeSemanticRecall: true },
            } as never,
          });
          return recalledMemoryHistory(loaded.recalledMemories, []);
        });
      installAuditEventStore(db.prisma);
      const modelContext = await turn("user");
      expect(modelContext).toEqual([
        { role: "user", content: expect.stringContaining("The fixture likes tea.") },
      ]);
      expect(JSON.stringify(modelContext)).not.toContain(receiptId);
      const audit = await o.auditEvent.findFirst({
        where: { runId, threadId, action: "memory.recall" },
      });
      expect(audit?.metadata).toMatchObject({ receiptId, ledgerStatus: "recorded" });
      const prior = calls.length;
      expect(await turn("routine")).toEqual([]);
      expect(calls).toHaveLength(prior);

      const content = "A durable fixture fact.";
      await expect(
        provider.save({ botId, scope: "isolated", content, source: { kind: "durable" } }, context),
      ).resolves.toMatchObject({ ok: false });
      const ctx = {
        bot: { id: botId },
        context,
        secrets: [],
        memory: { semantic: provider, scope: "isolated" },
      } as never;
      const finish = async (result: unknown) => result;
      await expect(
        memoryTools.save_memory!(ctx, { args: { content }, finish } as never),
      ).resolves.toHaveProperty("error");
      expect(calls.filter((path) => path === "/v1/remember")).toHaveLength(0);
      const approval = privateMemorySaveApproval(ctx, { content })!;
      const effect = await o.externalEffect.create({
        data: {
          idempotencyKey: randomUUID(),
          spaceId,
          runId,
          kind: "save_memory",
          request: { ...approval },
          status: "approved",
        },
      });
      const claim = () => runAsTenant(actor, () => claimApprovedEffect(db.prisma, effect.id));
      expect(await claim()).toBe(true);
      expect(await claim()).toBe(false);
      const call = {
        args: { content },
        finish,
        applied: { effect },
        nextApprovedTool: "save_memory",
        claimedEffect: true,
      };
      await expect(
        memoryTools.save_memory!(ctx, { ...call, args: { content: "Changed text" } } as never),
      ).resolves.toHaveProperty("error");
      await o.externalEffect.update({
        where: { id: effect.id },
        data: {
          request: { ...approval, memoryTargetScope: "shared" },
        },
      });
      await expect(memoryTools.save_memory!(ctx, { ...call } as never)).resolves.toMatchObject({
        ok: false,
      });
      expect(calls.filter((path) => path === "/v1/remember")).toHaveLength(0);
      await o.externalEffect.update({
        where: { id: effect.id },
        data: { request: { ...approval } },
      });
      await expect(memoryTools.save_memory!(ctx, call as never)).resolves.toMatchObject({
        ok: true,
        durableWrite: { status: "created" },
      });
      await expect(memoryTools.save_memory!(ctx, call as never)).resolves.toHaveProperty("error");
      const interrupted = await runAsTenant(actor, async () => {
        const restarted = createDb(url!, { encryptContent: false });
        try {
          return await restarted.prisma.externalEffect.findUniqueOrThrow({
            where: { id: effect.id },
          });
        } finally {
          await restarted.pool.end();
        }
      });
      expect(resolveDuplicateEffectGate(interrupted, "save_memory").action).toBe("uncertain");
      expect(calls.filter((path) => path === "/v1/remember")).toHaveLength(1);

      const computer = await o.computer.create({
        data: { spaceId, userId, scopeKey: botId, homeKey: botId, kind: "fake", state: "running" },
      });
      await o.bot.update({ where: { id: botId }, data: { computerId: computer.id } });
      const approvalRun = await o.run.create({
        data: {
          botId,
          threadId,
          spaceId,
          userId,
          prompt: "Save the fixture fact.",
          trigger: "user",
          status: "queued",
          sourceMessageId: message,
        },
      });
      const dataDir = await mkdtemp(join(tmpdir(), "rakazo-memory-approval-"));
      try {
        const realtime = new InMemoryRealtimeFanout();
        const toolResults: unknown[] = [];
        const buildExecutor = (
          prisma: typeof db.prisma,
          attempt: string,
          args: { content: string },
        ) =>
          createRunExecutor({
            prisma,
            events: createThreadEvents(prisma, realtime),
            realtime,
            jobs: {
              enqueue: async () => undefined,
              enqueueIn: async () => undefined,
              cancel: async () => undefined,
              cancelIn: async () => undefined,
            },
            sandbox: new FakeSandboxProvider(),
            runtime: {
              describe: () => ({
                ...new ScriptedAgentRuntime().describe(),
                capabilities: { streaming: true, compaction: false, tools: true, scripted: false },
              }),
              abort: async () => undefined,
              async *run(request: AgentRunRequest) {
                const result = await request.executeTool!("save_memory", args, attempt);
                toolResults.push(result);
                if (!isApprovalPausedResult(result))
                  yield { type: "done" as const, text: "Finished." };
              },
            },
            home: new LocalAgentHomeStore(dataDir),
            memory: { read: async () => ({ documents: [] }) },
            memoryProviders: new SpaceMemoryProviderResolver(
              prisma,
              { load: async () => JSON.stringify({ apiKey }) },
              true,
            ),
            secretStore: new EncryptedSecretStore("fake-fixture-encryption-key"),
            secrets: [],
            deploymentModelKey: "fake-fixture-model-key",
            deploymentModelConfigured: true,
            dataDir,
          } as unknown as Parameters<typeof createRunExecutor>[0]);
        const runState = () => o.run.findUniqueOrThrow({ where: { id: approvalRun.id } });
        const effects = () =>
          o.externalEffect.findMany({ where: { runId: approvalRun.id, kind: "save_memory" } });
        const approvedContent = "The approval fixture likes green tea.";
        await runAsTenant(actor, () =>
          buildExecutor(db.prisma, "original-save", { content: approvedContent }).continueRun(
            approvalRun.id,
            "first-worker",
          ),
        );
        const waiting = await runState();
        expect(waiting.status, JSON.stringify({ toolResults, error: waiting.error })).toBe(
          "waiting_input",
        );
        expect(isApprovalPausedResult(toolResults[0])).toBe(true);
        const [pending, ...other] = await effects();
        expect(other).toEqual([]);
        expect(pending).toMatchObject({
          status: "intended",
          request: { ...approval, content: approvedContent },
        });
        const card = await o.message.findFirstOrThrow({
          where: {
            runId: approvalRun.id,
            role: "bot",
            blocks: { array_contains: [{ kind: "ask", approvalEffectId: pending!.id }] },
          },
        });
        expect(card.blocks).toContainEqual(
          expect.objectContaining({
            kind: "ask",
            approvalEffectId: pending!.id,
            status: "pending",
            detail: approvedContent,
            actions: [
              { id: "allow", label: "Allow once" },
              { id: "deny", label: "Deny" },
            ],
          }),
        );
        expect(writes).toHaveLength(1);
        const answer = (value: string) =>
          runAsTenant(actor, () =>
            answerRunInput(
              db.prisma,
              {
                spaceId,
                threadId,
                runId: approvalRun.id,
                messageId: card.id,
                approvalEffectId: pending!.id,
                answeredByUserId: userId,
                answer: value,
              },
              realtime,
            ),
          );
        await expect(answer("always")).resolves.toBe(false);
        await expect(answer("allow")).resolves.toBe(true);
        expect(await effects()).toMatchObject([{ id: pending!.id, status: "approved" }]);
        const fresh = createDb(url!, { encryptContent: false });
        try {
          await runAsTenant(actor, () =>
            buildExecutor(fresh.prisma, "resumed-save", {
              content: "Changed by the model",
            }).continueRun(approvalRun.id, "second-worker"),
          );
          expect(await effects()).toMatchObject([
            {
              id: pending!.id,
              status: "completed",
              result: { ok: true, durableWrite: { status: "created" } },
            },
          ]);
          expect(writes).toHaveLength(2);
          expect(writes[1]).toMatchObject({ content: approvedContent });
          // Re-drive the old invocation as a recovered attempt, not a no-op on a terminal run.
          await o.run.update({ where: { id: approvalRun.id }, data: { status: "queued" } });
          await runAsTenant(actor, () =>
            buildExecutor(fresh.prisma, "retry-save", { content: approvedContent }).continueRun(
              approvalRun.id,
              "third-worker",
            ),
          );
          expect(toolResults).toHaveLength(3);
          expect(toolResults[2]).toMatchObject({ ok: true, durableWrite: { status: "created" } });
          expect(await effects()).toHaveLength(1);
          expect(writes).toHaveLength(2);

          // Model the crash window after the provider accepted the write but before completion persisted.
          await o.externalEffect.update({
            where: { id: pending!.id },
            data: { status: "executing", result: Prisma.DbNull },
          });
          await o.run.update({ where: { id: approvalRun.id }, data: { status: "queued" } });
          await runAsTenant(actor, () =>
            buildExecutor(fresh.prisma, "interrupted-save", {
              content: approvedContent,
            }).continueRun(approvalRun.id, "recovery-worker"),
          );
          expect(toolResults[3]).toMatchObject({ uncertain: true });
          expect(await effects()).toMatchObject([{ id: pending!.id, status: "uncertain" }]);
          expect(writes).toHaveLength(2);
        } finally {
          await fresh.pool.end();
        }
      } finally {
        await rm(dataDir, { recursive: true, force: true });
      }

      await o.botMemoryConnection.update({
        where: profileKey,
        data: { mode: "DISABLED", revision: randomUUID() },
      });
      const before = calls.length;
      await expect(recall()).resolves.toMatchObject({ ok: false });
      await expect(resolve()).resolves.toBeNull();
      expect(calls).toHaveLength(before);
    } finally {
      installAuditEventStore(undefined);
      vi.unstubAllGlobals();
      vi.unstubAllEnvs();
      try {
        await o.auditEvent.deleteMany({ where: { organizationId: org, runId } });
        await o.organization.deleteMany({ where: { id: org } });
        await o.user.deleteMany({ where: { id: userId } });
      } finally {
        await Promise.all([db.pool.end(), owner.pool.end()]);
      }
    }
  }, 20_000);
});
