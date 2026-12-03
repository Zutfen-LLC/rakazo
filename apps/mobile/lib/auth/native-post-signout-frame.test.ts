import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

const script = fileURLToPath(
  new URL("../../../../.github/scripts/capture-mobile-android-screenshots.sh", import.meta.url),
);
const complete = [
  "local-session-clear-success",
  "account-signout-started",
  "account-signout-resolved",
  "signin-mounted",
  "signin-ready-no-session",
]
  .map((s) => `${s}: observed`)
  .join("\n");

it.each([
  ["disabled opt-in", { EXPO_PUBLIC_NATIVE_AUTH_DIAGNOSTICS: "false" }, complete, false],
  ["non-fixture endpoint", { EXPO_PUBLIC_API_URL: "https://example.invalid" }, complete, false],
  [
    "missing local clearing",
    {},
    complete.replace(
      "local-session-clear-success: observed",
      "local-session-clear-success: not-observed",
    ),
    false,
  ],
  [
    "fresh sign-in not mounted",
    {},
    complete.replace("signin-mounted: observed", "signin-mounted: not-observed"),
    false,
  ],
  ["settled fixture sign-out", {}, complete, true],
])("captures a frame only for %s", (_name, extra, receipt, expected) => {
  const fn = readFileSync(script, "utf8").match(
    /^capture_post_signout_frame\(\) \{[\s\S]*?^\}/m,
  )?.[0];
  expect(fn, "bounded screenshot capture function").toBeDefined();
  const dir = mkdtempSync(join(tmpdir(), "rakazo-frame-control-"));
  try {
    writeFileSync(join(dir, "stages"), receipt);
    // Controlled unit fixture, not a hosted screenshot or native execution receipt.
    writeFileSync(join(dir, "adb"), '#!/bin/sh\nprintf "controlled-fixture-frame"\n', {
      mode: 0o700,
    });
    const result = spawnSync(
      "bash",
      [
        "-c",
        `${fn}\ncapture_post_signout_frame "$1" "$2"`,
        "test",
        join(dir, "stages"),
        join(dir, "frame.png"),
      ],
      {
        env: {
          ...process.env,
          CI: "1",
          EXPO_PUBLIC_NATIVE_AUTH_DIAGNOSTICS: "true",
          EXPO_PUBLIC_API_URL: "http://10.0.2.2:3110",
          ...extra,
          PATH: `${dir}:${process.env.PATH}`,
        },
        encoding: "utf8",
      },
    );
    expect(result.status, result.stderr).toBe(0);
    expect(existsSync(join(dir, "frame.png"))).toBe(expected);
    if (expected)
      expect(readFileSync(join(dir, "frame.png"), "utf8")).toBe("controlled-fixture-frame");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
