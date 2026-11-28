import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readdirSync, readFileSync, readlinkSync } from "node:fs";
import { join, relative } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const root = new URL("../../", import.meta.url);
const read = (path) => readFileSync(new URL(path, root), "utf8");
const list = (directory) =>
  readdirSync(new URL(`${directory}/`, root), { recursive: true, withFileTypes: true })
    .filter((entry) => !entry.isDirectory())
    .map((entry) =>
      relative(fileURLToPath(root), join(entry.parentPath, entry.name)).replaceAll("\\", "/"),
    )
    .sort();
const activePaths = list(".github/workflows");
const executablePaths = [
  ...activePaths,
  ...list(".github/actions"),
  ...list(".depot/workflows"),
  ".depot/actions",
].sort();
const active = new Map(activePaths.map((path) => [path, read(path)]));
const workflow = (name) => active.get(`.github/workflows/${name}.yml`);
const job = (name, id) => {
  const chunks = workflow(name).split(`\n  ${id}:\n`);
  assert.equal(chunks.length, 2, `${name}/${id}`);
  return chunks[1].split(/\n {2}[\w-]+:\n/)[0];
};
const upstream =
  "github.repository == 'elie222/rakazo' && github.server_url == 'https://github.com'";

test("workflow and composite changes require an explicit sync review", () => {
  const reviewed = JSON.parse(read(".github/organization-ci-manifest.json"));
  assert.deepEqual(executablePaths, Object.keys(reviewed).sort());
  for (const path of executablePaths) {
    assert.equal(
      createHash("sha256")
        .update(path === ".depot/actions" ? readlinkSync(new URL(path, root)) : read(path))
        .digest("hex"),
      reviewed[path],
      path,
    );
  }
});

test("allowed events and reusable workflows cannot enter inherited release or deployment", () => {
  const runnable = {
    ci: ["push", "pull_request", "workflow_dispatch"],
    "computer-replay": ["pull_request", "workflow_dispatch"],
    "dependency-security": ["pull_request", "push", "schedule", "workflow_dispatch"],
    "desktop-macos-screenshot": ["push", "pull_request"],
    "mobile-android-screenshots": ["workflow_dispatch", "pull_request"],
    "mobile-ios-simulator": ["pull_request", "workflow_dispatch"],
    "nightly-verification": ["schedule", "workflow_dispatch"],
    playwright: ["workflow_dispatch", "workflow_call"],
    "protected-browser": ["pull_request", "workflow_dispatch"],
    "publish-server-image": ["pull_request"],
    security: ["pull_request", "push", "schedule", "workflow_dispatch"],
    "test-suites": ["workflow_call"],
    "topology-verification": ["workflow_dispatch"],
    "translation-catalogs": ["push", "workflow_dispatch"],
  };
  assert.deepEqual(
    activePaths,
    Object.keys(runnable)
      .map((name) => `.github/workflows/${name}.yml`)
      .sort(),
  );
  for (const [name, events] of Object.entries(runnable)) {
    const text = workflow(name);
    const triggers = text.split(/^on:\s*$/m)[1].split(/^\S/m)[0];
    assert.deepEqual(
      [...triggers.matchAll(/^ {2}([\w-]+):/gm)].map((match) => match[1]),
      events,
      name,
    );
    assert.doesNotMatch(
      text,
      /\b(?:workflow_run|pull_request_target|issue_comment):|\bsecrets:\s+inherit/,
    );
    for (const match of text.matchAll(/\buses: (\S+)/g)) {
      const target = match[1];
      if (target.startsWith("./.github/workflows/")) {
        assert.ok(
          ["./.github/workflows/test-suites.yml", "./.github/workflows/playwright.yml"].includes(
            target,
          ),
        );
      } else if (target.startsWith("./.github/actions/")) {
        assert.ok(
          ["setup-workspace", "start-postgres", "setup-trivy"].includes(target.split("/").at(-1)),
        );
      } else {
        assert.match(target, /@[a-f0-9]{40}$/);
        assert.doesNotMatch(target, /depot/i);
      }
    }
  }
  assert.doesNotMatch(workflow("ci"), /^ {2}(?:publish-|deploy-)/m);
  assert.doesNotMatch(workflow("playwright"), /publish_report|S3_|publish-playwright/);
  assert.doesNotMatch(workflow("publish-server-image"), /^ {2}(?:build|build-depot|publish):/m);
  for (const id of ["extract", "publish"])
    assert.ok(job("translation-catalogs", id).includes(upstream));
  for (const id of ["image-tags", "published-images"])
    assert.ok(job("dependency-security", id).includes(upstream));
  assert.match(workflow("publish-server-image"), /push: false/);
});

test("PR validation is Depot independent and keeps the canonical validation paths", () => {
  const tests = job("ci", "tests");
  assert.doesNotMatch(tests, /^ {4}if:/m);
  assert.match(tests, /uses: \.\/\.github\/workflows\/test-suites\.yml/);
  assert.match(tests, /runner: ubuntu-latest/);
  assert.match(tests, /postgres_on_pr: true/);
  assert.ok(read(".depot/workflows/ci.yml").includes(`    if: ${upstream}\n`));
  for (const [id, command] of Object.entries({
    build: "pnpm build && node scripts/checks/bundle-size.mjs",
    "static-checks": "pnpm lint",
    "unit-tests-shard": "--shard=",
    "unit-tests-processes": "--project processes",
    "test-integration-shard": 'pnpm test:integration --shard="$SHARD/4"',
    "test-postgres-upgrade": "upgrade-postgres.docker-test.sh",
  })) {
    assert.ok(job("test-suites", id).includes(command), id);
  }
  assert.match(job("test-suites", "build"), /@rakazo\/desktop exec playwright test/);
  assert.match(job("test-suites", "static-checks"), /pnpm check/);
  assert.match(job("test-suites", "test-integration-shard"), /exit "\$status"/);
  assert.match(job("test-suites", "test-integration"), /!inputs\.postgres_on_pr/);
  assert.match(job("ci", "test-e2e"), /workflows\/playwright\.yml/);
  assert.match(workflow("security"), /dependency-review-action/);
  assert.match(workflow("security"), /codeql-action\/analyze/);
  assert.match(workflow("dependency-security"), /pnpm audit/);
});

test("Android validates the selected revision without consent or external evidence publication", () => {
  const android = workflow("mobile-android-screenshots");
  assert.match(android, /test "\$actual" = "\$EXPECTED_SHA"/);
  assert.match(android, /image: postgres:18-alpine/);
  assert.match(android, /:rakazo-notifications:testDebugUnitTest/);
  assert.match(android, /sha256sum --check --strict/);
  assert.match(android, /run-ci-android-emulator\.sh/);
  assert.doesNotMatch(android, /secrets\.|gallery|reactivecircus/);
  assert.match(
    read(".github/scripts/run-ci-android-emulator.sh"),
    /--install "\$image" <\/dev\/null/,
  );
});
