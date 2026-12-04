import type { ComposeTarget } from "@rakazo/core";
import { composeConfigArgv } from "@rakazo/core";
import type { AuthorityState } from "@rakazo/core/runtime-transition";
import {
  activationVerdict,
  authorityConfig,
  compatibleImage,
  imageFormat,
  probeArgs,
  runtimeImages,
} from "@rakazo/core/runtime-transition";
import type { UpdaterCommandRunner } from "./index.js";

/** Merged JSON and all command diagnostics are private to the guard. */
export async function resolveRuntimeAuthority(
  _envText: string,
  run: UpdaterCommandRunner,
  target: ComposeTarget,
  cwd: string,
  env?: Record<string, string>,
): Promise<AuthorityState> {
  const { args } = composeConfigArgv(target);
  const options = { cwd, timeoutMs: 30_000, env };
  let fallback: AuthorityState = "unknown";
  try {
    const config = await run("docker", args, options);
    if (!config.ok) return "unknown";
    const authority = authorityConfig(config.stdout);
    fallback = authority.state;
    if (authority.probe.length) {
      const result = await run(
        "docker",
        [...args.slice(0, -3), ...probeArgs(...authority.probe)],
        options,
      );
      if (result.ok) {
        const verdict = activationVerdict(result.stdout);
        if (verdict !== "unknown") return verdict;
      }
    }
  } catch {
    // Unavailable or malformed probe output is not a database verdict.
  }
  return fallback;
}

export async function composeSupportsRuntime(
  run: UpdaterCommandRunner,
  target: ComposeTarget,
  cwd: string,
  env?: Record<string, string>,
): Promise<boolean> {
  const options = { cwd, timeoutMs: 30_000, env };
  try {
    const config = await run("docker", composeConfigArgv(target).args, options);
    if (!config.ok) return false;
    const images = runtimeImages(config.stdout);
    if (!images.length) return false;
    for (const image of images) {
      const result = await run(
        "docker",
        ["image", "inspect", "--format", imageFormat, image],
        options,
      );
      if (!result.ok || !compatibleImage(result.stdout)) return false;
    }
    return true;
  } catch {
    return false;
  }
}
