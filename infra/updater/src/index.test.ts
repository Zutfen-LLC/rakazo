import { chmod, lstat, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { ServerUpdateRun } from "@rakazo/contracts";
import { deferred } from "@rakazo/core/test-async";
import { afterEach, describe, expect, it } from "vitest";
import type { UpdaterCommandRunner } from "./index.js";

import {
  applyStableUpdate,
  commandEnvironment,
  createUpdaterApp as createUpdaterAppRaw,
  restoreCheckoutArgv,
  runHostCommand,
} from "./index.js";
import { resolveUpdaterConfig } from "./updater-logic.js";

const token = "fake-review-updater-token-000000000000";
const app = createUpdaterApp(
  resolveUpdaterConfig({
    RAKAZO_DEPLOY_DIR: "/rakazo-updater-tests-no-such-directory",
    RAKAZO_UPDATER_TOKEN: token,
  }),
);
const authorized = { authorization: `Bearer ${token}`, "content-type": "application/json" };
const currentCommit = "1".repeat(40);
const targetCommit = "2".repeat(40);
const temporaryDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(
    temporaryDirectories.splice(0).map((directory) => rm(directory, { recursive: true })),
  );
});

async function deployment(env = "RAKAZO_IMAGE_TAG=v1.0.0\nRAKAZO_IMAGE_TAG_PREVIOUS=v0.9.0\n") {
  const deployDir = await mkdtemp(path.join(os.tmpdir(), "rakazo-updater-test-"));
  temporaryDirectories.push(deployDir);
  await writeFile(path.join(deployDir, ".env"), env);
  return {
    deployDir,
    config: resolveUpdaterConfig({ RAKAZO_DEPLOY_DIR: deployDir, RAKAZO_UPDATER_TOKEN: token }),
  };
}

function ok(output = "") {
  return { ok: true, exitCode: 0, stdout: output, output };
}

const inertMigrationCommand = String.raw`if [ "$RAKAZO_COMPOSE_RUNTIME_ROLE" = rakazo_app ]; then
  case "$DATABASE_URL" in
    *\?*) ;;
    postgres://rakazo_app:*) exec pnpm db:deploy ;;
  esac
fi
exec pnpm db:deploy:compose-runtime`;

function createUpdaterApp(
  config: Parameters<typeof createUpdaterAppRaw>[0],
  options: Parameters<typeof createUpdaterAppRaw>[1] = {},
) {
  if (!options?.run) return createUpdaterAppRaw(config, options);
  const delegated = options.run;
  const run: UpdaterCommandRunner = async (command, args, invocation) => {
    const result = await delegated(command, args, invocation);
    if (command !== "docker") return result;
    if (args.includes("image") && args.includes("inspect") && args.includes("{{json .Config}}"))
      return result.stdout === ""
        ? ok(
            JSON.stringify({
              Labels: { "org.rakazo.compose-runtime": "1" },
              Entrypoint: ["docker-entrypoint.sh"],
            }),
          )
        : result;
    if (result.ok && result.stdout === "" && args.includes("psql")) return ok("f\n");
    if (!result.ok || result.stdout !== "" || command !== "docker") return result;
    if (args.includes("config")) {
      let appUser = "rakazo_app";
      let tag = "v1.0.0";
      try {
        const envText = await readFile(config.envFile, "utf8");
        appUser = /(?:^|\n)POSTGRES_APP_USER=([^\n]*)/.exec(envText)?.[1] || appUser;
        tag = /(?:^|\n)RAKAZO_IMAGE_TAG=([^\n]*)/.exec(envText)?.[1] || tag;
      } catch {
        // Isolated test fixtures can intentionally omit the environment file.
      }
      appUser = invocation.env?.POSTGRES_APP_USER ?? appUser;
      tag = invocation.env?.RAKAZO_IMAGE_TAG ?? tag;
      let compatibleCommand = true;
      for (const file of config.composeFiles) {
        try {
          if (!(await readFile(file, "utf8")).includes("exec pnpm db:deploy:compose-runtime"))
            compatibleCommand = false;
        } catch {
          // The inert default models the packaged deployment Compose file.
        }
      }
      return ok(
        JSON.stringify({
          services: {
            postgres: {
              environment: {
                POSTGRES_USER: "rakazo",
                POSTGRES_DB: "rakazo",
                POSTGRES_APP_USER: appUser,
              },
              networks: { default: {} },
            },
            migrate: {
              image: `ghcr.io/elie222/rakazo/api:${tag}`,
              working_dir: "/app/apps/api",
              command: [
                "sh",
                "-ec",
                compatibleCommand ? inertMigrationCommand : "exec pnpm db:deploy",
              ],
              environment: {
                DATABASE_URL: "postgres://rakazo_app:fixture@postgres:5432/rakazo",
                DATABASE_MIGRATION_URL: "postgres://rakazo:fixture@postgres:5432/rakazo",
              },
              networks: { default: {} },
            },
          },
        }),
      );
    }
    if (args.includes("psql")) return ok("f\\n");
    if (args[0] === "image" && args[1] === "inspect")
      return ok(
        JSON.stringify({
          Labels: { "org.rakazo.compose-runtime": "1" },
          Entrypoint: ["docker-entrypoint.sh"],
        }),
      );
    return result;
  };
  return createUpdaterAppRaw(config, { ...options, run });
}

function cachedImage(args: string[]) {
  if (args[0] === "inspect" || (args[0] === "image" && args[1] === "inspect"))
    return ok(`sha256:${"a".repeat(64)}`);
  if (args[0] === "image" && args[1] === "tag") return ok();
  return null;
}

function failed(output: string) {
  return { ok: false, exitCode: 1, stdout: "", output };
}

function request(app: ReturnType<typeof createUpdaterApp>, pathname: string, body?: unknown) {
  return app.request(pathname, {
    method: "POST",
    headers: authorized,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

describe("updater HTTP surface", () => {
  it("answers health without credentials, for the compose healthcheck", async () => {
    const response = await app.request("/health");
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({ ok: true, service: "updater" });
  });

  it("rejects every privileged route without the shared token", async () => {
    const routes: Array<[string, string]> = [
      ["GET", "/state"],
      ["POST", "/plan"],
      ["POST", "/apply"],
      ["POST", "/rollback"],
    ];
    for (const [method, pathname] of routes) {
      const response = await app.request(pathname, { method });
      expect(response.status, `${method} ${pathname}`).toBe(401);
      await expect(response.json()).resolves.toEqual({ error: "unauthorized" });
    }
  });

  it("rejects a wrong or malformed token", async () => {
    for (const authorization of [`Bearer ${"x".repeat(token.length)}`, token, "Basic abc"]) {
      const response = await app.request("/state", { headers: { authorization } });
      expect(response.status).toBe(401);
    }
  });

  it("re-validates the repository URL at its own boundary", async () => {
    const cases = [
      "http://github.com/a/b",
      "file:///etc/passwd",
      "https://user:pw@github.com/a/b",
      "--upload-pack=id",
      "https://github.com/a/b?x=1",
    ];
    for (const repoUrl of cases) {
      const response = await app.request("/apply", {
        method: "POST",
        headers: authorized,
        body: JSON.stringify({ repoUrl, branch: "main" }),
      });
      expect(response.status, repoUrl).toBe(400);
      const payload = (await response.json()) as { error: string };
      expect(payload.error, repoUrl).toBeTruthy();
    }
  });

  it("re-validates the branch at its own boundary", async () => {
    const response = await app.request("/apply", {
      method: "POST",
      headers: authorized,
      body: JSON.stringify({ repoUrl: "https://github.com/elie222/rakazo", branch: "--exec=id" }),
    });
    expect(response.status).toBe(400);
  });

  it("refuses a fork build when the deployment has no checkout to build from", async () => {
    const fixture = await deployment();
    const response = await createUpdaterApp(fixture.config).request("/apply", {
      method: "POST",
      headers: authorized,
      body: JSON.stringify({ repoUrl: "https://github.com/someone/rakazo", branch: "main" }),
    });
    expect(response.status).toBe(400);
    const payload = (await response.json()) as { error: string };
    expect(payload.error).toMatch(/no \.git directory/);
  });

  it("scheduled updates deploy a stable release and refresh the computer image", async () => {
    const fixture = await deployment();
    fixture.config.autoUpdateIntervalMs = 6 * 3_600_000;
    fixture.config.updateServices = ["api", "worker", "web", "supervisor", "computer"];
    let runningCommit = currentCommit;
    let computerRef = "ghcr.io/elie222/rakazo/computer:latest";
    const calls: Array<{ command: string; args: string[] }> = [];
    const run: UpdaterCommandRunner = async (command, args) => {
      calls.push({ command, args });
      if (command === "git" && args.includes("ls-remote")) {
        return ok(
          [
            `${currentCommit}\trefs/tags/v1.0.0`,
            `${targetCommit}\trefs/tags/v1.1.0`,
            `${"3".repeat(40)}\trefs/tags/v2.0.0-beta.1`,
            `${"4".repeat(40)}\trefs/heads/main`,
          ].join("\n"),
        );
      }
      const cached = cachedImage(args);
      if (cached) return cached;
      if (command === "docker" && args[0] === "ps") return ok("a".repeat(12));
      if (command === "docker" && args[0] === "exec")
        return ok(
          args.at(-1) === "process.env.RAKAZO_COMPUTER_IMAGE" ? computerRef : runningCommit,
        );
      if (args.includes("up")) {
        runningCommit = targetCommit;
        computerRef = `ghcr.io/elie222/rakazo/computer:sha-${targetCommit}`;
      }
      return ok();
    };
    const subject = createUpdaterApp(fixture.config, { run });
    await applyStableUpdate(subject);
    expect(await readFile(fixture.config.envFile, "utf8")).toContain(
      `RAKAZO_IMAGE_TAG=sha-${targetCommit}`,
    );
    expect(calls.find(({ args }) => args.includes("ls-remote"))?.args).toContain("--tags");
    expect(calls.find(({ args }) => args.includes("pull"))?.args).toContain("computer");
    expect(calls.find(({ args }) => args.includes("up"))?.args).toContain("computer");
    const deployments = () =>
      calls.filter(({ args }) => args.includes("up") || args.includes("pull"));
    const deployed = deployments().length;
    await applyStableUpdate(subject);
    expect(deployments()).toHaveLength(deployed);
  });

  it.each(["worker", "web", "supervisor", "missing-worker"])(
    "reconciles %s even when the API and environment are already current",
    async (outdated) => {
      const env = `RAKAZO_IMAGE_TAG=sha-${targetCommit}\nRAKAZO_IMAGE_TAG_PREVIOUS=sha-${currentCommit}\n`;
      const fixture = await deployment(env);
      fixture.config.updateServices = ["api", "worker", "web", "supervisor"];
      const ids = {
        api: "a".repeat(12),
        worker: "b".repeat(12),
        web: "c".repeat(12),
        supervisor: "d".repeat(12),
      };
      let reconciled = false;
      const calls: string[][] = [];
      const run: UpdaterCommandRunner = async (command, args) => {
        calls.push(args);
        if (command === "git")
          return ok(`${currentCommit}\trefs/tags/v1.0.0\n${targetCommit}\trefs/tags/v1.1.0\n`);
        const cached = cachedImage(args);
        if (cached) return cached;
        if (args[0] === "ps") {
          const service = Object.keys(ids).find((name) =>
            args.includes(`label=com.docker.compose.service=${name}`),
          );
          if (!service) throw new Error("Only application runtimes should be inspected");
          if (outdated === "missing-worker" && service === "worker" && !reconciled) return ok();
          return ok(ids[service as keyof typeof ids]);
        }
        if (args[0] === "exec") {
          const old = outdated === "missing-worker" ? "worker" : outdated;
          return ok(
            !reconciled && args[1] === ids[old as keyof typeof ids] ? currentCommit : targetCommit,
          );
        }
        if (args.includes("up")) reconciled = true;
        return ok();
      };
      const subject = createUpdaterApp(fixture.config, { run });
      await applyStableUpdate(subject);
      expect(reconciled).toBe(true);
      expect(calls.filter((args) => args.includes("up"))).toHaveLength(1);
      expect(await readFile(fixture.config.envFile, "utf8")).toContain(
        `RAKAZO_IMAGE_TAG_PREVIOUS=sha-${currentCommit}`,
      );
      await applyStableUpdate(subject);
      expect(calls.filter((args) => args.includes("up"))).toHaveLength(1);
    },
  );

  it.each(["latest", "local"])("accepts a current stable build stamped under %s", async (tag) => {
    const fixture = await deployment(`RAKAZO_IMAGE_TAG=${tag}\n`);
    fixture.config.autoUpdateIntervalMs = 6 * 3_600_000;
    const run: UpdaterCommandRunner = async (command, args) => {
      if (command === "git") return ok(`${targetCommit}\trefs/tags/v1.1.0\n`);
      const cached = cachedImage(args);
      if (cached) return cached;
      if (args[0] === "ps") return ok("a".repeat(12));
      if (args[0] === "exec") return ok(targetCommit);
      throw new Error("A current image must not be pulled or recreated");
    };
    await applyStableUpdate(createUpdaterApp(fixture.config, { run }));
    expect(await readFile(fixture.config.envFile, "utf8")).toBe(
      `RAKAZO_IMAGE_TAG=sha-${targetCommit}\n`,
    );
  });

  it.each([
    ["edge", "3".repeat(40)],
    [`sha-${"3".repeat(40)}`, "3".repeat(40)],
    ["latest", "3".repeat(40)],
    ["v1.0.0", "3".repeat(40)],
    ["local", ""],
  ])(
    "refuses an unverified running build even when the environment pin is %s",
    async (tag, runningCommit) => {
      const fixture = await deployment(`RAKAZO_IMAGE_TAG=${tag}\n`);
      fixture.config.autoUpdateIntervalMs = 6 * 3_600_000;
      const run: UpdaterCommandRunner = async (command, args) => {
        if (command === "git") return ok(`${targetCommit}\trefs/tags/v1.1.0\n`);
        const cached = cachedImage(args);
        if (cached) return cached;
        if (args[0] === "ps") return ok("a".repeat(12));
        if (args[0] === "exec") return ok(runningCommit);
        throw new Error("An unverified source must not pull or recreate containers");
      };
      await expect(applyStableUpdate(createUpdaterApp(fixture.config, { run }))).rejects.toThrow(
        /avoid downgrading an edge or unknown build/,
      );
      expect(await readFile(fixture.config.envFile, "utf8")).toBe(`RAKAZO_IMAGE_TAG=${tag}\n`);
    },
  );

  it("keeps an operator's apply independent from scheduled source safeguards", async () => {
    const fixture = await deployment("RAKAZO_IMAGE_TAG=edge\n");
    fixture.config.autoUpdateIntervalMs = 6 * 3_600_000;
    const run: UpdaterCommandRunner = async (command, args) => {
      if (command === "git") return ok(`${targetCommit}\trefs/tags/v1.1.0\n`);
      const cached = cachedImage(args);
      if (cached) return cached;
      if (args[0] === "ps") return ok("a".repeat(12));
      if (args[0] === "exec") return ok("3".repeat(40));
      return ok();
    };
    const subject = createUpdaterApp(fixture.config, { run });
    await expect(applyStableUpdate(subject)).rejects.toThrow(/avoid downgrading/);
    const response = await request(subject, "/apply", {
      repoUrl: "https://github.com/elie222/rakazo",
      branch: "main",
    });
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({ ok: true });
  });

  it("leaves status, apply and rollback available when mirror scheduling is disabled", async () => {
    const fixture = await deployment();
    const config = resolveUpdaterConfig({
      RAKAZO_DEPLOY_DIR: fixture.deployDir,
      RAKAZO_UPDATER_TOKEN: token,
      RAKAZO_IMAGE: "registry.example.com/mirror/app",
      RAKAZO_AUTO_UPDATE_INTERVAL_HOURS: "6",
    });
    const run: UpdaterCommandRunner = async (command) =>
      command === "git" ? ok(`${targetCommit}\trefs/tags/v1.1.0\n`) : ok();
    const subject = createUpdaterApp(config, { run });
    const state = await subject.request("/state", { headers: authorized });
    expect(state.status).toBe(200);
    await expect(state.json()).resolves.toMatchObject({
      autoUpdateIntervalHours: 0,
      autoUpdateDisabledReason: expect.stringContaining("manual controls"),
    });
    await expect(applyStableUpdate(subject)).rejects.toThrow(/official stable release image/);
    const applied = await request(subject, "/apply", {
      repoUrl: "https://github.com/elie222/rakazo",
      branch: "main",
    });
    await expect(applied.json()).resolves.toMatchObject({ ok: true });
    const rolledBack = await request(subject, "/rollback");
    await expect(rolledBack.json()).resolves.toMatchObject({ ok: true });
  });

  it("reports a disabled schedule for a managed computer mirror", async () => {
    const fixture = await deployment();
    const config = resolveUpdaterConfig({
      RAKAZO_DEPLOY_DIR: fixture.deployDir,
      RAKAZO_UPDATER_TOKEN: token,
      RAKAZO_COMPUTER_IMAGE: "registry.example.com/mirror/computer",
      RAKAZO_UPDATE_SERVICES: "supervisor,computer",
      RAKAZO_AUTO_UPDATE_INTERVAL_HOURS: "6",
    });
    const subject = createUpdaterApp(config, { run: async () => ok() });
    const state = await subject.request("/state", { headers: authorized });
    expect(state.status).toBe(200);
    await expect(state.json()).resolves.toMatchObject({
      autoUpdateIntervalHours: 0,
      autoUpdateDisabledReason: expect.stringContaining("managed computer"),
    });
    await expect(applyStableUpdate(subject)).rejects.toThrow(/managed computer/);
  });

  it.each([true, false])("logs whether image recovery succeeded: %s", async (recovered) => {
    const fixture = await deployment();
    const run: UpdaterCommandRunner = async (command, args, options) => {
      if (command === "git")
        return ok(`${currentCommit}\trefs/tags/v1.0.0\n${targetCommit}\trefs/tags/v1.1.0\n`);
      const cached = cachedImage(args);
      if (cached) return cached;
      if (args[0] === "ps") return ok("a".repeat(12));
      if (args[0] === "exec") return ok(currentCommit);
      if (args.includes("up")) {
        if (options.env?.RAKAZO_IMAGE_TAG === `sha-${currentCommit}` && recovered) return ok();
        return failed("container health check failed");
      }
      return ok();
    };
    const error = await applyStableUpdate(createUpdaterApp(fixture.config, { run })).catch(
      (error: unknown) => error,
    );
    expect(error).toHaveProperty(
      "message",
      expect.stringContaining(
        recovered ? "Recovery status: not-required" : "Recovery status: manual",
      ),
    );
    expect(error).toHaveProperty(
      "message",
      expect.stringContaining(
        recovered ? "restored the previously running" : "runtime may contain a mix of versions",
      ),
    );
    expect(error).toHaveProperty(
      "message",
      expect.stringContaining("container health check failed"),
    );
  });

  it("reports an unavailable stable release without deploying main as a fallback", async () => {
    const fixture = await deployment();
    const run = async (command: string) => {
      expect(command).toBe("git");
      return ok(`${targetCommit}\trefs/tags/v2.0.0-rc.1\n`);
    };
    await expect(applyStableUpdate(createUpdaterApp(fixture.config, { run }))).rejects.toThrow(
      /no published release tags/,
    );
    expect(await readFile(fixture.config.envFile, "utf8")).toContain("RAKAZO_IMAGE_TAG=v1.0.0");
  });

  it("refuses a rollback when no previous tag was recorded", async () => {
    const fixture = await deployment("RAKAZO_IMAGE_TAG=v1.0.0\n");
    const response = await createUpdaterApp(fixture.config).request("/rollback", {
      method: "POST",
      headers: authorized,
    });
    expect(response.status).toBe(400);
    const payload = (await response.json()) as { error: string };
    expect(payload.error).toMatch(/nothing to roll back/);
  });

  it("reports the deployment it manages without touching Docker", async () => {
    const fixture = await deployment();
    const response = await createUpdaterApp(fixture.config).request("/state", {
      headers: authorized,
    });
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      deployDir: fixture.deployDir,
      currentTag: "v1.0.0",
      previousTag: "v0.9.0",
      checkout: { present: false },
    });
  });

  it("fails closed when the deployment environment cannot be read", async () => {
    const response = await app.request("/state", { headers: authorized });
    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toMatchObject({ error: expect.stringMatching(/\.env/) });
  });

  it("refuses a failed plan without leaving a rejection that could stop the process", async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on("unhandledRejection", onUnhandled);
    try {
      const subject = createUpdaterApp(
        resolveUpdaterConfig({
          RAKAZO_DEPLOY_DIR: "/rakazo-updater-tests-no-such-directory",
          RAKAZO_UPDATER_TOKEN: token,
        }),
      );
      const input = { repoUrl: "https://github.com/elie222/rakazo", branch: "main" };
      for (let attempt = 0; attempt < 2; attempt += 1) {
        const response = await request(subject, "/plan", input);
        expect(response.status).toBe(400);
        await expect(response.json()).resolves.toMatchObject({
          error: expect.stringMatching(/\.env/),
        });
      }
      await new Promise((resolve) => setImmediate(resolve));
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
    expect(unhandled).toEqual([]);
  });
});

describe("updater orchestration", () => {
  it("serializes updates before their asynchronous preflight can race", async () => {
    const fixture = await deployment();
    const pendingRelease = deferred<ReturnType<typeof ok>>();
    const atRemote = deferred();
    const run: UpdaterCommandRunner = async (command, args) => {
      if (command === "git" && args.includes("ls-remote")) {
        atRemote.resolve();
        return pendingRelease.promise;
      }
      return ok();
    };
    const subject = createUpdaterApp(fixture.config, { run });
    const input = { repoUrl: "https://github.com/elie222/rakazo", branch: "main" };
    const first = request(subject, "/apply", input);
    await atRemote.promise;
    const second = await request(subject, "/apply", input);
    expect(second.status).toBe(400);
    await expect(second.json()).resolves.toEqual({ error: "An update is already running." });
    pendingRelease.resolve(ok(`${targetCommit}\trefs/tags/v1.1.0\n`));
    expect((await first).status).toBe(200);
  });

  it.each([
    ["decoys listed first", ["feature/main", "old-main", "main"]],
    ["decoys listed last", ["main", "feature/main", "old-main"]],
  ])("plans a fork build from exactly refs/heads/main with %s", async (_label, names) => {
    const fixture = await deployment();
    await mkdir(path.join(fixture.deployDir, ".git"));
    const decoyCommit = "9".repeat(40);
    const lines = names.map(
      (name) => `${name === "main" ? targetCommit : decoyCommit}\trefs/heads/${name}`,
    );
    const calls: string[][] = [];
    const run: UpdaterCommandRunner = async (_command, args) => {
      calls.push(args);
      if (args.includes("ls-remote")) return ok(`${lines.join("\n")}\n`);
      return ok();
    };
    const subject = createUpdaterApp(fixture.config, { run });
    const response = await request(subject, "/plan", {
      repoUrl: "https://github.com/example/fork",
      branch: "main",
    });
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({ targetCommit });
    expect(calls.find((args) => args.includes("ls-remote"))?.at(-1)).toBe("refs/heads/main");
  });

  it("refuses a fork branch that only decoy refs match", async () => {
    const fixture = await deployment();
    await mkdir(path.join(fixture.deployDir, ".git"));
    const run: UpdaterCommandRunner = async (_command, args) =>
      args.includes("ls-remote") ? ok(`${"9".repeat(40)}\trefs/heads/feature/main\n`) : ok();
    const subject = createUpdaterApp(fixture.config, { run });
    const response = await request(subject, "/plan", {
      repoUrl: "https://github.com/example/fork",
      branch: "main",
    });
    expect(response.status).toBe(400);
  });

  it("restores the previous remote when a fork update fails after repointing it", async () => {
    const fixture = await deployment();
    await mkdir(path.join(fixture.deployDir, ".git"));
    const calls: Array<{ command: string; args: string[] }> = [];
    const previousRemote = "https://github.com/example/previous-fork";
    const nextRemote = "https://github.com/example/next-fork";
    const run: UpdaterCommandRunner = async (command, args) => {
      calls.push({ command, args });
      const joined = args.join(" ");
      if (joined === "rev-parse HEAD") return ok(currentCommit);
      if (joined === "rev-parse --abbrev-ref HEAD") return ok("main");
      if (joined === "remote get-url origin") return ok(previousRemote);
      if (args.includes("status") || joined === "ls-files --others --exclude-standard") return ok();
      if (args.includes("ls-remote")) return ok(`${targetCommit}\trefs/heads/main\n`);
      if (args[0] === "fetch") return failed("registry unavailable");
      return ok();
    };
    const subject = createUpdaterApp(fixture.config, { run });
    const response = await request(subject, "/apply", { repoUrl: nextRemote, branch: "main" });
    const record = (await response.json()) as ServerUpdateRun;
    expect(record.ok).toBe(false);
    expect(record.steps.map((step) => step.id)).toEqual(["remote", "fetch", "restore-remote"]);
    expect(
      calls.filter(({ args }) => args.slice(0, 3).join(" ") === "remote set-url origin"),
    ).toEqual([
      { command: "git", args: ["remote", "set-url", "origin", nextRemote] },
      { command: "git", args: ["remote", "set-url", "origin", previousRemote] },
    ]);
  });

  it("restores the prior image after a recreate fails health checks", async () => {
    const fixture = await deployment();
    const calls: Array<{ command: string; args: string[]; env?: Record<string, string> }> = [];
    let upCalls = 0;
    const run: UpdaterCommandRunner = async (command, args, options) => {
      calls.push({ command, args, env: options.env });
      if (command === "git") return ok(`${targetCommit}\trefs/tags/v1.1.0\n`);
      if (args.includes("pull")) return ok("pulled");
      if (args.includes("up")) {
        upCalls += 1;
        return upCalls === 1 ? failed("api did not become healthy") : ok("restored");
      }
      return ok();
    };
    const subject = createUpdaterApp(fixture.config, { run });
    const response = await request(subject, "/apply", {
      repoUrl: "https://github.com/elie222/rakazo",
      branch: "main",
    });
    const record = (await response.json()) as ServerUpdateRun;
    expect(record).toMatchObject({ ok: false, restart: "not-required" });
    expect(record.steps.map((step) => step.id)).toEqual(["pull", "recreate", "recover"]);
    expect(record.restartAdvice).toMatch(/restored the previously running v1\.0\.0 image/);
    const composeUp = calls.filter(({ args }) => args.includes("up"));
    expect(composeUp).toHaveLength(2);
    expect(composeUp[0]?.args).toEqual(expect.arrayContaining(["--wait", "--pull", "never"]));
    expect(composeUp[0]?.args).toContain("--no-build");
    expect(composeUp[1]?.args).toContain("--no-build");
    expect(composeUp[0]?.env?.RAKAZO_IMAGE_TAG).toBe(`sha-${targetCommit}`);
    expect(composeUp[1]?.env?.RAKAZO_IMAGE_TAG).toBe("v1.0.0");
    expect(await readFile(path.join(fixture.deployDir, ".env"), "utf8")).toContain(
      "RAKAZO_IMAGE_TAG=v1.0.0",
    );

    const state = await subject.request("/state", { method: "GET", headers: authorized });
    expect(state.status).toBe(200);
    await expect(state.json()).resolves.toMatchObject({
      running: false,
      lastRun: { ok: false, fromTag: "v1.0.0", toTag: `sha-${targetCommit}` },
    });
  });

  it("validates selected protected images before pinning, then recreates without pulling or building", async () => {
    const fixture = await deployment(
      "POSTGRES_APP_USER=rakazo_runtime\nRAKAZO_IMAGE_TAG=v1.0.0\nRAKAZO_IMAGE_TAG_PREVIOUS=v0.9.0\n",
    );
    const calls: Array<{ args: string[]; env?: Record<string, string>; envFile: string }> = [];
    const run: UpdaterCommandRunner = async (command, args, invocation) => {
      calls.push({
        args,
        env: invocation.env,
        envFile: await readFile(fixture.config.envFile, "utf8"),
      });
      if (command === "git" && args.includes("ls-remote"))
        return ok(`${targetCommit}\trefs/tags/v1.1.0\n`);
      return ok();
    };
    const response = await request(createUpdaterApp(fixture.config, { run }), "/apply", {
      repoUrl: "https://github.com/elie222/rakazo",
      branch: "main",
    });
    const record = (await response.json()) as ServerUpdateRun;
    expect(record.ok).toBe(true);
    const pull = calls.find(({ args }) => args.includes("pull"));
    const inspect = calls.find(({ args }) => args.includes("{{json .Config}}"));
    const up = calls.find(({ args }) => args.includes("up"));
    expect(pull?.envFile).toContain("RAKAZO_IMAGE_TAG=v1.0.0");
    expect(inspect).toBeDefined();
    expect(up?.args).toEqual(expect.arrayContaining(["--pull", "never", "--no-build"]));
    expect(up?.env?.RAKAZO_IMAGE_TAG).toBe(`sha-${targetCommit}`);
    expect(calls.findIndex(({ args }) => args.includes("pull"))).toBeLessThan(
      calls.findIndex(({ args }) => args.includes("{{json .Config}}")),
    );
    expect(calls.findIndex(({ args }) => args.includes("{{json .Config}}"))).toBeLessThan(
      calls.findIndex(({ args }) => args.includes("up")),
    );
  });

  it("rejects a changed migration command before probing credentials or changing pins", async () => {
    const fixture = await deployment(
      "POSTGRES_APP_USER=rakazo_runtime\nRAKAZO_IMAGE_TAG=v1.0.0\nRAKAZO_IMAGE_TAG_PREVIOUS=v0.9.0\n",
    );
    const calls: Array<{ args: string[]; envFile: string }> = [];
    const model = (tag: string) =>
      JSON.stringify({
        services: {
          postgres: {
            environment: {
              POSTGRES_USER: "rakazo",
              POSTGRES_DB: "rakazo",
              POSTGRES_APP_USER: "rakazo_runtime",
            },
            networks: { default: {} },
          },
          migrate: {
            image: `ghcr.io/elie222/rakazo/api:${tag}`,
            working_dir: "/app/apps/api",
            command: ["sh", "-ec", "exec pnpm db:deploy"],
            environment: {
              DATABASE_URL: "postgres://rakazo_runtime:fixture@postgres:5432/rakazo",
              DATABASE_MIGRATION_URL: "postgres://rakazo:fixture@postgres:5432/rakazo",
            },
            networks: { default: {} },
          },
        },
      });
    const run: UpdaterCommandRunner = async (command, args, invocation) => {
      calls.push({ args, envFile: await readFile(fixture.config.envFile, "utf8") });
      if (command === "git" && args.includes("ls-remote"))
        return ok(`${targetCommit}\trefs/tags/v1.1.0\n`);
      if (command === "docker" && args.includes("config"))
        return ok(model(invocation.env?.RAKAZO_IMAGE_TAG ?? "v1.0.0"));
      return ok();
    };
    const response = await request(createUpdaterApp(fixture.config, { run }), "/apply", {
      repoUrl: "https://github.com/elie222/rakazo",
      branch: "main",
    });
    await expect(response.json()).resolves.toMatchObject({
      ok: false,
      error: expect.stringContaining("migration path"),
    });
    expect(calls.some(({ args }) => args.includes("pull"))).toBe(false);
    expect(calls.some(({ args }) => args.includes("psql"))).toBe(false);
    expect(calls.some(({ args }) => args.includes("up"))).toBe(false);
    expect(await readFile(fixture.config.envFile, "utf8")).toContain("RAKAZO_IMAGE_TAG=v1.0.0");
  });

  it("revalidates the restored Compose target before restoring pins or containers", async () => {
    const fixture = await deployment(
      "POSTGRES_APP_USER=rakazo_runtime\nRAKAZO_IMAGE_TAG=v1.0.0\nRAKAZO_IMAGE_TAG_PREVIOUS=v0.9.0\n",
    );
    const calls: Array<{ args: string[]; env?: Record<string, string>; envFile: string }> = [];
    let upCalls = 0;
    const run: UpdaterCommandRunner = async (command, args, invocation) => {
      calls.push({
        args,
        env: invocation.env,
        envFile: await readFile(fixture.config.envFile, "utf8"),
      });
      if (command === "git" && args.includes("ls-remote"))
        return ok(`${targetCommit}\trefs/tags/v1.1.0\n`);
      if (args.includes("up")) return ++upCalls === 1 ? failed("target health check failed") : ok();
      return ok();
    };
    const response = await request(createUpdaterApp(fixture.config, { run }), "/apply", {
      repoUrl: "https://github.com/elie222/rakazo",
      branch: "main",
    });
    await expect(response.json()).resolves.toMatchObject({ ok: false, restart: "not-required" });
    const recoveryConfig = calls.find(
      ({ args, env, envFile }) =>
        args.includes("config") &&
        env?.RAKAZO_IMAGE_TAG === "v1.0.0" &&
        envFile.includes(`RAKAZO_IMAGE_TAG=sha-${targetCommit}`),
    );
    const recover = calls.find(
      ({ args, envFile }) => args.includes("up") && envFile.includes("RAKAZO_IMAGE_TAG=v1.0.0"),
    );
    expect(recoveryConfig).toBeDefined();
    expect(recover).toBeDefined();
    expect(calls.indexOf(recoveryConfig!)).toBeLessThan(calls.indexOf(recover!));
    expect(await readFile(fixture.config.envFile, "utf8")).toContain("RAKAZO_IMAGE_TAG=v1.0.0");
  });

  it("refuses automatic recovery if the failed rollout activated a formerly legacy database", async () => {
    const fixture = await deployment();
    const calls: string[][] = [];
    let attemptedRollout = false;
    const run: UpdaterCommandRunner = async (_command, args) => {
      calls.push(args);
      if (args.includes("ls-remote")) return ok(`${targetCommit}\trefs/tags/v1.1.0\n`);
      if (args.includes("psql")) return ok(attemptedRollout ? "t\n" : "f\n");
      if (args.includes("up")) {
        attemptedRollout = true;
        return failed("target health check failed");
      }
      if (args.includes("{{json .Config}}")) return ok("{}");
      return ok();
    };
    const response = await request(createUpdaterApp(fixture.config, { run }), "/apply", {
      repoUrl: "https://github.com/elie222/rakazo",
      branch: "main",
    });
    await expect(response.json()).resolves.toMatchObject({ ok: false, restart: "manual" });
    expect(calls.filter((args) => args.includes("up"))).toHaveLength(1);
    expect(calls.some((args) => args.includes("{{json .Config}}"))).toBe(true);
    expect(await readFile(fixture.config.envFile, "utf8")).toContain(
      `RAKAZO_IMAGE_TAG=sha-${targetCommit}`,
    );
  });

  it("refuses an update when the merged runtime configuration is unresolved", async () => {
    const fixture = await deployment();
    const calls: string[][] = [];
    const run: UpdaterCommandRunner = async (_command, args) => {
      calls.push(args);
      if (args.includes("ls-remote")) return ok(`${targetCommit}\trefs/tags/v1.1.0\n`);
      if (args.includes("config")) return ok("{}");
      return ok();
    };
    const response = await request(createUpdaterApp(fixture.config, { run }), "/apply", {
      repoUrl: "https://github.com/elie222/rakazo",
      branch: "main",
    });
    const result = await response.json();
    expect(result).toMatchObject({ ok: false });
    expect(await readFile(fixture.config.envFile, "utf8")).toContain("RAKAZO_IMAGE_TAG=v1.0.0");
    expect(calls.some((args) => args.includes("up"))).toBe(false);
  });

  it("resets a fork checkout when recreate fails after the fast-forward", async () => {
    const fixture = await deployment("RAKAZO_IMAGE_TAG=local\n");
    await mkdir(path.join(fixture.deployDir, ".git"));
    const calls: string[][] = [];
    let upCalls = 0;
    const run: UpdaterCommandRunner = async (command, args) => {
      calls.push(args);
      const joined = args.join(" ");
      if (joined === "rev-parse HEAD") {
        // After the merge step the checkout is on the target; before that it is still current.
        const merged = calls.some((seen) => seen[0] === "merge");
        return ok(merged ? targetCommit : currentCommit);
      }
      if (joined === "rev-parse --abbrev-ref HEAD") return ok("main");
      if (joined === "remote get-url origin") return ok("https://github.com/example/fork");
      if (args.includes("status") || joined === "ls-files --others --exclude-standard") return ok();
      if (args.includes("ls-remote")) return ok(`${targetCommit}\trefs/heads/main\n`);
      if (command === "docker" && args.includes("up")) {
        upCalls += 1;
        return upCalls === 1 ? failed("api did not become healthy") : ok("restored");
      }
      return ok();
    };
    const response = await request(createUpdaterApp(fixture.config, { run }), "/apply", {
      repoUrl: "https://github.com/example/fork",
      branch: "main",
    });
    const record = (await response.json()) as ServerUpdateRun;
    expect(record.ok).toBe(false);
    expect(record.steps.map((step) => step.id)).toEqual([
      "fetch",
      "checkout",
      "merge",
      "build-images",
      "recreate",
      "restore-checkout",
      "recover",
    ]);
    expect(calls).toContainEqual(["checkout", "-B", "main", currentCommit]);
    expect(await readFile(path.join(fixture.deployDir, ".env"), "utf8")).toContain(
      "RAKAZO_IMAGE_TAG=local",
    );
  });

  it("restores the prior branch when merge fails after checkout switches", async () => {
    const fixture = await deployment("RAKAZO_IMAGE_TAG=local\n");
    await mkdir(path.join(fixture.deployDir, ".git"));
    const calls: string[][] = [];
    const run: UpdaterCommandRunner = async (_command, args) => {
      calls.push(args);
      const joined = args.join(" ");
      if (joined === "rev-parse HEAD") return ok(currentCommit);
      if (joined === "rev-parse --abbrev-ref HEAD") return ok("deploy");
      if (joined === "remote get-url origin") return ok("https://github.com/example/fork");
      if (args.includes("status") || joined === "ls-files --others --exclude-standard") return ok();
      if (args.includes("ls-remote")) return ok(`${targetCommit}\trefs/heads/main\n`);
      if (args[0] === "merge") return failed("not a fast-forward");
      return ok();
    };
    const response = await request(createUpdaterApp(fixture.config, { run }), "/apply", {
      repoUrl: "https://github.com/example/fork",
      branch: "main",
    });
    const record = (await response.json()) as ServerUpdateRun;
    expect(record.ok).toBe(false);
    expect(record.steps.map((step) => step.id)).toEqual([
      "fetch",
      "checkout",
      "merge",
      "restore-checkout",
    ]);
    expect(calls).toContainEqual(["checkout", "-B", "deploy", currentCommit]);
  });

  it("rolls back from the cached image without trusting the registry tag again", async () => {
    const fixture = await deployment();
    const calls: string[][] = [];
    const run: UpdaterCommandRunner = async (_command, args) => {
      calls.push(args);
      return ok();
    };
    const response = await request(createUpdaterApp(fixture.config, { run }), "/rollback");
    const record = (await response.json()) as ServerUpdateRun;
    expect(record.ok).toBe(true);
    expect(calls.some((args) => args.includes("pull"))).toBe(false);
    expect(calls.find((args) => args.includes("up"))).toEqual(
      expect.arrayContaining(["--pull", "never"]),
    );
  });

  it.each([false, true])(
    "requires a compatible Compose file for an activated deployment: %s",
    async (compatible) => {
      const fixture = await deployment(
        "POSTGRES_APP_USER=rakazo_runtime\nRAKAZO_IMAGE_TAG=v1.0.0\nRAKAZO_IMAGE_TAG_PREVIOUS=v0.9.0\n",
      );
      const [composeFile] = fixture.config.composeFiles;
      await mkdir(path.dirname(composeFile!), { recursive: true });
      const source = await readFile(
        new URL("../../compose/docker-compose.images.yml", import.meta.url),
        "utf8",
      );
      await writeFile(
        composeFile!,
        compatible
          ? source
          : source.replace("exec pnpm db:deploy:compose-runtime", "exec pnpm db:deploy"),
      );
      const calls: string[][] = [];
      const run: UpdaterCommandRunner = async (_command, args) => {
        calls.push(args);
        return ok();
      };
      const response = await request(createUpdaterApp(fixture.config, { run }), "/rollback");
      const result = await response.json();
      if (compatible) {
        expect(result).toMatchObject({ ok: true });
      } else {
        expect(JSON.stringify(result)).toContain("migration path or selected images");
      }
      expect(calls.some((args) => args.includes("up"))).toBe(compatible);
    },
  );

  // The compatibility guard must derive protection from the deployment's effective merged
  // runtime configuration and the database's owner-written activation record, not solely from
  // a POSTGRES_APP_USER assignment: an override-based cutover never sets that variable.
  const incompatibleDeployment = async (
    env = "RAKAZO_IMAGE_TAG=v1.0.0\nRAKAZO_IMAGE_TAG_PREVIOUS=v0.9.0\n",
  ) => {
    const fixture = await deployment(env);
    const [composeFile] = fixture.config.composeFiles;
    await mkdir(path.dirname(composeFile!), { recursive: true });
    const source = await readFile(
      new URL("../../compose/docker-compose.images.yml", import.meta.url),
      "utf8",
    );
    await writeFile(
      composeFile!,
      source.replace("exec pnpm db:deploy:compose-runtime", "exec pnpm db:deploy"),
    );
    return fixture;
  };

  it("refuses a rollback for an activated override-based deployment without POSTGRES_APP_USER", async () => {
    const fixture = await incompatibleDeployment(
      "POSTGRES_APP_USER=rakazo_runtime\nRAKAZO_IMAGE_TAG=v1.0.0\nRAKAZO_IMAGE_TAG_PREVIOUS=v0.9.0\n",
    );
    const calls: string[][] = [];
    const run: UpdaterCommandRunner = async (_command, args) => {
      calls.push(args);
      // The runtime-authority probe runs the deployment's migrate service with its effective
      // merged environment: the persistent DSN override names the designated login, and the
      // database reports the owner-written activation record.
      if (args.includes("psql")) {
        return ok("login=rakazo_runtime role=rakazo_app activation=activated\n");
      }
      return ok();
    };
    const response = await request(createUpdaterApp(fixture.config, { run }), "/rollback");
    const result = await response.json();
    expect(JSON.stringify(result)).toContain("migration path or selected images");
    expect(calls.some((args) => args.includes("up"))).toBe(false);
    expect(calls.some((args) => args.includes("config"))).toBe(true);
  });

  it("refuses a rollback when the database is unreachable and the DSN names the designated runtime", async () => {
    const fixture = await incompatibleDeployment(
      "POSTGRES_APP_USER=rakazo_runtime\nRAKAZO_IMAGE_TAG=v1.0.0\nRAKAZO_IMAGE_TAG_PREVIOUS=v0.9.0\n",
    );
    const run: UpdaterCommandRunner = async (_command, args) =>
      args.includes("psql")
        ? ok("login=rakazo_runtime role=rakazo_app activation=unreachable\n")
        : ok();
    const response = await request(createUpdaterApp(fixture.config, { run }), "/rollback");
    const result = await response.json();
    expect(JSON.stringify(result)).toContain("migration path or selected images");
  });

  it("keeps a Compose-declared runtime role designated even when the probe cannot run", async () => {
    const fixture = await incompatibleDeployment(
      "POSTGRES_APP_USER=rakazo_runtime\nRAKAZO_IMAGE_TAG=v1.0.0\nRAKAZO_IMAGE_TAG_PREVIOUS=v0.9.0\n",
    );
    // role=rakazo_runtime arrives from the merged configuration, not from the database probe.
    const run: UpdaterCommandRunner = async (_command, args) =>
      args.includes("psql")
        ? ok("login=rakazo_app role=rakazo_runtime activation=unreachable\n")
        : ok();
    const response = await request(createUpdaterApp(fixture.config, { run }), "/rollback");
    const result = await response.json();
    expect(JSON.stringify(result)).toContain("migration path or selected images");
  });

  it("allows a legacy rollback when the effective configuration stays legacy", async () => {
    const fixture = await incompatibleDeployment();
    const calls: string[][] = [];
    const run: UpdaterCommandRunner = async (_command, args) => {
      calls.push(args);
      return args.includes("psql")
        ? ok("login=rakazo_app role=rakazo_app activation=legacy\n")
        : ok();
    };
    const response = await request(createUpdaterApp(fixture.config, { run }), "/rollback");
    const result = await response.json();
    expect(result).toMatchObject({ ok: true });
    expect(calls.some((args) => args.includes("up"))).toBe(true);
  });

  it("refuses a rollback when the probe cannot run and the merged configuration names the designated runtime", async () => {
    const fixture = await incompatibleDeployment();
    const calls: string[][] = [];
    const run: UpdaterCommandRunner = async (_command, args) => {
      calls.push(args);
      if (args.includes("psql")) {
        // The probe command itself fails: an old Compose CLI, a missing image, a stopped engine.
        return { ok: false, exitCode: 1, stdout: "", output: "" };
      }
      if (args.includes("config")) {
        return ok(
          JSON.stringify({
            services: {
              migrate: {
                environment: {
                  DATABASE_URL: "postgres://rakazo_runtime:fixture@postgres:5432/rakazo",
                },
              },
            },
          }),
        );
      }
      return ok();
    };
    const response = await request(createUpdaterApp(fixture.config, { run }), "/rollback");
    const result = await response.json();
    expect(JSON.stringify(result)).toContain("migration path or selected images");
    expect(calls.some((args) => args.includes("up"))).toBe(false);
    expect(calls.some((args) => args.includes("config"))).toBe(true);
  });

  it("refuses a legacy-looking rollback when Compose cannot prove the effective database endpoint", async () => {
    const fixture = await incompatibleDeployment();
    const run: UpdaterCommandRunner = async (_command, args) => {
      if (args.includes("psql")) {
        return { ok: false, exitCode: 1, stdout: "", output: "" };
      }
      if (args.includes("config")) {
        return ok(
          JSON.stringify({
            services: {
              migrate: {
                environment: {
                  DATABASE_URL: "postgres://rakazo_app:fixture@postgres:5432/rakazo",
                },
              },
            },
          }),
        );
      }
      return ok();
    };
    const response = await request(createUpdaterApp(fixture.config, { run }), "/rollback");
    const result = await response.json();
    expect(result).toMatchObject({
      ok: false,
      error: expect.stringContaining("migration path or selected images"),
    });
  });

  it("refuses when neither the probe nor merged configuration can establish authority", async () => {
    const fixture = await incompatibleDeployment();
    const run: UpdaterCommandRunner = async (_command, args) =>
      args.includes("psql")
        ? { ok: false, exitCode: 1, stdout: "", output: "" }
        : args.includes("config")
          ? { ok: false, exitCode: 1, stdout: "", output: "" }
          : ok();
    const response = await request(createUpdaterApp(fixture.config, { run }), "/rollback");
    const result = await response.json();
    expect(result).toMatchObject({
      ok: false,
      error: expect.stringContaining("migration path or selected images"),
    });
  });

  it("refuses a legacy migration DSN when runtime authority cannot be proven", async () => {
    const fixture = await incompatibleDeployment();
    const run: UpdaterCommandRunner = async (_command, args) => {
      if (args.includes("psql")) {
        return { ok: false, exitCode: 1, stdout: "", output: "" };
      }
      if (args.includes("config")) {
        return ok(
          JSON.stringify({
            services: {
              migrate: {
                environment: {
                  // The repository's normal legacy shape: the migration DSN runs as the owner,
                  // the runtime DSN as the legacy login. The owner login is not a designation.
                  DATABASE_URL: "postgres://rakazo_app:fixture@postgres:5432/rakazo",
                  DATABASE_MIGRATION_URL: "postgres://rakazo:fixture@postgres:5432/rakazo",
                },
              },
            },
          }),
        );
      }
      return ok();
    };
    const response = await request(createUpdaterApp(fixture.config, { run }), "/rollback");
    const result = await response.json();
    expect(result).toMatchObject({
      ok: false,
      error: expect.stringContaining("migration path or selected images"),
    });
  });

  it("refuses when the probe cannot run and only a renamed service carries a designated DSN", async () => {
    const fixture = await incompatibleDeployment();
    const run: UpdaterCommandRunner = async (_command, args) => {
      if (args.includes("psql")) {
        return { ok: false, exitCode: 1, stdout: "", output: "" };
      }
      if (args.includes("config")) {
        return ok(
          JSON.stringify({
            services: {
              app: {
                environment: {
                  DATABASE_URL: "postgres://rakazo_runtime:fixture@postgres:5432/rakazo",
                },
              },
            },
          }),
        );
      }
      return ok();
    };
    const response = await request(createUpdaterApp(fixture.config, { run }), "/rollback");
    const result = await response.json();
    expect(JSON.stringify(result)).toContain("migration path or selected images");
  });

  it("falls back to the merged configuration when the probe output is partial", async () => {
    const fixture = await incompatibleDeployment();
    const run: UpdaterCommandRunner = async (_command, args) => {
      if (args.includes("psql")) {
        // A truncated report is not an answer: no activation verdict is present.
        return ok("login=rakazo_app\n");
      }
      if (args.includes("config")) {
        return ok(
          JSON.stringify({
            services: {
              migrate: {
                environment: {
                  DATABASE_MIGRATION_URL: "postgres://rakazo_runtime:fixture@postgres:5432/rakazo",
                },
              },
            },
          }),
        );
      }
      return ok();
    };
    const response = await request(createUpdaterApp(fixture.config, { run }), "/rollback");
    const result = await response.json();
    expect(JSON.stringify(result)).toContain("migration path or selected images");
  });

  it("refuses when POSTGRES_USER names the runtime login and the runtime DSN matches", async () => {
    const fixture = await deployment(
      "RAKAZO_IMAGE_TAG=v1.0.0\nRAKAZO_IMAGE_TAG_PREVIOUS=v0.9.0\nPOSTGRES_USER=rakazo_runtime\n",
    );
    const [composeFile] = fixture.config.composeFiles;
    await mkdir(path.dirname(composeFile!), { recursive: true });
    const source = await readFile(
      new URL("../../compose/docker-compose.images.yml", import.meta.url),
      "utf8",
    );
    await writeFile(
      composeFile!,
      source.replace("exec pnpm db:deploy:compose-runtime", "exec pnpm db:deploy"),
    );
    const run: UpdaterCommandRunner = async (_command, args) => {
      if (args.includes("psql")) {
        return { ok: false, exitCode: 1, stdout: "", output: "" };
      }
      if (args.includes("config")) {
        return ok(
          JSON.stringify({
            services: {
              migrate: {
                environment: {
                  DATABASE_URL: "postgres://rakazo_runtime:fixture@postgres:5432/rakazo",
                },
              },
            },
          }),
        );
      }
      return ok();
    };
    const response = await request(createUpdaterApp(fixture.config, { run }), "/rollback");
    const result = await response.json();
    expect(JSON.stringify(result)).toContain("migration path or selected images");
  });

  it("refuses an empty owner assignment when Compose cannot prove a legacy endpoint", async () => {
    const fixture = await deployment(
      "RAKAZO_IMAGE_TAG=v1.0.0\nRAKAZO_IMAGE_TAG_PREVIOUS=v0.9.0\nPOSTGRES_USER=\n",
    );
    const [composeFile] = fixture.config.composeFiles;
    await mkdir(path.dirname(composeFile!), { recursive: true });
    const source = await readFile(
      new URL("../../compose/docker-compose.images.yml", import.meta.url),
      "utf8",
    );
    await writeFile(
      composeFile!,
      source.replace("exec pnpm db:deploy:compose-runtime", "exec pnpm db:deploy"),
    );
    const run: UpdaterCommandRunner = async (_command, args) => {
      if (args.includes("psql")) {
        return { ok: false, exitCode: 1, stdout: "", output: "" };
      }
      if (args.includes("config")) {
        return ok(
          JSON.stringify({
            services: {
              migrate: {
                environment: {
                  DATABASE_URL: "postgres://rakazo_app:fixture@postgres:5432/rakazo",
                  DATABASE_MIGRATION_URL: "postgres://rakazo:fixture@postgres:5432/rakazo",
                },
              },
            },
          }),
        );
      }
      return ok();
    };
    const response = await request(createUpdaterApp(fixture.config, { run }), "/rollback");
    const result = await response.json();
    expect(result).toMatchObject({
      ok: false,
      error: expect.stringContaining("migration path or selected images"),
    });
  });

  it("refuses when the migration-only DSN does not prove a local legacy endpoint", async () => {
    const fixture = await incompatibleDeployment();
    const run: UpdaterCommandRunner = async (_command, args) => {
      if (args.includes("psql")) {
        return { ok: false, exitCode: 1, stdout: "", output: "" };
      }
      if (args.includes("config")) {
        return ok(
          JSON.stringify({
            services: {
              migrate: {
                environment: {
                  // No runtime DSN, no declared role: the migration path alone carries the
                  // designated credential, which an old migration could use on a retired login.
                  DATABASE_MIGRATION_URL: "postgres://rakazo_runtime:fixture@postgres:5432/rakazo",
                },
              },
            },
          }),
        );
      }
      return ok();
    };
    const response = await request(createUpdaterApp(fixture.config, { run }), "/rollback");
    const result = await response.json();
    expect(JSON.stringify(result)).toContain("migration path or selected images");
  });

  it("refuses an owner-only migration DSN when Compose cannot prove a legacy endpoint", async () => {
    const fixture = await incompatibleDeployment();
    const run: UpdaterCommandRunner = async (_command, args) => {
      if (args.includes("psql")) {
        return { ok: false, exitCode: 1, stdout: "", output: "" };
      }
      if (args.includes("config")) {
        return ok(
          JSON.stringify({
            services: {
              migrate: {
                environment: {
                  DATABASE_MIGRATION_URL: "postgres://rakazo:fixture@postgres:5432/rakazo",
                },
              },
            },
          }),
        );
      }
      return ok();
    };
    const response = await request(createUpdaterApp(fixture.config, { run }), "/rollback");
    const result = await response.json();
    expect(result).toMatchObject({
      ok: false,
      error: expect.stringContaining("migration path or selected images"),
    });
  });

  it("refuses when the probe cannot run and a designated DSN sits beside legacy ones", async () => {
    const fixture = await incompatibleDeployment();
    const run: UpdaterCommandRunner = async (_command, args) => {
      if (args.includes("psql")) {
        return { ok: false, exitCode: 1, stdout: "", output: "" };
      }
      if (args.includes("config")) {
        return ok(
          JSON.stringify({
            services: {
              migrate: {
                environment: {
                  DATABASE_URL: "postgres://rakazo_app:fixture@postgres:5432/rakazo",
                },
              },
              api: {
                environment: {
                  DATABASE_URL: "postgres://rakazo_runtime:fixture@postgres:5432/rakazo",
                },
              },
            },
          }),
        );
      }
      return ok();
    };
    const response = await request(createUpdaterApp(fixture.config, { run }), "/rollback");
    const result = await response.json();
    expect(JSON.stringify(result)).toContain("migration path or selected images");
  });

  it("refuses a rollback when the merged configuration declares a Compose runtime role and the probe cannot run", async () => {
    const fixture = await incompatibleDeployment();
    const run: UpdaterCommandRunner = async (_command, args) => {
      if (args.includes("psql")) {
        return { ok: false, exitCode: 1, stdout: "", output: "" };
      }
      if (args.includes("config")) {
        return ok(
          JSON.stringify({
            services: {
              migrate: {
                environment: {
                  DATABASE_URL: "postgres://rakazo_app:fixture@postgres:5432/rakazo",
                  RAKAZO_COMPOSE_RUNTIME_ROLE: "rakazo_runtime",
                },
              },
            },
          }),
        );
      }
      return ok();
    };
    const response = await request(createUpdaterApp(fixture.config, { run }), "/rollback");
    const result = await response.json();
    expect(JSON.stringify(result)).toContain("migration path or selected images");
  });

  it("resolves the runtime authority through the merged Compose file list, overlays last", async () => {
    const deployDir = await mkdtemp(path.join(os.tmpdir(), "rakazo-updater-overlay-"));
    temporaryDirectories.push(deployDir);
    const config = resolveUpdaterConfig({
      RAKAZO_DEPLOY_DIR: deployDir,
      RAKAZO_UPDATER_TOKEN: token,
      RAKAZO_COMPOSE_FILE: "compose/base.yml:compose/override.yml",
    });
    await mkdir(path.join(deployDir, "compose"), { recursive: true });
    await writeFile(
      path.join(deployDir, ".env"),
      "POSTGRES_APP_USER=rakazo_runtime\nRAKAZO_IMAGE_TAG=v1.0.0\nRAKAZO_IMAGE_TAG_PREVIOUS=v0.9.0\n",
    );
    const source = await readFile(
      new URL("../../compose/docker-compose.images.yml", import.meta.url),
      "utf8",
    );
    for (const file of ["base.yml", "override.yml"]) {
      await writeFile(
        path.join(deployDir, "compose", file),
        source.replace("exec pnpm db:deploy:compose-runtime", "exec pnpm db:deploy"),
      );
    }
    const calls: string[][] = [];
    const run: UpdaterCommandRunner = async (_command, args) => {
      calls.push(args);
      return args.includes("psql")
        ? ok("login=rakazo_runtime role=rakazo_app activation=activated\n")
        : ok();
    };
    const response = await request(createUpdaterApp(config, { run }), "/rollback");
    const result = await response.json();
    expect(JSON.stringify(result)).toContain("migration path or selected images");
    const probe = calls.find((args) => args.includes("config"));
    expect(probe).toBeTruthy();
    const probeArgv = probe!.join(" ");
    expect(probeArgv.indexOf("base.yml")).toBeGreaterThan(-1);
    expect(probeArgv.indexOf("base.yml")).toBeLessThan(probeArgv.indexOf("override.yml"));
  });

  it("preserves the environment owner and surrounding values with mode 0600", async () => {
    const fixture = await deployment("FAKE_SETTING=kept\nRAKAZO_IMAGE_TAG=v1.0.0\n");
    const envFile = path.join(fixture.deployDir, ".env");
    await chmod(envFile, 0o644);
    const before = await lstat(envFile);
    const run: UpdaterCommandRunner = async (command) =>
      command === "git" ? ok(`${targetCommit}\trefs/tags/v1.1.0\n`) : ok();
    const response = await request(createUpdaterApp(fixture.config, { run }), "/apply", {
      repoUrl: "https://github.com/elie222/rakazo",
      branch: "main",
    });
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({ ok: true });
    const after = await lstat(envFile);
    expect({ uid: after.uid, gid: after.gid, mode: after.mode & 0o777 }).toEqual({
      uid: before.uid,
      gid: before.gid,
      mode: 0o600,
    });
    expect(await readFile(envFile, "utf8")).toMatch(/FAKE_SETTING=kept/);
  });

  it("adds a missing app database password before recreating, so newer Compose files start", async () => {
    const fixture = await deployment("POSTGRES_PASSWORD=kept\nRAKAZO_IMAGE_TAG=v1.0.0\n");
    const envFile = path.join(fixture.deployDir, ".env");
    let envAtRecreate = "";
    const run: UpdaterCommandRunner = async (command, args) => {
      if (command === "git") return ok(`${targetCommit}\trefs/tags/v1.1.0\n`);
      if (args.includes("up")) envAtRecreate = await readFile(envFile, "utf8");
      return ok();
    };
    const response = await request(createUpdaterApp(fixture.config, { run }), "/apply", {
      repoUrl: "https://github.com/elie222/rakazo",
      branch: "main",
    });
    await expect(response.json()).resolves.toMatchObject({ ok: true });
    expect(envAtRecreate).toMatch(/^POSTGRES_APP_PASSWORD=[0-9a-f]{32}$/m);
    expect(envAtRecreate).toMatch(/^POSTGRES_PASSWORD=kept$/m);
  });

  it("refuses to replace a symlinked deployment environment", async () => {
    const fixture = await deployment();
    const envFile = path.join(fixture.deployDir, ".env");
    const target = path.join(fixture.deployDir, "fake-target");
    await writeFile(target, "RAKAZO_IMAGE_TAG=v1.0.0\n");
    await rm(envFile);
    await symlink(target, envFile);
    const run: UpdaterCommandRunner = async (command) =>
      command === "git" ? ok(`${targetCommit}\trefs/tags/v1.1.0\n`) : ok();
    const response = await request(createUpdaterApp(fixture.config, { run }), "/apply", {
      repoUrl: "https://github.com/elie222/rakazo",
      branch: "main",
    });
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      ok: false,
      error: expect.stringMatching(/persist/),
    });
    expect(await readFile(target, "utf8")).toBe("RAKAZO_IMAGE_TAG=v1.0.0\n");
  });

  it("fails closed when it cannot verify checkout cleanliness", async () => {
    const fixture = await deployment();
    await mkdir(path.join(fixture.deployDir, ".git"));
    const run: UpdaterCommandRunner = async (_command, args) => {
      const joined = args.join(" ");
      if (joined === "rev-parse HEAD") return ok(currentCommit);
      if (joined === "rev-parse --abbrev-ref HEAD") return ok("main");
      if (joined === "remote get-url origin") return ok("https://github.com/example/fork");
      if (args.includes("status")) return failed("cannot read index");
      return ok();
    };
    const response = await request(createUpdaterApp(fixture.config, { run }), "/apply", {
      repoUrl: "https://github.com/example/fork",
      branch: "main",
    });
    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toMatchObject({
      error: expect.stringMatching(/verified/),
    });
  });
});

describe("child process environment", () => {
  it("declares the deployment directory safe so git works on a non-root checkout", () => {
    // The child environment is rebuilt from an allowlist, so GIT_CONFIG_* set on the Compose
    // service never reaches git. Without these three, every git call exits 128 with "detected
    // dubious ownership" on the layout docs/self-host-production.md recommends.
    const env = commandEnvironment({ RAKAZO_DEPLOY_DIR: "/srv/rakazo" });
    expect(env.GIT_CONFIG_COUNT).toBe("1");
    expect(env.GIT_CONFIG_KEY_0).toBe("safe.directory");
    expect(env.GIT_CONFIG_VALUE_0).toBe("/srv/rakazo");
  });

  it("keeps the exemption scoped to the deployment directory, whoever calls it", () => {
    const env = commandEnvironment(
      { RAKAZO_DEPLOY_DIR: "/opt/rakazo" },
      { GIT_CONFIG_VALUE_0: "*", GIT_CONFIG_COUNT: "9" },
    );
    expect(env.GIT_CONFIG_VALUE_0).toBe("/opt/rakazo");
    expect(env.GIT_CONFIG_COUNT).toBe("1");
  });

  it("sets no git ownership exemption when no deployment directory is known", () => {
    const env = commandEnvironment({ PATH: "/usr/bin" });
    expect(env.GIT_CONFIG_COUNT).toBeUndefined();
    expect(env.GIT_CONFIG_KEY_0).toBeUndefined();
    expect(env.GIT_CONFIG_VALUE_0).toBeUndefined();
  });

  it("passes operational settings and explicit overrides without leaking application secrets", () => {
    const env = commandEnvironment(
      {
        PATH: "/usr/bin",
        HTTPS_PROXY: "http://proxy.invalid",
        BETTER_AUTH_SECRET: "fake-secret-that-must-not-leak",
        DATABASE_URL: "postgres://fake.invalid/db",
        AXIOM_TOKEN: "fake-axiom-token",
        LOG_LEVEL: "debug",
      },
      { RAKAZO_IMAGE_TAG: "sha-123" },
    );
    expect(env).toMatchObject({
      PATH: "/usr/bin",
      HTTPS_PROXY: "http://proxy.invalid",
      RAKAZO_IMAGE_TAG: "sha-123",
      GIT_TERMINAL_PROMPT: "0",
    });
    expect(env.BETTER_AUTH_SECRET).toBeUndefined();
    expect(env.DATABASE_URL).toBeUndefined();
    expect(env.AXIOM_TOKEN).toBeUndefined();
    expect(env.LOG_LEVEL).toBeUndefined();
  });

  it("restores detached checkouts without attaching to a branch tip", () => {
    expect(restoreCheckoutArgv("HEAD", currentCommit)).toEqual([
      "checkout",
      "--detach",
      currentCommit,
    ]);
    expect(restoreCheckoutArgv(null, currentCommit)).toEqual([
      "checkout",
      "--detach",
      currentCommit,
    ]);
    expect(restoreCheckoutArgv("deploy", currentCommit)).toEqual([
      "checkout",
      "-B",
      "deploy",
      currentCommit,
    ]);
  });
});

describe("runHostCommand", () => {
  it("passes shell syntax to git as one argument and refuses any other program", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "rakazo-host-command-"));
    temporaryDirectories.push(dir);
    const bin = path.join(dir, "bin");
    await mkdir(bin);
    const out = path.join(dir, "argv.json");
    const git = path.join(bin, "git");
    await writeFile(
      git,
      `#!${process.execPath}\nconst fs = require("node:fs");\nfs.writeFileSync(process.env.ARGV_OUT, JSON.stringify(process.argv.slice(2)));\n`,
    );
    await chmod(git, 0o755);
    const payload = "a; touch pwned $(id)";
    const result = await runHostCommand("git", ["status", payload], {
      cwd: dir,
      timeoutMs: 5_000,
      env: { PATH: bin, ARGV_OUT: out },
    });
    expect(result.ok).toBe(true);
    expect(JSON.parse(await readFile(out, "utf8"))).toEqual(["status", payload]);

    const marker = path.join(dir, "pwned");
    const bash = path.join(bin, "bash");
    await writeFile(
      bash,
      `#!${process.execPath}\nrequire("node:fs").writeFileSync(${JSON.stringify(marker)}, "ran");\n`,
    );
    await chmod(bash, 0o755);
    const refused = await runHostCommand("bash", ["-c", payload], {
      cwd: dir,
      timeoutMs: 1_000,
      env: { PATH: bin },
    });
    expect(refused).toEqual({
      ok: false,
      exitCode: null,
      stdout: "",
      output: "Refusing to run an unexpected program.",
    });
    await expect(readFile(marker, "utf8")).rejects.toThrow();

    const nul = await runHostCommand("docker", ["a\0b"], { cwd: dir, timeoutMs: 1_000 });
    expect(nul).toEqual({
      ok: false,
      exitCode: null,
      stdout: "",
      output: "Refusing to run an unexpected program.",
    });
  });
});
