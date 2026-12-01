import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { activationProbeArgv } from "./runtime-authority.js";

/**
 * The probe runs as a script string inside the deployment's migrate image, so a broken script
 * (a truncated SQL statement, a hung cleanup) cannot be caught by stubbing the command runner.
 * These tests execute the real script against a stubbed `pg` module, which also asserts the
 * SQL arrives as one complete statement.
 */
const target = { composeFiles: ["/deploy/compose.yml"], envFiles: ["/deploy/.env"] };
const script = activationProbeArgv({ ...target, projectName: "probe-test" }).args.at(-1) ?? "";

const stub = `
const Module = require("node:module");
const originalResolve = Module._resolveFilename;
Module._resolveFilename = function (request, ...rest) {
  if (request === "pg") return __filename;
  return originalResolve.call(this, request, ...rest);
};
const seen = [];
class Client {
  constructor(options) { seen.push(String(options.connectionString)); }
  async connect() {
    if (process.env.PROBE_CONNECT_FAILS) throw new Error(process.env.PROBE_CONNECT_FAILS);
  }
  async query(sql, params) {
    const text = String(sql);
    for (const fragment of [
      "pg_db_role_setting",
      "pg_db_role_setting s JOIN pg_catalog.pg_database d ON d.oid = s.setdatabase",
      "current_database() AND s.setrole = 0",
      "split_part(e, chr(61), 1) = ANY ($1)",
      "AS attested",
    ]) {
      if (!text.includes(fragment)) {
        throw new Error("the probe SQL arrived truncated: missing " + JSON.stringify(fragment));
      }
    }
    if (JSON.stringify(params?.[0]) !== JSON.stringify([
      "rakazo.bot_memory_fresh_runtime_role",
      "rakazo.bot_memory_runtime_role",
      "rakazo.bot_memory_legacy_roles",
    ])) {
      throw new Error("the probe SQL did not receive the activation keys");
    }
    return { rows: [{ attested: process.env.PROBE_ATTESTED === "legacy" ? false : true }] };
  }
  async end() {}
}
module.exports = { Client };
`;

let directory: string;
const runProbe = (env: Record<string, string>) =>
  execFileSync(process.execPath, ["-r", path.join(directory, "pg-stub.cjs"), "-e", script], {
    env: {
      ...process.env,
      DATABASE_URL: "postgres://rakazo_runtime:fixture@postgres:5432/rakazo",
      DATABASE_MIGRATION_URL: "postgres://fixture_migrator:fixture@postgres:5432/rakazo",
      RAKAZO_COMPOSE_RUNTIME_ROLE: "rakazo_app",
      ...env,
    },
    encoding: "utf8",
    timeout: 20_000,
  }).trim();

describe("the activation probe script", () => {
  afterAll(() => {
    if (directory) rmSync(directory, { recursive: true, force: true });
  });

  it("reports the effective login, role, and an activated record as one line", () => {
    directory = mkdtempSync(path.join(os.tmpdir(), "rakazo-probe-script-"));
    writeFileSync(path.join(directory, "pg-stub.cjs"), stub);
    expect(runProbe({})).toBe(
      "login=rakazo_runtime migration=fixture_migrator role=rakazo_app activation=activated",
    );
  });

  it("reports a legacy database", () => {
    expect(runProbe({ PROBE_ATTESTED: "legacy" })).toBe(
      "login=rakazo_runtime migration=fixture_migrator role=rakazo_app activation=legacy",
    );
  });

  it("falls back to the app DSN and reports unreachable, exiting instead of hanging", () => {
    expect(
      runProbe({ PROBE_CONNECT_FAILS: "connection refused", DATABASE_MIGRATION_URL: "" }),
    ).toBe("login=rakazo_runtime migration=unset role=rakazo_app activation=unreachable");
  });
});
