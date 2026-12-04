import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const capture = fileURLToPath(
  new URL("../../.github/scripts/capture-mobile-android-screenshots.sh", import.meta.url),
);

test("preserves the native suite status and retains private logs plus a bounded device receipt", (t) => {
  const root = mkdtempSync(path.join(tmpdir(), "android-diagnostics-"));
  t.after(async () => {
    const { rm } = await import("node:fs/promises");
    await rm(root, { recursive: true, force: true });
  });
  const bin = path.join(root, "bin");
  const runner = path.join(root, "runner");
  mkdirSync(bin);
  mkdirSync(runner);
  writeFileSync(
    path.join(bin, "adb"),
    `#!/bin/bash
case "$*" in
  "get-state") echo device;;
  "shell getprop ro.build.version.sdk") echo 34;;
  "shell dumpsys window") echo '  mCurrentFocus=Window{private-window-id u0 com.rakazo.app/.MainActivity}';;
  "shell dumpsys input_method") printf '  mInputShown=true\n  private-input-text\n';;
  "logcat -d -t 500") echo private-device-output;;
esac
`,
    { mode: 0o700 },
  );
  writeFileSync(
    path.join(bin, "pnpm"),
    '#!/bin/bash\nprintf "maestro:keyboard-lifecycle\\n" > "$MOBILE_ANDROID_PROGRESS"\necho private-test-output\nexit 47\n',
    { mode: 0o700 },
  );
  const result = spawnSync("bash", [capture], {
    cwd: root,
    env: {
      ...process.env,
      PATH: `${bin}:${process.env.PATH}`,
      RUNNER_TEMP: runner,
      R01_NATIVE_QUALIFICATION: "false",
    },
    encoding: "utf8",
    timeout: 10_000,
  });
  assert.equal(result.status, 47, result.stderr);
  assert.doesNotMatch(result.stdout + result.stderr, /private-(?:device|test)-output/);
  assert.match(
    readFileSync(path.join(runner, "rakazo-mobile-screenshots.log"), "utf8"),
    /private-test-output/,
  );
  assert.match(
    readFileSync(path.join(runner, "rakazo-mobile-android.log"), "utf8"),
    /private-device-output/,
  );
  assert.equal(
    readFileSync(path.join(root, "test-report/mobile-android-ci/device.txt"), "utf8"),
    "ADB state: device\nAndroid API 34: yes\nWindow focus: rakazo\nIME service state: shown\n",
  );
  assert.equal(existsSync(path.join(root, "test-report/mobile-screenshots/android.log")), false);
});
