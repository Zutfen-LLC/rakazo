import { isAbsolute } from "node:path";
import { pathToFileURL } from "node:url";
import type { PrismaClient } from "@rakazo/db";
import type { ExternalExecutionTarget } from "./runtime.js";

/** An operator-owned composition module, with credentials and host enforcement kept out of model input. */
export async function loadExternalExecutionTargets(
  prisma: PrismaClient,
  source: NodeJS.ProcessEnv = process.env,
): Promise<readonly ExternalExecutionTarget[]> {
  const modulePath = source.EXTERNAL_EXECUTION_TARGETS_MODULE?.trim();
  if (!modulePath) return [];
  if (!isAbsolute(modulePath)) throw new Error("External target module requires an absolute path");
  const configured = (await import(pathToFileURL(modulePath).href)) as {
    createTargets?: (input: {
      prisma: PrismaClient;
    }) => Promise<readonly ExternalExecutionTarget[]>;
  };
  if (typeof configured.createTargets !== "function")
    throw new Error("External target module must export createTargets");
  const targets = await configured.createTargets({ prisma });
  if (
    !Array.isArray(targets) ||
    targets.some(
      (target) =>
        !target ||
        !/^[a-z0-9][a-z0-9.-]{0,63}$/.test(target.id) ||
        typeof target.executor?.prepare !== "function" ||
        typeof target.executor.submit !== "function" ||
        typeof target.executor.inspect !== "function" ||
        typeof target.executor.stop !== "function",
    ) ||
    new Set(targets.map((target) => target.id)).size !== targets.length
  )
    throw new Error("External target module returned invalid targets");
  return targets;
}
