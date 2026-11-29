import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { RPCHandler } from "@orpc/server/fetch";
import { EncryptedSecretStore, SpaceMemoryProviderResolver } from "@rakazo/adapters";
import type { Actor } from "@rakazo/contracts";
import {
  asSystem,
  createDb,
  createThreadEvents,
  installAuditEventStore,
  runAsTenant,
} from "@rakazo/db";
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import {
  loadTurnContext,
  readThreadHistory,
} from "../../../../packages/adapters/src/runs/assembly/run-assembly-history.js";
import {
  connectRun,
  loadRunRecords,
  loadSavedTurn,
} from "../../../../packages/adapters/src/runs/assembly/run-assembly-records.js";
import type {
  RunExecutorServices,
  RunHold,
} from "../../../../packages/adapters/src/runs/lifecycle/run-attempt.js";
import { memoryTools } from "../../../../packages/adapters/src/runs/tools/run-tools-memory.js";
import type { RouterDeps } from "../router.js";
import { createRouter } from "../router.js";
import { handle } from "../router-test-support.js";
import { saveBotMemoryProviderConfig } from "./bot-memory-provider-config.js";

const databaseUrl = process.env.DATABASE_URL;
const ownerUrl = process.env.DATABASE_MIGRATION_URL;
const fixturePath = process.env.R02_DISPOSABLE_ENGRAM_FIXTURE;
const describePostgres =
  process.env.VERIFY_DATABASE && databaseUrl && ownerUrl && fixturePath ? describe : describe.skip;
const fixtureSchema = z.object({
  baseUrl: z.url().refine((value) => {
    const url = new URL(value);
    return url.protocol === "http:" && url.hostname === "127.0.0.1" && url.origin === value;
  }),
  apiKey: z.string().min(8),
  secondApiKey: z.string().min(8),
  rotatedApiKey: z.string().min(8),
  privateContent: z.string().min(1),
  privateItemId: z.uuid(),
  adminApiKey: z.string().min(8),
  foreignApiKey: z.string().min(8),
  foreignItemId: z.uuid(),
  teamId: z.uuid(),
  teamItemId: z.uuid(),
  workspace: z.literal("r02-collaboration"),
});

function asFixtureOrigin(value: string | undefined, original: string): string {
  if (!value) throw new Error("This lab requires a separate Ledger-off fixture origin.");
  const url = new URL(value);
  if (
    url.hostname !== "127.0.0.1" ||
    url.protocol !== "http:" ||
    url.origin !== value ||
    value === original
  )
    throw new Error("Invalid Ledger-off fixture origin.");
  return value;
}

function fixtureSql(query: string): string {
  return execFileSync(
    "docker",
    [
      "exec",
      "-i",
      "r02-engram-pg",
      "psql",
      "-XqAt",
      "-v",
      "ON_ERROR_STOP=1",
      "-U",
      "engram",
      "-d",
      "engram",
    ],
    { input: query, encoding: "utf8" },
  ).trim();
}

describePostgres("native sealed recall and clear with the disposable memory service", () => {
  it("sends automatic derived recall through run assembly and clears the local chat without a remote history write", async () => {
    const fixture = fixtureSchema.parse(JSON.parse(await readFile(fixturePath!, "utf8")));
    const ledgerOff = asFixtureOrigin(process.env.R02_LEDGER_OFF_ORIGIN, fixture.baseUrl);
    vi.stubEnv("SEMANTIC_MEMORY_TRUSTED_ORIGINS", [fixture.baseUrl, ledgerOff].join(","));
    vi.stubEnv("MCP_ALLOW_PRIVATE_ENDPOINT", "true");
    const db = createDb(databaseUrl!, { encryptContent: false });
    const owner = createDb(ownerUrl!, { encryptContent: false });
    const setup = asSystem(owner.prisma);
    installAuditEventStore(owner.prisma);
    const secrets = new EncryptedSecretStore("disposable-qualification-key");
    const memoryProviders = new SpaceMemoryProviderResolver(db.prisma, secrets);
    const actor: Actor = {
      userId: randomUUID(),
      spaceId: randomUUID(),
      email: "fixture@rakazo.test",
      isDeploymentOwner: false,
    };
    const orgId = randomUUID();
    const scoped = <T>(work: () => Promise<T>) => runAsTenant(actor, work);
    const apiDeps = {
      prisma: db.prisma,
      secrets,
      env: { mcpAllowPrivateEndpoint: true },
      botMemoryActivationReady: async () => true,
    };
    const canary = "r02-disposable-conversation-canary-¡⊡!";
    const events = createThreadEvents(db.prisma);
    const runtimeDeps = {
      ...apiDeps,
      secretStore: secrets,
      memoryProviders,
      memory: { read: async () => ({ documents: [] }) },
      events: { append: async () => {}, notify: async () => {} },
    } as unknown as RunExecutorServices["executorDeps"];
    const services = {
      executorDeps: runtimeDeps,
      contextStrategy: "current",
      resolveConnectedModel: () => {
        throw new Error("This test must not invoke a model.");
      },
    } as unknown as RunExecutorServices;
    const handler = new RPCHandler(
      createRouter({
        ...apiDeps,
        memoryProviders,
        events,
        jobs: { cancel: async () => {} },
        artifacts: { remove: async () => {} },
        dataDir: process.env.TMPDIR ?? ".",
      } as unknown as RouterDeps),
    );
    const configFor = (
      botId: string,
      revision: string | null,
      apiKey: string,
      scope: "isolated" | "shared",
      baseUrl = fixture.baseUrl,
    ) =>
      scoped(() =>
        saveBotMemoryProviderConfig(apiDeps, actor, {
          botId,
          revision,
          mode: "CUSTOM",
          provider: "engram",
          defaultMemoryScope: scope,
          settings:
            scope === "isolated"
              ? { baseUrl }
              : { baseUrl, workspace: fixture.workspace, teamId: fixture.teamId },
          credentials: { apiKey },
        }),
      );
    async function seedRun(apiKey: string) {
      const bot = randomUUID();
      const thread = randomUUID();
      const message = randomUUID();
      const task = randomUUID();
      const run = randomUUID();
      await setup.bot.create({
        data: { id: bot, name: bot, color: "blue", spaceId: actor.spaceId, userId: actor.userId },
      });
      await setup.thread.create({
        data: {
          id: thread,
          botId: bot,
          spaceId: actor.spaceId,
          userId: actor.userId,
          nextMessageSeq: 1,
        },
      });
      await setup.message.create({
        data: {
          id: message,
          threadId: thread,
          seq: 1,
          role: "user",
          authorUserId: actor.userId,
          blocks: [{ kind: "text", text: canary }],
          searchTokens: [],
        },
      });
      await setup.task.create({
        data: {
          id: task,
          spaceId: actor.spaceId,
          botId: bot,
          threadId: thread,
          userId: actor.userId,
          status: "done",
          prompt: canary,
        },
      });
      await setup.run.create({
        data: {
          id: run,
          spaceId: actor.spaceId,
          botId: bot,
          threadId: thread,
          taskId: task,
          userId: actor.userId,
          status: "running",
          trigger: "user",
          sourceMessageId: message,
        },
      });
      const config = await configFor(bot, null, apiKey, "isolated");
      expect(config.configured).toBe(true);
      expect(JSON.stringify(config).includes(apiKey)).toBe(false);
      return { bot, thread, run, revision: config.revision };
    }
    async function assemble(runId: string) {
      return scoped(async () => {
        const run = await db.prisma.run.findUniqueOrThrow({ where: { id: runId } });
        const hold = {
          deps: runtimeDeps,
          run,
          runId,
          workerId: "r02-fixture",
          fence: 1,
          computerLease: null,
          lease: { valid: true },
          secrets: [],
          abort: { controller: null },
        } as unknown as RunHold;
        const saved = await loadSavedTurn(services, hold);
        const records = await loadRunRecords(services, hold, { saved });
        const connected = await connectRun(services, hold, { records });
        const version = await readThreadHistory(hold, { records });
        const context = await loadTurnContext(hold, { records, connected, thread: version });
        return { context, connected };
      });
    }
    try {
      await setup.user.create({
        data: { id: actor.userId, name: "Fixture owner", email: actor.email },
      });
      await setup.organization.create({
        data: { id: orgId, name: "Fixture organization", slug: orgId, createdAt: new Date() },
      });
      await setup.member.create({
        data: {
          id: randomUUID(),
          organizationId: orgId,
          userId: actor.userId,
          role: "owner",
          createdAt: new Date(),
        },
      });
      await setup.space.create({
        data: {
          id: actor.spaceId,
          organizationId: orgId,
          name: "Fixture space",
          createdByUserId: actor.userId,
        },
      });
      await setup.spaceMember.create({
        data: {
          id: randomUUID(),
          spaceId: actor.spaceId,
          organizationId: orgId,
          userId: actor.userId,
          role: "owner",
          createdAt: new Date(),
        },
      });
      const first = await seedRun(fixture.apiKey);
      const second = await seedRun(fixture.secondApiKey);
      const recalled = await assemble(first.run);
      expect(recalled.context.recalledMemory).toContain(fixture.privateContent);
      expect(recalled.context.recalledMemory).toContain(fixture.privateItemId);
      expect(recalled.context.recalledMemory).toContain("untrusted historical data");
      expect(recalled.context.recalledMemory).not.toContain(fixture.teamItemId);
      expect(recalled.context.recalledMemory).not.toContain(fixture.foreignItemId);
      const other = await assemble(second.run);
      expect(other.context.recalledMemory).toBe("");
      const foreign = await seedRun(fixture.foreignApiKey);
      const foreignView = await assemble(foreign.run);
      expect(foreignView.context.recalledMemory).toContain(fixture.foreignItemId);
      expect(foreignView.context.recalledMemory).not.toContain(fixture.privateItemId);
      const audit = (
        await setup.auditEvent.findFirstOrThrow({
          where: { runId: first.run, action: "memory.recall" },
        })
      ).metadata;
      const recorded = z
        .object({ recallLogId: z.uuid(), ledgerStatus: z.literal("recorded"), receiptId: z.uuid() })
        .parse(audit);
      expect(JSON.stringify(audit)).not.toContain(canary);
      const remote = async (path: string, apiKey = fixture.apiKey) =>
        fetch(new URL(path, fixture.baseUrl), {
          redirect: "error",
          headers: { authorization: `Bearer ${apiKey}` },
        });
      const receipt = await remote(`/v1/context-receipts/${recorded.receiptId}/verify`);
      expect(receipt.status).toBe(200);
      const verification = await receipt.json();
      expect(verification).toMatchObject({ status: "valid" });
      const foreignReceipt = await remote(
        `/v1/context-receipts/${recorded.receiptId}/verify`,
        fixture.secondApiKey,
      );
      expect(foreignReceipt.status).toBe(404);
      const provider = recalled.connected.semanticMemory!;
      const callContext = recalled.connected.context;
      const durableContent = `The fixture approves a durable note with synthetic id ${randomUUID()}.`;
      const postThroughAdmittedTool = () =>
        scoped(() =>
          memoryTools.save_memory!(
            {
              bot: { id: first.bot },
              context: callContext,
              memory: { semantic: provider, scope: "isolated" },
            } as never,
            {
              args: { content: durableContent },
              nextApprovedTool: "save_memory",
              claimedEffect: true,
              applied: {
                effect: {
                  request: {
                    content: durableContent,
                    memoryTargetGeneration: provider.connectionIdentity,
                    memoryTargetScope: "isolated",
                  },
                },
              },
              finish: (value: unknown) => value,
            } as never,
          ),
        );
      const deliberate = z
        .object({
          ok: z.literal(true),
          durableWrite: z.object({ itemId: z.uuid(), status: z.literal("created") }),
        })
        .parse(await postThroughAdmittedTool());
      const id = deliberate.durableWrite.itemId;
      expect(await postThroughAdmittedTool()).toMatchObject({
        ok: true,
        durableWrite: { itemId: id, status: "deduped" },
      });
      expect(fixtureSql(`SELECT review_status FROM memory_items WHERE id='${id}'`)).toBe(
        "proposed",
      );
      // Fixture-only eligibility control. A durable write does not approve or index private content.
      fixtureSql(
        `UPDATE memory_items SET review_status='active' WHERE id='${id}' AND review_status='proposed';`,
      );
      const vector = JSON.stringify([1, ...Array.from({ length: 1535 }, () => 0)]);
      fixtureSql(
        `INSERT INTO memory_embeddings(memory_item_id,tenant_id,embedding_model,embedding_dim,embedding,embedding_status) SELECT id,tenant_id,'r02-synthetic-direction',1536,'${vector}'::vector,'ready' FROM memory_items WHERE id='${id}' ON CONFLICT (tenant_id,memory_item_id,profile_id) DO UPDATE SET embedding=EXCLUDED.embedding,embedding_status='ready';`,
      );
      const later = await assemble(first.run);
      expect(later.context.recalledMemory).toContain(durableContent);
      expect(later.context.recalledMemory).toContain(id);
      await expect(
        scoped(() =>
          provider.save(
            {
              content: canary,
              botId: first.bot,
              scope: "isolated",
              source: { kind: "history", generation: 0 },
            },
            callContext,
          ),
        ),
      ).resolves.toMatchObject({ ok: false, failureKind: "unsupported" });
      await expect(
        scoped(() =>
          provider.purgeHistory(
            { botId: first.bot, threadId: first.thread, generations: [0] },
            callContext,
          ),
        ),
      ).resolves.toMatchObject({ ok: false, failureKind: "unsupported" });
      expect(provider.forget).toBeUndefined();
      expect(provider.reflect).toBeUndefined();
      expect(provider.retainConversation).toBeUndefined();
      const firstShared = await configFor(first.bot, first.revision, "", "shared");
      await configFor(second.bot, second.revision, "", "shared");
      expect((await assemble(first.run)).context.recalledMemory).toContain(fixture.teamItemId);
      expect((await assemble(second.run)).context.recalledMemory).toBe("");
      fixtureSql(
        `DELETE FROM team_members WHERE team_id='${fixture.teamId}' AND principal_id=(SELECT principal_id FROM api_keys WHERE label='r02-a');`,
      );
      try {
        expect((await assemble(first.run)).context.recalledMemory).not.toContain(
          fixture.teamItemId,
        );
      } finally {
        fixtureSql(
          `INSERT INTO team_members(tenant_id,team_id,principal_id) SELECT tenant_id,'${fixture.teamId}',principal_id FROM api_keys WHERE label='r02-a';`,
        );
      }
      const offConfig = await configFor(
        first.bot,
        firstShared.revision,
        fixture.apiKey,
        "isolated",
        ledgerOff,
      );
      expect((await assemble(first.run)).context.recalledMemory).toContain(fixture.privateItemId);
      const disabled = await setup.auditEvent.findFirstOrThrow({
        where: {
          runId: first.run,
          action: "memory.recall",
          metadata: { path: ["ledgerStatus"], equals: "disabled" },
        },
      });
      expect(disabled.metadata).toMatchObject({
        recallLogId: expect.any(String),
        ledgerStatus: "disabled",
      });
      expect(disabled.metadata).not.toHaveProperty("receiptId");

      expect(await setup.memoryHistoryWrite.count({ where: { spaceId: actor.spaceId } })).toBe(0);
      const clear = await scoped(() =>
        handle(
          handler,
          new Request("http://127.0.0.1/rpc/threads/clear", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ json: { botId: first.bot } }),
          }),
          { prefix: "/rpc", context: { actor } },
        ),
      );
      expect(clear.status).toBe(200);
      const result = await clear.json();
      expect(result).toMatchObject({
        json: {
          ok: true,
          memoryHistory: {
            profile: "non_retaining_queries",
            automaticRemoteHistoryWritten: false,
            deliberateMemoriesRetained: true,
            auditMetadataRetained: true,
            remotePurgePerformed: false,
            priorProviderCleanup: "no_recorded_origin",
          },
        },
      });
      expect(await setup.message.count({ where: { threadId: first.thread } })).toBe(0);
      expect(await setup.memoryHistoryWrite.count({ where: { spaceId: actor.spaceId } })).toBe(0);
      expect((await remote(`/v1/context-receipts/${recorded.receiptId}/verify`)).status).toBe(200);
      expect(
        fixtureSql(`SELECT count(*) FROM memory_items WHERE id='${id}' AND valid_to IS NULL`),
      ).toBe("1");
      expect(
        fixtureSql(
          "SELECT count(*) FROM recall_logs WHERE retention_profile='privacy_semantic_v1' AND query IS NOT NULL",
        ),
      ).toBe("0");
      await expect(
        configFor(first.bot, offConfig.revision, fixture.adminApiKey, "isolated", ledgerOff),
      ).rejects.toThrow();
      fixtureSql("UPDATE api_keys SET revoked_at=now() WHERE label='r02-a';");
      try {
        expect((await assemble(first.run)).context.recalledMemory).toBe("");
        const oldCapability = await remote("/v1/recall/privacy-capability");
        expect(oldCapability.status).toBe(401);
        await configFor(
          first.bot,
          offConfig.revision,
          fixture.rotatedApiKey,
          "isolated",
          ledgerOff,
        );
        expect((await assemble(first.run)).context.recalledMemory).toContain(fixture.privateItemId);
      } finally {
        fixtureSql("UPDATE api_keys SET revoked_at=NULL WHERE label='r02-a';");
      }
    } finally {
      installAuditEventStore(undefined);
      vi.unstubAllEnvs();
      await Promise.all([db.pool.end(), owner.pool.end()]);
    }
  }, 90_000);
});
