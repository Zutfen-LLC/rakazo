import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import type { NativeAuthDiagnosticStage } from "./native-auth-diagnostics";
import {
  isNativeAuthDiagnosticStage,
  nativeAuthDiagnostic,
  nativeAuthDiagnosticStages,
} from "./native-auth-diagnostics";

const script = fileURLToPath(
  new URL("../../../../.github/scripts/summarize-native-auth-log.py", import.meta.url),
);
function summarize(log: string) {
  const result = spawnSync(
    "python3",
    [
      "-c",
      "import runpy,sys; ns=runpy.run_path(sys.argv[1]); sys.stdout.write(ns['receipt'](sys.stdin))",
      script,
    ],
    { input: log, encoding: "utf8" },
  );
  expect(result.status, result.stderr).toBe(0);
  return result.stdout;
}

describe("fixture-only native auth diagnostics", () => {
  it("is silent by default and requires the exact opt-in", () => {
    const log = vi.spyOn(console, "info").mockImplementation(() => {});
    for (const value of [undefined, "false", "1"]) {
      vi.stubEnv("EXPO_PUBLIC_NATIVE_AUTH_DIAGNOSTICS", value);
      nativeAuthDiagnostic("account-signout-started");
    }
    expect(log).not.toHaveBeenCalled();
  });

  it("only emits the finite static stage marker", () => {
    vi.stubEnv("EXPO_PUBLIC_NATIVE_AUTH_DIAGNOSTICS", "true");
    const log = vi.spyOn(console, "info").mockImplementation(() => {});
    nativeAuthDiagnostic("navigation-dispatched");
    expect(log).toHaveBeenCalledExactlyOnceWith("[NATIVE_AUTH_DIAG] navigation-dispatched");
    expect(isNativeAuthDiagnosticStage("private-user@example.test")).toBe(false);
    nativeAuthDiagnostic("private-user@example.test" as NativeAuthDiagnosticStage);
    expect(log).toHaveBeenCalledTimes(1);
  });

  it("cannot change auth behavior when the log sink throws", () => {
    vi.stubEnv("EXPO_PUBLIC_NATIVE_AUTH_DIAGNOSTICS", "true");
    vi.spyOn(console, "info").mockImplementation(() => {
      throw new Error("unavailable sink");
    });
    expect(() => nativeAuthDiagnostic("navigation-dispatched")).not.toThrow();
  });

  it("recognizes timestamped logcat but emits no raw or unknown content", () => {
    const input = [
      "12-03 12:00:00.000 123 456 I ReactNativeJS: [NATIVE_AUTH_DIAG] account-signout-started",
      "12-03 12:00:00.001 123 456 I ReactNativeJS: [NATIVE_AUTH_DIAG] navigation-dispatched",
      "secret=private-value",
      "[NATIVE_AUTH_DIAG] private-user@example.test",
      "[NATIVE_AUTH_DIAG] signin-mounted private-value",
    ].join("\n");
    const output = summarize(input);
    expect(output).toContain("navigation-dispatched: observed\n");
    expect(output).toContain("signin-mounted: not-observed\n");
    expect(output).not.toMatch(/private|secret|12-03|ReactNativeJS/);
    expect(output.trim().split("\n")).toEqual(
      nativeAuthDiagnosticStages.map(
        (stage) =>
          `${stage}: ${["account-signout-started", "navigation-dispatched"].includes(stage) ? "observed" : "not-observed"}`,
      ),
    );
  });

  it("drops sign-in markers from before the latest sign-out attempt", () => {
    const output = summarize(
      "[NATIVE_AUTH_DIAG] signin-ready-has-session\n" +
        "[NATIVE_AUTH_DIAG] account-signout-started\n" +
        "[NATIVE_AUTH_DIAG] signin-mounted\n" +
        "[NATIVE_AUTH_DIAG] account-signout-started\n" +
        "[NATIVE_AUTH_DIAG] saved-server-revoke-failure\n",
    );
    expect(output).toContain("signin-ready-has-session: not-observed\n");
    expect(output).toContain("signin-mounted: not-observed\n");
    expect(output).toContain("saved-server-revoke-failure: observed\n");
  });

  it("exports only fixed UI booleans and never fixture hierarchy text", () => {
    const uiScript = fileURLToPath(
      new URL("../../../../.github/scripts/summarize-native-auth-ui.py", import.meta.url),
    );
    const result = spawnSync("python3", [uiScript], {
      input:
        '<hierarchy><node text="Sign up for Rakazo"/><node content-desc="Email"/>' +
        '<node text="private-user@example.test"/><node text="private-password"/>' +
        '<node text="Sign in to Rakazo PRIVATE"/></hierarchy>',
      encoding: "utf8",
    });
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain("UI hierarchy available: yes\n");
    expect(result.stdout).toContain("sign-up-title: observed\n");
    expect(result.stdout).toContain("email-field: observed\n");
    expect(result.stdout).toContain("sign-in-title: not-observed\n");
    expect(result.stdout).not.toMatch(/private|PRIVATE|example|password"|<node/);
  });

  it("reports unavailable rather than reproducing malformed private XML", () => {
    const uiScript = fileURLToPath(
      new URL("../../../../.github/scripts/summarize-native-auth-ui.py", import.meta.url),
    );
    const result = spawnSync("python3", [uiScript], {
      input: '<node text="private-user@example.test"',
      encoding: "utf8",
    });
    expect(result.status).toBe(0);
    expect(result.stdout).toBe("UI hierarchy available: no\n");
    expect(result.stderr).toBe("");
  });
});
