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

const assertionLabels = new Map<string, string>([
  ["Main model", "main-model"],
  ["Approval model", "approval-model"],
  ["Provider", "voice-provider-picker"],
  ["Scripted", "scripted-voice-option"],
  ["Search apps", "integration-search-field"],
  ["Open image .*", "sent-image-preview"],
  ["More", "artifact-more-action"],
  ["Share", "artifact-share-action"],
  ["Could not open this PDF.", "pdf-render-failure"],
  ["Could not load this artifact.", "artifact-load-failure"],
  ["New item", "vault-new-item"],
  ["API key", "vault-api-key-action"],
  ["Restore", "archived-bot-restore-action"],
  ["Answer", "incoming-call-answer"],
  ["Hang up", "call-hang-up"],
  ["Microphone is active", "microphone-service-notification"],
]);

const keyboardAssertionLabels = new Set([
  "custom-server-ready",
  "keyboard-cold-launch",
  "keyboard-sign-up",
  "keyboard-initial-inbox",
  "keyboard-initial-composer",
  "keyboard-restarted-inbox",
  "keyboard-restarted-composer",
  "keyboard-account-open",
  "keyboard-sign-out-button-visible",
  "keyboard-unsent-confirmation",
  "keyboard-sign-out-confirmation-visible",
  "keyboard-sign-out-completed",
  "keyboard-signed-in-again-inbox",
  "keyboard-signed-in-again-composer",
  "keyboard-custom-server-sign-in",
  "keyboard-custom-server",
  "keyboard-initial-draft",
  "keyboard-initial-send",
  "keyboard-resumed-draft",
  "keyboard-resumed-send",
  "keyboard-restarted-draft",
  "keyboard-restarted-send",
  "keyboard-signed-in-again-draft",
  "keyboard-signed-in-again-send",
]);

const signOutStageLabels = [
  "Account screen",
  "Sign-out button",
  "Sign-out tap",
  "Confirmation dialog",
  "Sign-out POST",
  "Sign-out response",
  "Sign-in screen",
] as const;
type SignOutStage = (typeof signOutStageLabels)[number];
export type SignOutTrace = Partial<Record<SignOutStage, string>>;

/** Format only fixed stage names and bounded HTTP status values for artifact upload. */
export function signOutTraceReceipt(trace: SignOutTrace = {}): string {
  return signOutStageLabels
    .map((label) => {
      const value = trace[label];
      if (label === "Sign-out response" && value && /^http-[1-5][0-9]{2}$/.test(value))
        return `${label}: ${value}`;
      if (["observed", "dispatched", "not-observed", "unavailable"].includes(value ?? ""))
        return `${label}: ${value}`;
      return `${label}: not-observed`;
    })
    .join("\n")
    .concat("\n");
}

export function markSignOutStage(trace: SignOutTrace, stage: SignOutStage, value = "observed") {
  return { ...trace, [stage]: value };
}

function assertionLabel(command: Record<string, unknown>): string | undefined {
  const assertion = command.assertConditionCommand as
    | {
        label?: unknown;
        condition?: { visible?: { textRegex?: unknown }; notVisible?: { textRegex?: unknown } };
      }
    | undefined;
  const label = assertion?.label;
  if (typeof label === "string" && keyboardAssertionLabels.has(label)) return label;
  const text =
    assertion?.condition?.visible?.textRegex ?? assertion?.condition?.notVisible?.textRegex;
  return typeof text === "string" ? assertionLabels.get(text) : undefined;
}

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
      const kind = commandKinds.find(([key]) => Object.hasOwn(command, key))?.[1] ?? "other";
      const label = assertionLabel(command);
      first = { sequence, kind: label ? `${kind}: ${label}` : kind };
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
