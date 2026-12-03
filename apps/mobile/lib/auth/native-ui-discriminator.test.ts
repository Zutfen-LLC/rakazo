import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { isNativeAuthDiagnosticStage } from "./native-auth-diagnostics";

const scripts = fileURLToPath(new URL("../../../../.github/scripts/", import.meta.url));
function logReceipt(input: string) {
  const result = spawnSync(
    "python3",
    [
      "-c",
      "import runpy,sys; ns=runpy.run_path(sys.argv[1]); sys.stdout.write(ns['receipt'](sys.stdin))",
      `${scripts}/summarize-native-auth-log.py`,
    ],
    { input, encoding: "utf8" },
  );
  expect(result.status, result.stderr).toBe(0);
  return result.stdout;
}

it("recognizes only fixed native discriminator stages", () => {
  for (const stage of [
    "signin-root-active",
    "signin-root-other",
    "signin-root-unavailable",
    "signin-locale-english",
    "signin-locale-other",
    "signin-mode-in",
    "signin-mode-up",
    "signin-mode-forgot",
    "signin-layout-nonzero",
    "signin-layout-zero",
    "app-render-boundary",
  ])
    expect(isNativeAuthDiagnosticStage(stage)).toBe(true);
  expect(isNativeAuthDiagnosticStage("signin-root-private-user@example.test")).toBe(false);
});

it("keeps only the latest mutually exclusive native snapshot since sign-out", () => {
  const result = logReceipt(
    "[NATIVE_AUTH_DIAG] app-render-boundary\n[NATIVE_AUTH_DIAG] account-signout-started\n[NATIVE_AUTH_DIAG] signin-root-other\n[NATIVE_AUTH_DIAG] signin-root-active\n[NATIVE_AUTH_DIAG] signin-locale-other\n[NATIVE_AUTH_DIAG] signin-locale-english\n[NATIVE_AUTH_DIAG] signin-mode-up\n[NATIVE_AUTH_DIAG] signin-mode-in\n[NATIVE_AUTH_DIAG] signin-layout-zero\n[NATIVE_AUTH_DIAG] signin-layout-nonzero\n",
  );
  for (const stage of [
    "signin-root-active",
    "signin-locale-english",
    "signin-mode-in",
    "signin-layout-nonzero",
  ])
    expect(result).toContain(`${stage}: observed\n`);
  for (const stage of [
    "app-render-boundary",
    "signin-root-other",
    "signin-root-unavailable",
    "signin-locale-other",
    "signin-mode-up",
    "signin-mode-forgot",
    "signin-layout-zero",
  ])
    expect(result).toContain(`${stage}: not-observed\n`);
});

it("recognizes locale-independent UI IDs without exporting unrelated values", () => {
  const result = spawnSync("python3", [`${scripts}/summarize-native-auth-ui.py`], {
    input:
      '<hierarchy><node resource-id="rakazo-auth-screen" text="private-localized-label"/><node resource-id="rakazo-auth-error"/><node resource-id="rakazo-auth-screen-private" text="private-user@example.test"/></hierarchy>',
    encoding: "utf8",
  });
  expect(result.status, result.stderr).toBe(0);
  expect(result.stdout).toContain("signin-root-id: observed\n");
  expect(result.stdout).toContain("render-fallback-id: observed\n");
  expect(result.stdout).toContain("hierarchy-has-text: observed\n");
  expect(result.stdout).not.toMatch(/private|localized|example|<node/);
});
