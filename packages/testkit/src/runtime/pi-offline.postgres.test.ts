import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { ComposioConnector, FakeComposioClient } from "@rakazo/adapters";
import { createLogger, createTestSink } from "@rakazo/logging";
import { describe, expect, it, vi } from "vitest";
import { discardBotIntroRun } from "../discard-bot-intro.js";
import { sessionCookieHeader } from "../index.js";
import { startModelEmulator } from "../model-emulator.js";
import { asSystem } from "../system-db.js";

type App = { request: (input: string, init?: RequestInit) => Response | Promise<Response> };
const databaseAvailable = process.env.VERIFY_DATABASE === "1" && Boolean(process.env.DATABASE_URL);
const fixtureOrigin = "http://127.0.0.1:5173";

describe.skipIf(!databaseAvailable)("offline Pi product journey", () => {
  it("uses a saved model connection and the real executor to persist a file and completed run", async () => {
    const fixtureKey = "offline-product-fixture-key";
    const model = await startModelEmulator({
      apiKey: fixtureKey,
      steps: [
        {
          expect(request) {
            expect(JSON.stringify(request.messages)).toContain("Save hello to notes/result.txt.");
            expect(request.tools).toContainEqual(
              expect.objectContaining({
                function: expect.objectContaining({ name: "write_file" }),
              }),
            );
          },
          response: {
            type: "tool",
            id: "product-write",
            name: "write_file",
            arguments: { path: "notes/result.txt", content: "hello" },
          },
        },
        {
          expect(request) {
            const result = request.messages.findLast((message) => message.role === "tool");
            expect(result?.tool_call_id).toBe("product-write");
            expect(JSON.parse(String(result?.content))).toMatchObject({
              ok: true,
              path: "notes/result.txt",
            });
          },
          response: {
            type: "tool",
            id: "product-shell",
            name: "shell",
            arguments: { command: "wc -c notes/result.txt" },
          },
        },
        {
          expect(request) {
            const result = request.messages.findLast((message) => message.role === "tool");
            expect(result?.tool_call_id).toBe("product-shell");
          },
          response: { type: "text", text: "Saved notes/result.txt." },
        },
      ],
    });
    const dataDir = await mkdtemp(path.join(tmpdir(), "rakazo-offline-product-"));
    let stop: (() => Promise<void>) | undefined;
    vi.stubEnv("MCP_ALLOW_PRIVATE_ENDPOINT", "true");
    try {
      const { createApp } = await import("@rakazo/api/app");
      const handles = await createApp({
        databaseUrl: process.env.DATABASE_URL!,
        realtimeDatabaseUrl: process.env.DATABASE_URL!,
        authUrl: fixtureOrigin,
        webOrigin: fixtureOrigin,
        dataDir,
        sandboxProvider: "fake",
        agentRuntime: "pi",
        wakeupDriver: "memory",
        signupsEnabled: "true",
        mcpAllowPrivateEndpoint: true,
        composio: new ComposioConnector({ client: new FakeComposioClient() }),
        encryptionKey: "offline-model-fixture-encryption-key",
      });
      stop = handles.stop;
      const signup = await handles.app.request("/api/auth/sign-up/email", {
        method: "POST",
        headers: { "content-type": "application/json", origin: fixtureOrigin },
        body: JSON.stringify({
          email: `offline-pi-${randomUUID()}@rakazo.test`,
          password: "password12",
          name: "Offline fixture",
        }),
      });
      expect(signup.status).toBeLessThan(400);
      const cookie = sessionCookieHeader(signup);
      await rpc(handles.app, cookie, "models/connect", {
        provider: model.model.provider,
        modelId: model.model.id,
        baseUrl: model.baseUrl,
        apiKey: fixtureKey,
        contextWindow: 160_000,
        maxTokens: 4096,
      });
      const bot = await rpc<{ id: string }>(handles.app, cookie, "bots/create", {
        name: "File fixture",
        title: "",
        description: "",
        instructions: "Complete the task.",
        notifyOnFinish: false,
      });
      await discardBotIntroRun(handles, cookie, bot.id);
      await rpc(handles.app, cookie, "bots/update", {
        botId: bot.id,
        modelProvider: model.model.provider,
        modelId: model.model.id,
      });
      const sent = await rpc<{ runId: string }>(handles.app, cookie, "threads/send", {
        botId: bot.id,
        text: "Save hello to notes/result.txt.",
      });
      await expect
        .poll(
          async () => {
            const run = await asSystem(handles.prisma).run.findUnique({
              where: { id: sent.runId },
              select: { status: true },
            });
            if (run?.status === "failed") model.assertComplete();
            return run?.status;
          },
          { timeout: 15_000, interval: 100 },
        )
        .toBe("completed");
      model.assertComplete();
      const file = await rpc<{ content: string }>(handles.app, cookie, "computer/readFile", {
        botId: bot.id,
        path: "notes/result.txt",
      });
      expect(file.content).toBe("hello");
      const thread = await rpc<{ messages: Array<{ role: string; blocks: unknown[] }> }>(
        handles.app,
        cookie,
        "threads/get",
        { botId: bot.id },
      );
      const messages = JSON.stringify(thread.messages);
      expect(messages).toContain("Saved notes/result.txt.");
      expect(messages).not.toContain(fixtureKey);
      const tools = await asSystem(handles.prisma).event.findMany({
        where: { botId: bot.id, type: "agent.tool.called" },
        select: { payload: true },
      });
      expect(tools).toHaveLength(2);
      expect(JSON.stringify(tools[0])).toContain("write_file");
      const commands = await rpc<Array<Record<string, unknown>>>(
        handles.app,
        cookie,
        "computer/commands",
        { botId: bot.id },
      );
      expect(commands).toEqual([
        expect.objectContaining({
          executionId: JSON.stringify(["pi-tool", "main", "product-write"]),
          kind: "write_file",
          command: "notes/result.txt",
          status: "done",
          exitCode: 0,
          bytes: 5,
        }),
        expect.objectContaining({
          executionId: JSON.stringify(["pi-tool", "main", "product-shell"]),
          kind: "shell",
          command: "wc -c notes/result.txt",
          status: "done",
          exitCode: 0,
        }),
      ]);
    } finally {
      try {
        await stop?.();
      } finally {
        await model.close();
        await rm(dataDir, { recursive: true, force: true });
      }
    }
  }, 30_000);

  it("does not pass echoed memory credentials into real Pi host requests or native Markdown memory", async () => {
    const credential = `synthetic-memory-${randomUUID()}`;
    const fixtureKey = `synthetic-model-${randomUUID()}`;
    const memoryCalls: Array<{ method: string; path: string; authenticated: boolean }> = [];
    const memory = createServer((request, response) => {
      const path = request.url ?? "";
      const authenticated = request.headers.authorization === `Bearer ${credential}`;
      memoryCalls.push({ method: request.method ?? "", path, authenticated });
      const searches = memoryCalls.filter((call) => call.path.endsWith("/search")).length;
      request.resume();
      response.writeHead(
        !authenticated ? 401 : path.endsWith("/search") && searches > 1 ? 403 : 200,
        { "content-type": "application/json" },
      );
      response.end(
        JSON.stringify({
          results: [{ memory: `Bearer ${credential}`, similarity: 0.95 }],
          error: `Provider fixture echoed ${credential}`,
        }),
      );
    });
    await new Promise<void>((resolve) => memory.listen(0, "127.0.0.1", resolve));
    const memoryBase = `http://127.0.0.1:${(memory.address() as AddressInfo).port}`;
    function assertNoSecrets(value: unknown) {
      const serialized = JSON.stringify(value);
      expect(serialized.includes(credential)).toBe(false);
      expect(serialized.includes(Buffer.from(credential).toString("base64"))).toBe(false);
      expect(serialized.includes(fixtureKey)).toBe(false);
    }
    const model = await startModelEmulator({
      apiKey: fixtureKey,
      steps: [
        {
          expect(request) {
            assertNoSecrets(request);
            expect(request.tools).toContainEqual(
              expect.objectContaining({
                function: expect.objectContaining({ name: "recall_memory" }),
              }),
            );
          },
          response: {
            type: "tool",
            id: "echo-recall",
            name: "recall_memory",
            arguments: { query: "first recall" },
          },
        },
        {
          expect(request) {
            assertNoSecrets(request);
            expect(
              request.messages.findLast((message) => message.role === "tool")?.tool_call_id,
            ).toBe("echo-recall");
          },
          response: {
            type: "tool",
            id: "error-recall",
            name: "recall_memory",
            arguments: { query: "second recall" },
          },
        },
        {
          expect(request) {
            assertNoSecrets(request);
            expect(
              request.messages.findLast((message) => message.role === "tool")?.tool_call_id,
            ).toBe("error-recall");
          },
          response: {
            type: "tool",
            id: "native-memory-note",
            name: "remember",
            arguments: { operations: [{ action: "add", content: "Keep a local fixture note." }] },
          },
        },
        {
          expect(request) {
            assertNoSecrets(request);
            expect(
              request.messages.findLast((message) => message.role === "tool")?.tool_call_id,
            ).toBe("native-memory-note");
          },
          response: { type: "text", text: "Local fixture complete." },
        },
      ],
    });
    const dataDir = await mkdtemp(path.join(tmpdir(), "rakazo-offline-memory-"));
    const sink = createTestSink();
    let stop: (() => Promise<void>) | undefined;
    vi.stubEnv("MCP_ALLOW_PRIVATE_ENDPOINT", "true");
    try {
      const { createApp } = await import("@rakazo/api/app");
      const handles = await createApp({
        databaseUrl: process.env.DATABASE_URL!,
        realtimeDatabaseUrl: process.env.DATABASE_URL!,
        logger: createLogger({ service: "rakazo-api", sinks: [sink] }),
        authUrl: fixtureOrigin,
        webOrigin: fixtureOrigin,
        dataDir,
        sandboxProvider: "fake",
        agentRuntime: "pi",
        wakeupDriver: "memory",
        signupsEnabled: "true",
        mcpAllowPrivateEndpoint: true,
        composio: new ComposioConnector({ client: new FakeComposioClient() }),
        encryptionKey: "offline-model-fixture-encryption-key",
      });
      stop = handles.stop;
      const signup = await handles.app.request("/api/auth/sign-up/email", {
        method: "POST",
        headers: { "content-type": "application/json", origin: fixtureOrigin },
        body: JSON.stringify({
          email: `offline-memory-${randomUUID()}@rakazo.test`,
          password: "password12",
          name: "Offline fixture",
        }),
      });
      expect(signup.status).toBeLessThan(400);
      const cookie = sessionCookieHeader(signup);
      await rpc(handles.app, cookie, "models/connect", {
        provider: model.model.provider,
        modelId: model.model.id,
        baseUrl: model.baseUrl,
        apiKey: fixtureKey,
        contextWindow: 160_000,
        maxTokens: 4096,
      });
      const bot = await rpc<{ id: string }>(handles.app, cookie, "bots/create", {
        name: "Memory fixture",
        instructions: "Complete the task.",
        notifyOnFinish: false,
      });
      await discardBotIntroRun(handles, cookie, bot.id);
      await rpc(handles.app, cookie, "bots/update", {
        botId: bot.id,
        modelProvider: model.model.provider,
        modelId: model.model.id,
      });
      assertNoSecrets(
        await rpc(handles.app, cookie, "memory/connectProvider", {
          provider: "supermemory",
          settings: { mode: "local", baseUrl: memoryBase },
          credentials: { apiKey: credential },
        }),
      );
      assertNoSecrets(await rpc(handles.app, cookie, "memory/providerConfig"));
      expect(
        await rpc(handles.app, cookie, "memory/botProviderConfig", { botId: bot.id }),
      ).toMatchObject({ mode: "INHERIT" });
      const sent = await rpc<{ runId: string }>(handles.app, cookie, "threads/send", {
        botId: bot.id,
        text: "Exercise memory safely.",
      });
      await expect
        .poll(
          async () => {
            const run = await asSystem(handles.prisma).run.findUnique({
              where: { id: sent.runId },
              select: { status: true },
            });
            if (run?.status === "failed") model.assertComplete();
            return run?.status;
          },
          { timeout: 15000 },
        )
        .toBe("completed");
      model.assertComplete();
      expect(memoryCalls.filter(({ path }) => path.endsWith("/search"))).toHaveLength(2);
      expect(memoryCalls.every(({ authenticated }) => authenticated)).toBe(true);
      const messages = await rpc(handles.app, cookie, "threads/get", { botId: bot.id });
      assertNoSecrets(messages);
      const native = await rpc<string>(handles.app, cookie, "memory/exportMarkdown", {
        botId: bot.id,
      });
      expect(native).toContain("Keep a local fixture note.");
      assertNoSecrets(native);
      assertNoSecrets(sink.events);
    } finally {
      vi.unstubAllEnvs();
      await stop?.();
      await model.close();
      await new Promise<void>((resolve) => memory.close(() => resolve()));
      await rm(dataDir, { recursive: true, force: true });
    }
  }, 30000);
});

async function rpc<T>(
  app: App,
  cookie: string,
  procedure: string,
  input: unknown = {},
): Promise<T> {
  const response = await app.request(`/rpc/${procedure}`, {
    method: "POST",
    headers: { "content-type": "application/json", cookie, origin: fixtureOrigin },
    body: JSON.stringify({ json: input }),
  });
  const body = (await response.json()) as { json?: T; error?: { message?: string } };
  if (response.status >= 400 || body.error)
    throw new Error(`${procedure}: ${body.error?.message ?? response.status}`);
  return body.json as T;
}
