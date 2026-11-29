import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const script = fileURLToPath(
  new URL("../../.github/scripts/capture-mobile-android-screenshots.sh", import.meta.url),
);
const marker = "synthetic-native-secret-marker";

for (const result of [0, 27]) {
  test(`R01 capture preserves exit ${result} without exporting child output`, () => {
    const dir = mkdtempSync(path.join(tmpdir(), "r01-evidence-"));
    try {
      const bin = path.join(dir, "bin");
      mkdirSync(bin);
      const apk = path.join(dir, "apps/mobile/android/app/build/outputs/apk/release");
      mkdirSync(apk, { recursive: true });
      writeFileSync(path.join(apk, "app-release.apk"), "fake APK bytes");
      const fake = (name, body) =>
        writeFileSync(path.join(bin, name), `#!/bin/bash\n${body}\n`, { mode: 0o755 });
      fake("adb", `if [[ $1 == shell ]]; then printf '34\\n'; else printf '${marker}\\n'; fi`);
      fake("pnpm", `printf '${marker}\\n'; printf '${marker}\\n' >&2; exit ${result}`);
      const run = spawnSync("bash", [script], {
        cwd: dir,
        encoding: "utf8",
        env: {
          PATH: `${bin}:${process.env.PATH}`,
          RUNNER_TEMP: dir,
          R01_NATIVE_QUALIFICATION: "true",
        },
      });
      assert.ifError(run.error);
      assert.equal(run.status, result);
      assert.equal(run.stderr, "");
      assert.doesNotMatch(run.stdout, new RegExp(marker));
      assert.match(
        readFileSync(path.join(dir, "rakazo-mobile-screenshots.log"), "utf8"),
        new RegExp(marker),
      );
      const evidence = path.join(dir, "test-report/r01-native-evidence");
      assert.deepEqual(readdirSync(evidence).sort(), [
        "apk.sha256",
        "emulator.txt",
        "exit.txt",
        "stage.txt",
      ]);
      for (const file of readdirSync(evidence))
        assert.doesNotMatch(readFileSync(path.join(evidence, file), "utf8"), new RegExp(marker));
      assert.equal(
        readFileSync(path.join(evidence, "exit.txt"), "utf8"),
        `Native execution exit: ${result}\n`,
      );
      assert.equal(
        readFileSync(path.join(evidence, "stage.txt"), "utf8"),
        result === 0 ? "completed\n" : "native-flows\n",
      );
      assert.deepEqual(readdirSync(path.join(dir, "test-report/mobile-screenshots")), []);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
}

test("generic Android capture preserves the failed stage and keeps raw output private", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "android-evidence-"));
  try {
    const bin = path.join(dir, "bin");
    const report = path.join(dir, "test-report/mobile-android-ci");
    mkdirSync(bin);
    mkdirSync(report, { recursive: true });
    writeFileSync(path.join(bin, "adb"), `#!/bin/bash\necho '${marker}' >&2\nexit 27\n`, {
      mode: 0o755,
    });
    const run = spawnSync("bash", [script], {
      cwd: dir,
      encoding: "utf8",
      env: { PATH: `${bin}:${process.env.PATH}`, RUNNER_TEMP: dir },
    });
    assert.ifError(run.error);
    assert.equal(run.status, 27);
    const evidence = readFileSync(path.join(report, "interaction.txt"), "utf8");
    assert.equal(evidence, "install-apk\n");
    assert.doesNotMatch(evidence, new RegExp(marker));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
