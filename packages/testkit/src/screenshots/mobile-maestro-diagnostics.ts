import { readdir, readFile, stat } from "node:fs/promises";
import path from "node:path";

const unavailable = "Maestro failed command: unavailable\n";
const commandKinds = [
  ["assertConditionCommand", "assertion"],
  ["assertCommand", "assertion"],
  ["assertScreenshotCommand", "screenshot assertion"],
  ["tapOnElement", "tap element"],
  ["scrollUntilVisible", "scroll until visible"],
  ["launchAppCommand", "launch app"],
  ["openLinkCommand", "open link"],
  ["inputTextCommand", "input text"],
  ["runScriptCommand", "run script"],
  ["evalScriptCommand", "evaluate script"],
] as const;

type DebugCommand = {
  command?: Record<string, unknown>;
  metadata?: { status?: unknown; sequenceNumber?: unknown };
};

// The pinned Maestro CLI writes unordered entries; parent runFlow/retry steps may also fail.
// Emit one leaf sequence and a constant command category, never arguments or error text.
export function summarizeMaestroFailure(value: unknown): string {
  if (!Array.isArray(value)) return unavailable;
  let first: { sequence: number; kind: string } | undefined;
  for (const entry of value as (DebugCommand | null)[]) {
    const sequence = entry?.metadata?.sequenceNumber;
    const command = entry?.command;
    if (
      entry?.metadata?.status !== "FAILED" ||
      typeof sequence !== "number" ||
      !Number.isInteger(sequence) ||
      sequence < 0 ||
      sequence > 10_000 ||
      !command ||
      command.runFlowCommand ||
      command.retryCommand ||
      command.repeatCommand
    )
      continue;
    if (!first || sequence < first.sequence) {
      first = {
        sequence,
        kind: commandKinds.find(([key]) => Object.hasOwn(command, key))?.[1] ?? "other",
      };
    }
  }
  return first
    ? `Maestro failed command: ${first.kind} (sequence ${first.sequence})\n`
    : unavailable;
}

export async function maestroFailureReceipt(debugDir: string): Promise<string> {
  try {
    const files = (await readdir(debugDir, { withFileTypes: true })).filter(
      (file) => file.isFile() && /^commands-\(.+\)\.json$/.test(file.name),
    );
    const file = files[0];
    if (files.length !== 1 || !file) return unavailable;
    const source = path.join(debugDir, file.name);
    if ((await stat(source)).size > 16 * 1024 * 1024) return unavailable;
    return summarizeMaestroFailure(JSON.parse(await readFile(source, "utf8")));
  } catch {
    return unavailable;
  }
}
