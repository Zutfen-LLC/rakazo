import { execFile, execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { access, appendFile, mkdir, rm, writeFile } from "node:fs/promises";
import type { Server } from "node:http";
import { createServer } from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { serve } from "@hono/node-server";
import {
  ComposioConnector,
  EmailEmulator,
  FakeComposioClient,
  PipedreamConnector,
  ThirdPartyConnectorEmulator,
} from "@rakazo/adapters";
import { callRequestClientNonce } from "@rakazo/core";
import type { PrismaClient } from "@rakazo/db";
import { createDb, createThreadMessage } from "@rakazo/db";
import { disposableDatabaseEnv } from "../cli/postgres.js";
import { runProcess } from "../cli/process.js";
import { sessionCookieHeader } from "../index.js";
import { pinLocalSecretStore } from "../pin-secret-store.js";
import { ensureMcpServer } from "./mcp-server-fixture.js";
import { maestroFailureReceipt } from "./mobile-maestro-diagnostics.js";
import {
  activateR01,
  R01_BOT_KEY,
  R01_FOREIGN_EMAIL,
  R01_PROVIDER_URL,
  R01_REJECTED_KEY,
  R01_REPLACEMENT_KEY,
  R01_SPACE_KEY,
  r01RuntimeUrl,
  startR01Provider,
} from "./r01-native-fixture.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../..");
const REPORT_DIR = path.join(ROOT, "test-report", "mobile-screenshots");
const R01_REPORT_DIR = path.join(ROOT, "test-report", "r01-native-evidence");
const DATA_DIR = path.join(ROOT, ".tmp", "mobile-screenshots-data");
const FLOW_DIR = path.join(ROOT, "apps", "mobile", ".maestro");
const EMAIL = "mobile-screenshots@example.test";
const PASSWORD = "test-password-123";
const API_PORT = 3110;
const DEVICE_CONTROL_PORT = 3111;
const HOST_API_URL = `http://127.0.0.1:${API_PORT}`;
const DEVICE_CONTROL_URL = `http://127.0.0.1:${DEVICE_CONTROL_PORT}`;
const EXPAND_NOTIFICATIONS_URL = `${DEVICE_CONTROL_URL}/expand-notifications`;
/** Files the native-features flow picks through the system photo and document pickers. */
const PICKER_FILES = { image: "rakazo-fixture.png", pdf: "rakazo-fixture.pdf" };
const WEB_ORIGIN = "http://127.0.0.1:5180";
/** Flows to run, in order. A flow with a window runs on the emulator resized to it. */
const FLOWS: { name: string; window?: { size: string; density: string } }[] = [
  { name: "screenshots" },
  { name: "notification-demo" },
  // Needs the signed-in app the notification demo leaves behind; restores English itself.
  { name: "ui-locale-zh-tw" },
  { name: "keyboard-lifecycle" },
  // An unfolded foldable, about 750dp wide, where the chat list sits beside the open chat.
  { name: "split-view", window: { size: "1968x2184", density: "420" } },
  // It creates and deletes a second organization in the shared fixture account.
  { name: "organizations" },
  // Native modules and system UI that release-build code shrinking could break. Last,
  // because the messages, attachments, and calls it adds change what earlier flows match.
  { name: "native-features" },
];

type App = { request: (input: string, init?: RequestInit) => Response | Promise<Response> };

// Only source-defined labels are recorded; never copy raw Maestro output or input values.
async function recordR01Progress(stage: string) {
  await writeFile(path.join(R01_REPORT_DIR, "progress.txt"), `${stage}\n`);
}

async function recordAndroidProgress(stage: string) {
  const report = process.env.MOBILE_ANDROID_PROGRESS;
  if (report && process.env.R01_NATIVE_QUALIFICATION !== "true") {
    await writeFile(report, `${stage}\n`);
  }
}

/** Capture app screenshots and the notification demo against an isolated, disposable backend. */
async function main() {
  process.chdir(ROOT);
  await recordAndroidProgress("configure-fixture");
  configureEnvironment();
  await rm(REPORT_DIR, { recursive: true, force: true });
  await rm(DATA_DIR, { recursive: true, force: true });
  await mkdir(REPORT_DIR, { recursive: true });
  await mkdir(DATA_DIR, { recursive: true });

  const r01 = process.env.R01_NATIVE_QUALIFICATION === "true";
  if (r01 && process.env.MOBILE_KEYBOARD_ONLY === "true") {
    throw new Error("R01 qualification cannot skip the native suite");
  }
  if (r01) {
    await recordR01Progress("database-migration");
    const admin = process.env.DATABASE_URL!;
    const runtime = r01RuntimeUrl(admin);
    process.env.DATABASE_URL = runtime;
    process.env.REALTIME_DATABASE_URL = runtime;
    process.env.MCP_ALLOW_PRIVATE_ENDPOINT = "true";
    process.env.RAKAZO_LIVE_MODEL_CATALOG = "off";
    pinLocalSecretStore();
    execFileSync("pnpm", ["db:migrate"], { env: process.env, stdio: "inherit" });
    await recordR01Progress("database-activation");
    await activateR01(admin);
    await recordR01Progress("api-initialization");
  } else {
    await recordAndroidProgress("database-migration");
    execFileSync("pnpm", ["--filter", "@rakazo/db", "exec", "prisma", "migrate", "deploy"], {
      cwd: path.join(ROOT, "packages", "db"),
      env: process.env,
      stdio: "inherit",
    });
  }
  await recordAndroidProgress("api-initialization");
  const thirdParties = new ThirdPartyConnectorEmulator();
  const pipedream = new PipedreamConnector(
    {
      clientId: "fake-client-id",
      clientSecret: "fake-client-secret",
      projectId: "fake-project-id",
      environment: "development",
      identitySecret: process.env.ENCRYPTION_KEY!,
    },
    { fetch: thirdParties.fetch, resolveHostname: thirdParties.resolveHostname },
  );
  const { createApp } = await import("@rakazo/api/app");
  const handles = await createApp({
    databaseUrl: process.env.DATABASE_URL!,
    dataDir: DATA_DIR,
    apiHost: r01 ? "127.0.0.1" : "0.0.0.0",
    apiUrl: HOST_API_URL,
    composio: new ComposioConnector({ client: new FakeComposioClient() }),
    pipedream,
    email: new EmailEmulator(),
    remoteConnectors: {
      fetch: thirdParties.fetch,
      resolveHostname: thirdParties.resolveHostname,
    },
  });

  const fixtureDb = r01
    ? createDb(process.env.DATABASE_MIGRATION_URL!, { encryptContent: true })
    : undefined;
  const seedDb = fixtureDb?.prisma ?? handles.prisma;
  if (r01) await recordR01Progress("seed-fixture");
  await recordAndroidProgress("seed-fixture");
  const fixture = await seedFixture(handles.app, seedDb);
  const server = serve({
    fetch: handles.app.fetch,
    hostname: r01 ? "127.0.0.1" : "0.0.0.0",
    port: API_PORT,
  }) as Server;
  let provider: Awaited<ReturnType<typeof startR01Provider>> | undefined;
  let deviceControl: Server | undefined;
  try {
    if (r01) await recordR01Progress("provider-and-checkpoints");
    provider = r01 ? await startR01Provider() : undefined;
    const r01Routes = provider
      ? await createR01Checkpoints(handles.app, fixture, provider.probes)
      : {};
    deviceControl = startDeviceControlServer(handles.app, seedDb, fixture, r01Routes);
    if (r01) await recordR01Progress("api-health-and-picker");
    await recordAndroidProgress("api-health");
    await waitForHealth(`${HOST_API_URL}/health`, 15_000);
    await recordAndroidProgress("prepare-picker");
    await pushPickerFiles();
    for (const { name: flow, window } of process.env.MOBILE_KEYBOARD_ONLY === "true"
      ? [{ name: "keyboard-lifecycle", window: undefined }]
      : r01
        ? [...FLOWS, { name: "r01-memory" }]
        : FLOWS) {
      // A failed reset is reported without hiding why the flow failed.
      let flowFailed = false;
      let flowError: unknown;
      try {
        if (r01) await recordR01Progress(`prepare:${flow}`);
        await recordAndroidProgress(`prepare:${flow}`);
        await settleApp();
        if (window) resizeEmulator(window.size, window.density);
        if (r01) await recordR01Progress(`maestro:${flow}`);
        await recordAndroidProgress(`maestro:${flow}`);
        await runFlow(flow, fixture);
      } catch (error) {
        flowFailed = true;
        flowError = error;
      }
      if (window) {
        try {
          resizeEmulator("reset", "reset");
        } catch (resetError) {
          if (!flowFailed) throw resetError;
          console.error("Could not reset the emulator window", resetError);
        }
      }
      if (flowFailed) throw flowError;
    }
    if (r01) {
      await recordR01Progress("verify-checkpoints");
      await access(path.join(R01_REPORT_DIR, "foreign.txt"));
      await writeFile(
        path.join(R01_REPORT_DIR, "native-suite-pass.txt"),
        "All native flows passed\n",
      );
    }
    await writeFile(
      path.join(REPORT_DIR, "summary.json"),
      `${JSON.stringify({ ok: true }, null, 2)}\n`,
    );
  } finally {
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections();
    });
    if (deviceControl) await new Promise<void>((resolve) => deviceControl?.close(() => resolve()));
    await provider?.stop();
    await fixtureDb?.pool.end();
    await handles.stop().catch(() => undefined);
    await rm(DATA_DIR, { recursive: true, force: true });
  }
}

/**
 * Stop the app left by the previous flow and let Android finish removing its task. A flow
 * that clears app data during that teardown has its fresh launch killed with the old task.
 */
async function settleApp() {
  execFileSync("adb", ["shell", "am", "force-stop", "com.rakazo.app"], { stdio: "inherit" });
  await new Promise((resolve) => setTimeout(resolve, 10_000));
}

function resizeEmulator(size: string, density: string) {
  execFileSync("adb", ["shell", "wm", "size", size], { stdio: "inherit" });
  execFileSync("adb", ["shell", "wm", "density", density], { stdio: "inherit" });
}

async function runFlow(flow: string, fixture: Awaited<ReturnType<typeof seedFixture>>) {
  const debugDir = path.join(REPORT_DIR, "debug", flow);
  await runProcess(
    "maestro",
    [
      "test",
      "--no-ansi",
      "--flatten-debug-output",
      "--debug-output",
      debugDir,
      "--test-output-dir",
      REPORT_DIR,
      "--format",
      "HTML",
      "--output",
      path.join(REPORT_DIR, `${flow}.html`),
      "-e",
      `RAKAZO_MOBILE_API_URL=http://10.0.2.2:${API_PORT}`,
      "-e",
      `RAKAZO_SCREENSHOT_EMAIL=${EMAIL}`,
      "-e",
      `RAKAZO_SCREENSHOT_PASSWORD=${PASSWORD}`,
      "-e",
      `RAKAZO_SCREENSHOT_BOT_ID=${fixture.botId}`,
      "-e",
      `RAKAZO_SCREENSHOT_GROUP_ID=${fixture.groupId}`,
      "-e",
      `RAKAZO_SCREENSHOT_ROUTINE_ID=${fixture.routineId}`,
      "-e",
      "RAKAZO_NOTIFICATION_VIDEO=notification-demo",
      "-e",
      `RAKAZO_EXPAND_NOTIFICATIONS_URL=${EXPAND_NOTIFICATIONS_URL}`,
      "-e",
      `RAKAZO_DEVICE_CONTROL_URL=${DEVICE_CONTROL_URL}`,
      ...(flow === "r01-memory"
        ? [
            "-e",
            `R01_FOREIGN_EMAIL=${R01_FOREIGN_EMAIL}`,
            "-e",
            `R01_BOT_URL=${R01_PROVIDER_URL}/bot`,
            "-e",
            `R01_BOT_KEY=${R01_BOT_KEY}`,
            "-e",
            `R01_REPLACEMENT_KEY=${R01_REPLACEMENT_KEY}`,
            "-e",
            `R01_REJECTED_KEY=${R01_REJECTED_KEY}`,
          ]
        : []),
      path.join(FLOW_DIR, `${flow}.yaml`),
    ],
    process.env,
  ).catch(async (error: unknown) => {
    const report = process.env.MOBILE_ANDROID_PROGRESS;
    if (report && process.env.R01_NATIVE_QUALIFICATION !== "true") {
      // Diagnostic I/O must not replace the native test error or change its exit status.
      await appendFile(report, await maestroFailureReceipt(debugDir)).catch(() => undefined);
    }
    throw error;
  });
}

/**
 * Maestro host-side helpers for what a flow cannot do on the device itself: expand the
 * Android shade without flaky status-bar swipes, share text in from another app, ring
 * the user from the Researcher, and connect the scripted voice provider.
 */
function startDeviceControlServer(
  app: App,
  prisma: PrismaClient,
  fixture: Awaited<ReturnType<typeof seedFixture>>,
  extraRoutes: Record<string, () => Promise<unknown>>,
): Server {
  const routes: Record<string, () => Promise<unknown>> = {
    ...extraRoutes,
    "/expand-notifications": () => adb(["shell", "cmd", "statusbar", "expand-notifications"]),
    "/share-text": () =>
      adb([
        "shell",
        "am start -a android.intent.action.SEND -t text/plain",
        "--es android.intent.extra.TEXT 'Shared from another app'",
        "-n com.rakazo.app/.MainActivity",
      ]),
    "/ring": () => ringFromResearcher(prisma, fixture),
    "/connect-voice": () =>
      rpc(app, fixture.cookie, "voice/connect", {
        provider: "scripted",
        apiKey: "fixture-voice-key",
      }),
  };
  const server = createServer((req, res) => {
    const route = req.method === "GET" ? routes[req.url ?? ""] : undefined;
    if (!route) {
      res.writeHead(404, { "content-type": "text/plain; charset=utf-8" });
      res.end("not found");
      return;
    }
    route().then(
      () => {
        res.writeHead(200, { "content-type": "text/plain; charset=utf-8" });
        res.end("ok");
      },
      (error: unknown) => {
        if (req.url?.startsWith("/r01/")) console.error("R01 fixture checkpoint failed");
        else console.error("Device control failed", error);
        res.writeHead(500, { "content-type": "text/plain; charset=utf-8" });
        res.end("failed");
      },
    );
  });
  server.listen(DEVICE_CONTROL_PORT, "127.0.0.1");
  return server;
}

function adb(args: string[]) {
  return new Promise<void>((resolve, reject) => {
    execFile("adb", args, { timeout: 15_000 }, (error) => (error ? reject(error) : resolve()));
  });
}

/** A ringing call request, as the bot's call_user tool writes it, without a model run. */
async function ringFromResearcher(
  prisma: PrismaClient,
  fixture: Awaited<ReturnType<typeof seedFixture>>,
) {
  const callId = randomUUID();
  await createThreadMessage(prisma, {
    threadId: fixture.threadId,
    role: "bot",
    botId: fixture.botId,
    clientNonce: callRequestClientNonce(callId),
    blocks: [
      {
        kind: "call_request",
        callId,
        reason: "The fixture launch checklist changed.",
        opening: "Hi, the launch checklist changed.",
        status: "ringing",
        expiresAt: new Date(Date.now() + 120_000).toISOString(),
      },
    ],
  });
}

/** Put a small image and PDF where the system photo and document pickers list them. */
async function pushPickerFiles() {
  const dir = path.join(DATA_DIR, "picker");
  await mkdir(dir, { recursive: true });
  // A 1x1 PNG and a one-page PDF, generated so the repo carries no binary fixtures.
  const png = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
    "base64",
  );
  await writeFile(path.join(dir, PICKER_FILES.image), png);
  await writeFile(path.join(dir, PICKER_FILES.pdf), onePagePdf("Rakazo fixture PDF"));
  const targets = [
    [PICKER_FILES.image, "/sdcard/Pictures"],
    [PICKER_FILES.pdf, "/sdcard/Download"],
  ] as const;
  for (const [name, folder] of targets) {
    execFileSync("adb", ["push", path.join(dir, name), `${folder}/${name}`], { stdio: "inherit" });
    execFileSync(
      "adb",
      [
        "shell",
        `am broadcast -a android.intent.action.MEDIA_SCANNER_SCAN_FILE -d file://${folder}/${name}`,
      ],
      { stdio: "inherit" },
    );
  }
}

function onePagePdf(text: string) {
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 200] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>",
    `<< /Length ${`BT /F1 18 Tf 40 100 Td (${text}) Tj ET`.length} >>\nstream\nBT /F1 18 Tf 40 100 Td (${text}) Tj ET\nendstream`,
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
  ];
  let body = "%PDF-1.4\n";
  const offsets: number[] = [];
  objects.forEach((object, index) => {
    offsets.push(body.length);
    body += `${index + 1} 0 obj\n${object}\nendobj\n`;
  });
  const xref = body.length;
  body += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (const offset of offsets) body += `${String(offset).padStart(10, "0")} 00000 n \n`;
  body += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return body;
}

export function configureEnvironment() {
  if (!process.env.DATABASE_URL) {
    throw new Error("DATABASE_URL is required for the isolated mobile screenshot fixture");
  }
  // The fixture owns DATABASE_URL's database: Prisma migrates DATABASE_MIGRATION_URL first and
  // reloads `.env`, so an inherited one must be overwritten, not deleted.
  Object.assign(process.env, disposableDatabaseEnv(process.env.DATABASE_URL));
  Object.assign(process.env, {
    NODE_ENV: "test",
    WAKEUP_DRIVER: "memory",
    SANDBOX_PROVIDER: "fake",
    AGENT_RUNTIME: "scripted",
    COMPOSIO_API_KEY: "",
    BETTER_AUTH_SECRET: "mobile-screenshot-auth-secret-32chars",
    ENCRYPTION_KEY: "mobile-screenshot-encryption-key-32chars",
    SCREEN_PROXY_SECRET: "mobile-screenshot-screen-secret-32chars",
    BETTER_AUTH_URL: HOST_API_URL,
    WEB_ORIGIN,
    API_HOST: "0.0.0.0",
    API_PORT: String(API_PORT),
    API_URL: HOST_API_URL,
    DATA_DIR,
    SIGNUPS_ENABLED: "true",
    SIGNUP_ALLOWLIST: "",
    // Incoming calls ring through the open app's call feed, so no push service is needed.
    PHONE_CALLS_ENABLED: "true",
    CI: "1",
  });
}

async function seedFixture(app: App, prisma: PrismaClient) {
  const cookie = await signup(app);
  const researcher = await rpc<{ id: string }>(app, cookie, "bots/create", {
    name: "Researcher",
    title: "Product research",
    description: "Finds evidence and keeps fixture notes organized.",
    instructions: "Find evidence and summarize it clearly.",
    notifyOnFinish: true,
  });
  const writer = await rpc<{ id: string }>(app, cookie, "bots/create", {
    name: "Writer",
    title: "Clear writing",
    description: "Turns research into concise drafts.",
    instructions: "Write concise drafts from the available evidence.",
    notifyOnFinish: true,
  });
  const support = await rpc<{ id: string }>(app, cookie, "bots/create", {
    name: "Support",
    title: "Customer support",
    description: "Prepares friendly customer replies.",
    instructions: "Prepare accurate and friendly customer replies.",
    notifyOnFinish: false,
  });
  const archived = await rpc<{ id: string }>(app, cookie, "bots/create", {
    name: "Archived fixture",
    title: "Archived",
    description: "A recoverable archived bot for account screenshots.",
    instructions: "Remain archived.",
    notifyOnFinish: true,
  });
  await rpc(app, cookie, "bots/archive", { botId: archived.id });
  for (const botId of [writer.id, support.id]) {
    await rpc(app, cookie, "bots/update", { botId, pinned: true });
  }

  const group = await rpc<{ id: string }>(app, cookie, "groups/create", {
    name: "Launch team",
    botIds: [researcher.id, writer.id, support.id],
  });
  const routine = await rpc<{ id: string }>(app, cookie, "routines/create", {
    botId: researcher.id,
    name: "Weekly fixture review",
    prompt: "Review the fixture launch notes and summarize the open questions.",
    crons: ["0 9 * * 1"],
    timezone: "UTC",
    active: true,
    notify: true,
  });

  const botThread = await prisma.thread.findUniqueOrThrow({ where: { botId: researcher.id } });
  const groupThread = await prisma.thread.findUniqueOrThrow({ where: { groupId: group.id } });
  const question = await createThreadMessage(prisma, {
    threadId: botThread.id,
    role: "user",
    blocks: [{ kind: "text", text: "Summarize the fixture launch checklist." }],
  });
  await createThreadMessage(prisma, {
    threadId: botThread.id,
    role: "bot",
    botId: researcher.id,
    blocks: [{ kind: "text", text: "The fixture workspace is ready." }],
  });
  await createThreadMessage(prisma, {
    threadId: groupThread.id,
    role: "user",
    blocks: [{ kind: "text", text: "Coordinate the fixture launch plan." }],
  });
  await createThreadMessage(prisma, {
    threadId: groupThread.id,
    role: "bot",
    botId: writer.id,
    blocks: [{ kind: "text", text: "The fixture launch plan is ready." }],
  });

  const task = await prisma.task.create({
    data: {
      spaceId: botThread.spaceId,
      userId: botThread.userId,
      botId: researcher.id,
      threadId: botThread.id,
      prompt: "Prepare the fixture workspace",
      status: "completed",
    },
  });
  const run = await prisma.run.create({
    data: {
      spaceId: botThread.spaceId,
      userId: botThread.userId,
      botId: researcher.id,
      threadId: botThread.id,
      taskId: task.id,
      status: "completed",
      trigger: "user",
      modelProvider: "scripted",
      modelId: "scripted",
      sourceMessageId: question.id,
      startedAt: new Date(Date.now() - 2_000),
      completedAt: new Date(),
    },
  });
  // A peer exchange: Researcher messages Writer, and Writer's update wakes a peer run.
  await createThreadMessage(prisma, {
    threadId: botThread.id,
    role: "bot",
    botId: researcher.id,
    runId: run.id,
    blocks: [
      {
        kind: "bot_message_sent",
        toBotId: writer.id,
        toBotName: "Writer",
        text: "Draft the fixture launch note.",
      },
    ],
  });
  const peerRun = await prisma.run.create({
    data: {
      spaceId: botThread.spaceId,
      userId: botThread.userId,
      botId: researcher.id,
      threadId: botThread.id,
      taskId: task.id,
      status: "completed",
      trigger: "bot_message",
      modelProvider: "scripted",
      modelId: "scripted",
      startedAt: new Date(Date.now() - 1_000),
      completedAt: new Date(),
    },
  });
  await createThreadMessage(prisma, {
    threadId: botThread.id,
    role: "user",
    runId: peerRun.id,
    markUnread: false,
    blocks: [
      {
        kind: "bot_message_received",
        fromBotId: writer.id,
        fromBotName: "Writer",
        text: "The fixture launch note is drafted.",
      },
    ],
  });
  await createThreadMessage(prisma, {
    threadId: botThread.id,
    role: "bot",
    botId: researcher.id,
    runId: peerRun.id,
    markUnread: false,
    blocks: [{ kind: "text", text: "Update from Writer: The fixture launch note is drafted." }],
  });
  await ensureMcpServer(prisma, {
    spaceId: botThread.spaceId,
    userId: botThread.userId,
    botIds: [researcher.id, writer.id],
  });

  return {
    botId: researcher.id,
    groupId: group.id,
    routineId: routine.id,
    threadId: botThread.id,
    cookie,
  };
}

async function createR01Checkpoints(
  app: App,
  fixture: Awaited<ReturnType<typeof seedFixture>>,
  probes: readonly string[],
) {
  const foreignCookie = await signup(app, R01_FOREIGN_EMAIL);
  await rpc(app, foreignCookie, "bots/create", {
    name: "Researcher",
    title: "Foreign control",
    description: "Synthetic control",
    instructions: "Do not run",
  });
  await rpc(app, fixture.cookie, "memory/connectProvider", {
    provider: "supermemory",
    settings: { mode: "local", baseUrl: `${R01_PROVIDER_URL}/space` },
    credentials: { apiKey: R01_SPACE_KEY },
    defaultMemoryScope: "shared",
  });
  const input = { botId: fixture.botId };
  const readBot = () =>
    rpc<{
      mode: string;
      revision: string | null;
      configured: boolean;
      provider: string | null;
      settings: Record<string, string>;
      defaultMemoryScope: string;
    }>(app, fixture.cookie, "memory/botProviderConfig", input);
  const readSpace = () => rpc<unknown>(app, fixture.cookie, "memory/providerConfig");
  const initialSpace = JSON.stringify(await readSpace());
  const phases = [
    "inherit",
    "cancel",
    "invalid",
    "rejected",
    "custom",
    "reuse",
    "replace",
    "restart",
    "off",
    "restore",
    "foreign",
  ] as const;
  let next = 0;
  let revision: string | null = null;
  let priorProbes = 0;
  return Object.fromEntries(
    phases.map((phase, index) => [
      `/r01/${phase}`,
      async () => {
        if (index !== next) throw new Error("R01 checkpoints out of order");
        const require = (ok: boolean) => {
          if (!ok) throw new Error("R01 checkpoint assertion failed");
        };
        const [bot, space] = await Promise.all([readBot(), readSpace()]);
        const results = JSON.stringify({ bot, space });
        for (const key of [R01_SPACE_KEY, R01_BOT_KEY, R01_REPLACEMENT_KEY, R01_REJECTED_KEY])
          require(!results.includes(key));
        require(JSON.stringify(space) === initialSpace);
        const expectedMode = ["custom", "reuse", "replace", "restart"].includes(phase)
          ? "CUSTOM"
          : phase === "off"
            ? "DISABLED"
            : "INHERIT";
        require(bot.mode === expectedMode && bot.configured === (expectedMode === "CUSTOM"));
        if (expectedMode === "CUSTOM") {
          require(
            bot.provider === "supermemory" && bot.settings.baseUrl === `${R01_PROVIDER_URL}/bot`,
          );
          require(bot.defaultMemoryScope === (phase === "custom" ? "isolated" : "shared"));
          require(!Object.hasOwn(bot.settings, "apiKey"));
        }
        const write = ["custom", "reuse", "replace", "off", "restore"].includes(phase);
        require(
          write ? bot.revision !== revision && bot.revision !== null : bot.revision === revision,
        );
        const expectedProbe =
          phase === "rejected"
            ? "bot:rejected"
            : phase === "custom" || phase === "reuse"
              ? "bot:original"
              : phase === "replace"
                ? "bot:replacement"
                : null;
        if (phase === "inherit") require(probes.includes("space:space"));
        else
          require(
            JSON.stringify(probes.slice(priorProbes)) ===
              JSON.stringify(expectedProbe ? [expectedProbe] : []),
          );
        if (phase === "foreign") {
          for (const [cookie, expectedStatus] of [
            [foreignCookie, 404],
            ["", 401],
          ] as const) {
            for (const [procedure, body] of [
              ["botProviderConfig", input],
              ["saveBotProviderConfig", { ...input, mode: "DISABLED", revision: bot.revision }],
            ] as const) {
              const res = await app.request(`/rpc/memory/${procedure}`, {
                method: "POST",
                headers: { "content-type": "application/json", cookie, origin: WEB_ORIGIN },
                body: JSON.stringify({ json: body }),
              });
              require(res.status === expectedStatus && !(await res.text()).includes(R01_BOT_KEY));
            }
          }
          require((await readBot()).revision === bot.revision);
        }
        if (["inherit", "restart", "restore"].includes(phase)) {
          const png = execFileSync("adb", ["exec-out", "screencap", "-p"], {
            timeout: 10000,
            maxBuffer: 8 * 1024 * 1024,
          });
          require(png.subarray(0, 8).equals(Buffer.from("89504e470d0a1a0a", "hex")));
          await writeFile(path.join(R01_REPORT_DIR, `${phase}.png`), png, { flag: "wx" });
        }
        await writeFile(path.join(R01_REPORT_DIR, `${phase}.txt`), `${phase}: passed\n`, {
          flag: "wx",
        });
        revision = bot.revision;
        priorProbes = probes.length;
        next++;
      },
    ]),
  );
}

async function signup(app: App, email = EMAIL) {
  const response = await app.request("/api/auth/sign-up/email", {
    method: "POST",
    headers: { "content-type": "application/json", origin: WEB_ORIGIN },
    body: JSON.stringify({ email, password: PASSWORD, name: "Screenshot User" }),
  });
  if (!response.ok) throw new Error(`Fixture signup failed with ${response.status}`);
  const cookie = sessionCookieHeader(response);
  if (!cookie) throw new Error("Fixture signup did not return a session cookie");
  return cookie;
}

async function rpc<T>(app: App, cookie: string, procedure: string, body: unknown = {}): Promise<T> {
  const response = await app.request(`/rpc/${procedure}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      cookie,
      origin: WEB_ORIGIN,
    },
    body: JSON.stringify({ json: body }),
  });
  const text = await response.text();
  const parsed = JSON.parse(text) as { json?: T; error?: { message?: string } };
  if (!response.ok || parsed.error) {
    throw new Error(`${procedure} ${response.status}: ${parsed.error?.message ?? text}`);
  }
  return parsed.json as T;
}

async function waitForHealth(url: string, timeoutMs: number) {
  const startedAt = Date.now();
  let lastError = "no response";
  while (Date.now() - startedAt < timeoutMs) {
    try {
      const response = await fetch(url);
      if (response.ok) return;
      lastError = `HTTP ${response.status}`;
    } catch (error) {
      lastError = error instanceof Error ? error.message : String(error);
    }
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  throw new Error(`Mobile screenshot API did not become ready: ${lastError}`);
}

// Runs as a CLI, not when a test imports the module for its environment helpers.
if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  main().catch((error) => {
    console.error(error);
    process.exit(1);
  });
}
