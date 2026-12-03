import type { ServerUpdateRun } from "@rakazo/contracts";
import type { ComposeTarget, ComposeUpdateStep } from "@rakazo/core";
import {
  composeConfigArgv,
  composeUpArgv,
  DEFAULT_UPDATE_REMOTE,
  forkImageTag,
  IMAGE_TAG_ENV,
  isGitCommit,
  PREVIOUS_IMAGE_TAG_ENV,
  upsertEnvAssignments,
} from "@rakazo/core";
import { runtimeImages } from "@rakazo/core/runtime-transition";
import { bestEffort } from "@rakazo/logging";
import type { CommandResult, UpdaterCommandRunner } from "./index.js";
import { composeSupportsRuntime, resolveRuntimeAuthority } from "./runtime-authority.js";
import type { ComputerTagChange } from "./runtime-state.js";
import {
  COMPUTER_TAG_ENV,
  cacheComputerImage,
  PREVIOUS_COMPUTER_TAG_ENV,
  pruneUpdateImages,
} from "./runtime-state.js";
import type { UpdaterConfig } from "./updater-logic.js";
import { missingSecretAssignments } from "./updater-logic.js";

interface UpdateExecutorDeps {
  config: UpdaterConfig;
  composeTarget: ComposeTarget;
  run: UpdaterCommandRunner;
  git: (args: string[]) => Promise<CommandResult>;
  readEnvFile: () => Promise<string>;
  writeEnvAssignments: (assignments: Record<string, string>) => Promise<void>;
  runStep: (
    record: ServerUpdateRun,
    step: ComposeUpdateStep,
    env?: Record<string, string>,
    setError?: boolean,
  ) => Promise<boolean>;
  restoreCheckoutArgv: (branch: string | null, commit: string) => string[];
}

/** One authorized transition: checkout, admission, pin publication, rollout, and recovery. */
export function createUpdateExecutor({
  config,
  composeTarget,
  run,
  git,
  readEnvFile,
  writeEnvAssignments,
  runStep,
  restoreCheckoutArgv,
}: UpdateExecutorDeps) {
  /**
   * Pins the tag, runs the plan, and un-pins it again if the run failed, so a failed update never
   * leaves the deployment's `.env` pointing at an image the host does not have.
   */
  return async function execute(input: {
    request: { repoUrl: string; branch: string };
    currentAuthority: "designated" | "legacy" | "unknown";
    strategy: "pull" | "build";
    recoveryAllowed?: boolean;
    imageEnvironment?: Record<string, string>;
    computerTags?: ComputerTagChange;
    fromTag: string;
    originalPreviousTag: string | null;
    toTag: string | null;
    fromCommit: string | null;
    fromBranch: string | null;
    toCommit: string | null;
    restoreRemoteUrl: string | null;
    steps: ComposeUpdateStep[];
    restartAdvice: string;
  }): Promise<ServerUpdateRun> {
    const incompatible =
      "The resolved Compose migration path or selected images do not support the protected database runtime.";
    const preserveComputerHistory =
      input.computerTags?.sourceAvailable === false ||
      (input.computerTags?.fromTag === input.computerTags?.toTag && input.fromTag === input.toTag);
    let cachedComputerTag = input.computerTags?.fromTag ?? "";
    const record: ServerUpdateRun = {
      startedAt: new Date().toISOString(),
      finishedAt: null,
      ok: false,
      fromCommit: input.fromCommit,
      toCommit: input.toCommit,
      fromTag: input.fromTag,
      toTag: input.toTag,
      strategy: input.strategy,
      repoUrl: input.request.repoUrl,
      branch: input.request.branch,
      restart: "not-required",
      restartAdvice: input.restartAdvice,
      error: null,
      steps: [],
    };
    const revertAssignments = {
      [IMAGE_TAG_ENV]: input.fromTag,
      [PREVIOUS_IMAGE_TAG_ENV]: input.originalPreviousTag ?? input.fromTag,
      ...(input.computerTags
        ? {
            [COMPUTER_TAG_ENV]: input.computerTags.restoreTag ?? input.computerTags.fromTag,
            [PREVIOUS_COMPUTER_TAG_ENV]: input.computerTags.previousTag ?? "",
          }
        : {}),
    };
    // A failed Git command can still change files. Restore once before Compose recovery, or in
    // finally for failures that never reached Compose.
    let checkoutNeedsRestore = false;
    let runtimeProtected = input.currentAuthority !== "legacy";
    async function restoreCheckout() {
      if (!checkoutNeedsRestore) return true;
      checkoutNeedsRestore = false;
      if (input.fromCommit === null || !isGitCommit(input.fromCommit)) return false;
      return runStep(
        record,
        {
          id: "restore-checkout",
          label: "Restore the previous checkout",
          command: "git",
          args: restoreCheckoutArgv(input.fromBranch, input.fromCommit),
        },
        undefined,
        false,
      );
    }
    try {
      const gitSteps = input.steps.filter((step) => step.command === "git");
      const composeSteps = input.steps.filter((step) => step.command !== "git");

      for (const step of gitSteps) {
        if (step.id === "checkout" || step.id === "merge") checkoutNeedsRestore = true;
        if (!(await runStep(record, step))) return record;
      }

      // The build path only knows its tag after the fast-forward, because the tag is the commit.
      let toTag = input.toTag;
      if (input.strategy === "build") {
        const head = await git(["rev-parse", "HEAD"]);
        const commit = head.ok ? head.stdout.trim() : "";
        if (!isGitCommit(commit)) {
          record.error = "Could not read the commit to build.";
          return record;
        }
        record.toCommit = commit;
        toTag = forkImageTag(commit);
        record.toTag = toTag;
      }
      if (toTag === null) {
        record.error = "Could not resolve a target image tag.";
        return record;
      }

      const secretAssignments = missingSecretAssignments(await readEnvFile());
      const composeEnv: Record<string, string> = {
        ...secretAssignments,
        ...input.imageEnvironment,
        [IMAGE_TAG_ENV]: toTag,
        ...(input.computerTags ? { [COMPUTER_TAG_ENV]: input.computerTags.toTag } : {}),
      };
      if (record.toCommit !== null) composeEnv.GIT_SHA = record.toCommit;

      let targetModel: Awaited<ReturnType<typeof run>>;
      try {
        targetModel = await run("docker", composeConfigArgv(composeTarget).args, {
          cwd: config.deployDir,
          timeoutMs: 30_000,
          env: { COMPOSE_PROJECT_NAME: config.projectName, ...composeEnv },
        });
      } catch {
        targetModel = { ok: false, exitCode: null, stdout: "", output: "" };
      }
      if (!targetModel.ok) {
        record.error = incompatible;
        record.restartAdvice = `${incompatible} No environment pins or services were changed.`;
        return record;
      }
      const targetAuthority = await resolveRuntimeAuthority(
        "",
        run,
        composeTarget,
        config.deployDir,
        composeEnv,
      );
      runtimeProtected = input.currentAuthority !== "legacy" || targetAuthority !== "legacy";
      if (runtimeProtected && !runtimeImages(targetModel.stdout).length) {
        record.error = incompatible;
        record.restartAdvice = `${incompatible} No environment pins or services were changed.`;
        return record;
      }

      const targetPull = composeSteps.find((step) => step.id === "pull");
      const targetRecreate = composeSteps.find((step) => step.id === "recreate");
      if (targetPull && !(await runStep(record, targetPull, composeEnv))) return record;
      if (input.strategy === "build" && targetRecreate) {
        const upIndex = targetRecreate.args.indexOf("up");
        const buildIndex = targetRecreate.args.indexOf("--build");
        const buildStep: ComposeUpdateStep = {
          id: "build-images",
          label: "Build the selected target images",
          command: "docker",
          args: [
            ...targetRecreate.args.slice(0, upIndex),
            "build",
            ...targetRecreate.args.slice(buildIndex + 1),
          ],
        };
        if (!(await runStep(record, buildStep, composeEnv))) return record;
      }

      if (runtimeProtected) {
        const compatible = await composeSupportsRuntime(
          run,
          composeTarget,
          config.deployDir,
          composeEnv,
        );
        if (!compatible) {
          record.error = incompatible;
          record.restartAdvice = `${incompatible} No environment pins or services were changed.`;
          return record;
        }
      }

      if (input.computerTags && !preserveComputerHistory) {
        cachedComputerTag = await cacheComputerImage(
          config,
          upsertEnvAssignments(await readEnvFile(), input.imageEnvironment ?? {}),
          input.computerTags.fromTag,
          run,
        );
      }
      try {
        await writeEnvAssignments({
          ...secretAssignments,
          [IMAGE_TAG_ENV]: toTag,
          [PREVIOUS_IMAGE_TAG_ENV]:
            input.fromTag === toTag || input.computerTags?.sourceAvailable === false
              ? (input.originalPreviousTag ?? input.fromTag)
              : input.fromTag,
          ...(input.computerTags
            ? {
                [COMPUTER_TAG_ENV]: input.computerTags.toTag,
                [PREVIOUS_COMPUTER_TAG_ENV]: preserveComputerHistory
                  ? (input.computerTags.previousTag ?? "")
                  : cachedComputerTag,
              }
            : {}),
        });
      } catch {
        record.error = "Could not persist the target image tag in the deployment environment.";
        record.restartAdvice = `${record.error} Nothing was recreated.`;
        return record;
      }
      for (const step of composeSteps.filter((candidate) => candidate.id !== "pull")) {
        const actualStep =
          input.strategy === "build" && step.id === "recreate"
            ? { ...step, args: composeUpArgv(composeTarget).args }
            : step;
        if (!(await runStep(record, actualStep, composeEnv))) {
          const primaryError = record.error ?? `${step.label} failed.`;
          // The failed revision may have changed Compose or files it references. The old image
          // must be recreated from the old checkout, using the same configured Compose target.
          const checkoutRestored = await restoreCheckout();
          const recoveryEnv: Record<string, string> = {
            ...input.imageEnvironment,
            [IMAGE_TAG_ENV]: input.fromTag,
            ...(input.computerTags ? { [COMPUTER_TAG_ENV]: cachedComputerTag } : {}),
          };
          const recoveryAuthority =
            checkoutRestored && input.recoveryAllowed !== false
              ? await resolveRuntimeAuthority("", run, composeTarget, config.deployDir, recoveryEnv)
              : "unknown";
          const recoveryCompatible =
            step.id !== "recreate" ||
            (checkoutRestored &&
              ((!runtimeProtected && recoveryAuthority === "legacy") ||
                (await composeSupportsRuntime(run, composeTarget, config.deployDir, recoveryEnv))));
          const mayRestorePins =
            step.id !== "recreate" ||
            (checkoutRestored && recoveryCompatible && input.recoveryAllowed !== false);
          const envRestored = mayRestorePins
            ? await writeEnvAssignments(revertAssignments).then(
                () => true,
                () => false,
              )
            : false;
          if (step.id === "recreate" && (input.recoveryAllowed === false || !recoveryCompatible)) {
            record.restart = "manual";
            record.restartAdvice =
              input.recoveryAllowed === false
                ? `${primaryError} Reconciliation failed without a distinct, uniform previous release to restore. The failed target was not retried as recovery. Manual intervention is required${envRestored ? "" : "; environment pins also need repair"}.`
                : `${primaryError} Automatic recovery was refused because the prior release could not be proven compatible with the protected runtime. Target pins were left unchanged${envRestored ? "" : "; environment pins need manual repair"}.`;
          } else if (step.id === "recreate") {
            const previous = composeUpArgv(composeTarget);
            const recovered =
              checkoutRestored &&
              (await runStep(
                record,
                {
                  id: "recover",
                  label: `Restore the previously running ${input.fromTag} image`,
                  command: previous.command,
                  args: previous.args,
                },
                recoveryEnv,
                false,
              ));
            record.restart = recovered ? "not-required" : "manual";
            record.restartAdvice = recovered
              ? `${primaryError} The updater restored the previously running ${input.fromTag} image${envRestored ? " and its environment pin" : ", but could not restore the environment pin"}. Read the failed step output before retrying.`
              : `${primaryError} Automatic recovery to ${input.fromTag} ${checkoutRestored ? "also failed" : "was skipped because the previous checkout could not be restored"}${envRestored ? "" : ", and the environment pin could not be restored"}. The runtime may contain a mix of versions; use the recorded commands to recover it manually.`;
          } else {
            record.restartAdvice = `${primaryError} No service was recreated${envRestored ? ", and the prior environment pin was restored" : ", but the prior environment pin could not be restored"}. Read the failed step output before retrying.`;
          }
          record.error = primaryError;
          return record;
        }
      }
      record.ok = true;
      record.restart = "recreated";
      await bestEffort(
        "prune obsolete update images",
        readEnvFile().then((env) =>
          pruneUpdateImages(config, upsertEnvAssignments(env, input.imageEnvironment ?? {}), run),
        ),
      );
      return record;
    } finally {
      if (!record.ok && checkoutNeedsRestore && !(await restoreCheckout())) {
        record.restartAdvice = `${record.restartAdvice} The previous checkout also could not be restored; fix it before retrying.`;
      }
      if (!record.ok && input.restoreRemoteUrl !== null) {
        const restored = await runStep(
          record,
          {
            id: "restore-remote",
            label: `Restore the previous ${DEFAULT_UPDATE_REMOTE} remote`,
            command: "git",
            args: ["remote", "set-url", DEFAULT_UPDATE_REMOTE, input.restoreRemoteUrl],
          },
          undefined,
          false,
        );
        if (!restored) {
          record.restartAdvice = `${record.restartAdvice} The previous Git remote also could not be restored; fix it before retrying.`;
        }
      }
      record.finishedAt = new Date().toISOString();
    }
  };
}
