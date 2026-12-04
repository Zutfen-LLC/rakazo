import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import type { UpdaterCommandRunner } from "./index.js";
import * as guard from "./runtime-authority.js";

const cwd = "/inert";
const target = { composeFiles: ["/inert/compose.yml"], envFiles: ["/inert/.env"] };
const legacy = "postgres://rakazo_app:fixture-secret@postgres:5432/rakazo";
const owner = "postgres://rakazo:fixture-secret@postgres:5432/rakazo";
const runtime = `${legacy}?user=dedicated`;
const migrate = {
  working_dir: "/app/apps/api",
  command: [
    "sh",
    "-ec",
    String.raw`if [ "$$RAKAZO_COMPOSE_RUNTIME_ROLE" = rakazo_app ]; then
  case "$$DATABASE_URL" in
    *\?*) ;;
    postgres://rakazo_app:*) exec pnpm db:deploy ;;
  esac
fi
exec pnpm db:deploy:compose-runtime`,
  ],
  image: "registry.invalid/app:fixture",
  environment: { DATABASE_URL: legacy, DATABASE_MIGRATION_URL: owner },
};
const postgres = { environment: { POSTGRES_USER: "rakazo", POSTGRES_DB: "rakazo" } };

it("ships the designated runtime migration command that Compose selects", () => {
  const { scripts } = JSON.parse(
    readFileSync(new URL("../../../apps/api/package.json", import.meta.url), "utf8"),
  );
  expect(scripts["db:deploy:compose-runtime"]).toBe(scripts["db:deploy"]);
});

function fixture(
  services: Record<string, object> | null,
  probe = "f\n",
  inspect: string | Record<string, string> = "",
  probeOK = true,
) {
  const calls: string[][] = [];
  const run: UpdaterCommandRunner = async (_command, args) => {
    calls.push(args);
    const ok = args.includes("config") ? services !== null : !args.includes("exec") || probeOK;
    const stdout = args.includes("config")
      ? JSON.stringify({ services })
      : args.includes("exec")
        ? probe
        : args.includes("inspect")
          ? typeof inspect === "string"
            ? inspect
            : (inspect[args.at(-1) ?? ""] ?? "")
          : "";
    return { ok, stdout, exitCode: ok ? 0 : 1, output: stdout };
  };
  return { run, calls };
}

function classify(run: UpdaterCommandRunner) {
  return guard.resolveRuntimeAuthority("", run, target, cwd);
}

describe("runtime authority", () => {
  it.each([
    "",
    "legacy",
    "f extra",
    "f\nt\n",
    "f\nf\n",
    "t\n\n",
    "activation=legacy",
    "login=rakazo_app activation=legacy",
  ])("falls back to effective identity for incomplete or contradictory probe %j", async (probe) => {
    const { run, calls } = fixture({ postgres, migrate }, probe);
    expect(await classify(run)).toBe("legacy");
    expect(calls.some((args) => args.includes("exec"))).toBe(true);
  });

  it("does not equate failed config resolution with legacy or execute a probe", async () => {
    const { run, calls } = fixture(null);
    expect(await classify(run)).toBe("unknown");
    expect(calls.some((args) => args.includes("exec") || args.includes("run"))).toBe(false);
  });

  it.each([true, false])(
    "filters proven owner DSNs before aggregation (reverse=%s)",
    async (reverse) => {
      const first = { environment: { DATABASE_MIGRATION_URL: owner } };
      const second = { environment: { DATABASE_MIGRATION_URL: runtime } };
      const { run } = fixture({ postgres, ...(reverse ? { second, first } : { first, second }) });
      expect(await classify(run)).toBe("designated");
    },
  );

  it("decodes URL credentials and honors the query user's precedence", async () => {
    const { run } = fixture({
      postgres,
      api: {
        environment: {
          DATABASE_URL: "postgres://not_the_user:fixture-secret@postgres/rakazo?user=rakazo%5Fapp",
          DATABASE_MIGRATION_URL: "postgres://r%61kazo:fixture-secret@postgres/rakazo",
        },
      },
    });
    expect(await classify(run)).toBe("legacy");
  });

  it("never excludes the owner from a runtime DSN", async () => {
    const { run } = fixture({ postgres, api: { environment: { DATABASE_URL: owner } } });
    expect(await classify(run)).toBe("designated");
  });

  it("does not apply the local database verdict to a different runtime endpoint", async () => {
    const { run, calls } = fixture({
      postgres,
      migrate,
      api: {
        environment: {
          DATABASE_URL: `${legacy}?host=external.invalid`,
        },
      },
    });
    expect(await classify(run)).toBe("unknown");
    expect(calls.some((args) => args.includes("exec") || args.includes("run"))).toBe(false);
  });

  it("trusts only a complete activation response from the effective database", async () => {
    const { run, calls } = fixture({ postgres, migrate }, "t\n");
    expect(await classify(run)).toBe("designated");
    const probe = calls.find((args) => args.includes("exec"));
    expect(probe).toContain("/var/run/postgresql");
    expect(probe?.at(-1)).toContain("s.setrole = 0");
    expect(probe?.at(-1)).toContain("rakazo.bot_memory_runtime_role");
    expect(JSON.stringify(calls)).not.toContain("fixture-secret");
    expect(await classify(fixture({ postgres, migrate }, "t\n", "", false).run)).toBe("legacy");
    expect(await classify(fixture({ postgres, migrate }, "f\nt\n").run)).toBe("legacy");
  });

  it("preserves fallback for a legacy DSN and for an owner-only migration DSN", async () => {
    expect(await classify(fixture({ postgres, migrate }, "").run)).toBe("legacy");
    expect(
      await classify(
        fixture({ postgres, migrate: { environment: { DATABASE_MIGRATION_URL: owner } } }, "").run,
      ),
    ).toBe("legacy");
  });
});

describe("selected runtime path", () => {
  const inspect = JSON.stringify({
    Labels: { "org.rakazo.compose-runtime": "1" },
    Entrypoint: ["docker-entrypoint.sh"],
  });

  it("checks effective command and selected images without executing a target container", async () => {
    const { run, calls } = fixture({ postgres, migrate }, "", inspect);
    expect(await guard.composeSupportsRuntime(run, target, cwd)).toBe(true);
    expect(calls.some((args) => args.includes("inspect") && args.includes(migrate.image))).toBe(
      true,
    );
    expect(calls.some((args) => args.includes("run") || args.includes("up"))).toBe(false);
  });

  it.each([
    {
      ...migrate,
      command: ["sh", "-ec", "# exec pnpm db:deploy:compose-runtime\nexec pnpm db:deploy"],
    },
    { ...migrate, entrypoint: ["sh", "/inert/override.sh"] },
    { ...migrate, volumes: [{ target: "/app" }] },
  ])("rejects an overridden migration path before image or code execution", async (overridden) => {
    const { run, calls } = fixture({ postgres, migrate: overridden }, "", inspect);
    expect(await guard.composeSupportsRuntime(run, target, cwd)).toBe(false);
    expect(calls.some((args) => args.includes("inspect") || args.includes("run"))).toBe(false);
  });

  it("requires the selected migration image even when every serving image is compatible", async () => {
    const app = "registry.invalid/serving:compatible";
    const { run, calls } = fixture(
      { postgres, migrate, api: { image: app, environment: { DATABASE_URL: legacy } } },
      "",
      { [app]: inspect },
    );
    expect(await guard.composeSupportsRuntime(run, target, cwd)).toBe(false);
    expect(calls.some((args) => args.includes("inspect") && args.includes(migrate.image))).toBe(
      true,
    );
    expect(calls.some((args) => args.includes("run") || args.includes("up"))).toBe(false);
  });

  it("refuses an image whose compatibility is unknown", async () => {
    const unknown = "registry.invalid/unknown:target";
    const { run, calls } = fixture(
      { postgres, migrate, api: { image: unknown, environment: { DATABASE_URL: legacy } } },
      "",
      { [migrate.image]: inspect },
    );
    expect(await guard.composeSupportsRuntime(run, target, cwd)).toBe(false);
    expect(calls.some((args) => args.includes("inspect") && args.includes(unknown))).toBe(true);
  });
});
