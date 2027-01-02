import type {
  BotMemoryProvisioning,
  MemoryProviderDescriptor,
  RpcInput,
  RpcOutput,
} from "@rakazo/contracts";
import { errorCode } from "@rakazo/core";
import { useState } from "react";

type Config = RpcOutput<"memory/botProviderConfig">;
export type BotMemorySaveInput = RpcInput<"memory/saveBotProviderConfig">;
export type BotMemoryFormProps = {
  botId: string;
  config: Config;
  providers: MemoryProviderDescriptor[];
  pending: boolean;
  onSave: (input: BotMemorySaveInput) => void;
};

/** Older servers and sessions without access have no per-bot settings to display. */
export function botMemoryUnavailable(error: unknown) {
  const code = errorCode(error);
  return code === "NOT_FOUND" || code === "FORBIDDEN" || code === "UNAUTHORIZED";
}

/** What a bot's Engram setup row can do, or null when there is nothing to show. */
export function botMemorySetupAction(
  setup: BotMemoryProvisioning | undefined,
): "setup" | "retry" | "reconnect" | "none" | null {
  if (!setup || (!setup.available && setup.status === "none")) return null;
  if (!setup.available || setup.status === "pending") return "none";
  if (setup.status === "none") return "setup";
  // Engram can turn an identity off without telling this app, so a connected bot can renew it.
  return setup.status === "connected" || setup.reconnectChallenge ? "reconnect" : "retry";
}

export function botMemorySetupInput(
  botId: string,
  replaceExisting: boolean,
  setup: BotMemoryProvisioning | undefined,
): RpcInput<"memory/provisionBot"> {
  return {
    botId,
    replaceExisting,
    ...(setup?.reconnectChallenge && { reconnectChallenge: setup.reconnectChallenge }),
  };
}

/** Discard drafts on a bot/Space/session change, or on a newer server revision. */
export function botMemoryFormKey(queryKey: readonly unknown[], config: Config) {
  return JSON.stringify([queryKey, config.revision]);
}

export function useBotMemoryDraft({ botId, config, providers }: BotMemoryFormProps) {
  const [mode, setMode] = useState(config.mode);
  const [provider, setProvider] = useState(config.provider);
  const [scope, setScope] = useState(config.defaultMemoryScope);
  const [editing, setEditing] = useState(false);
  const selected = providers.find((entry) => entry.id === provider);
  const saved =
    config.configured && config.mode === "CUSTOM" && config.provider === selected?.id
      ? config.settings
      : undefined;

  function reset() {
    setMode(config.mode);
    setProvider(config.provider);
    setScope(config.defaultMemoryScope);
    setEditing(false);
  }
  function selectMode(next: string) {
    if (next !== "INHERIT" && next !== "CUSTOM" && next !== "DISABLED") return;
    reset();
    setMode(next);
    setEditing(next === "CUSTOM" && config.mode !== "CUSTOM");
  }
  const header = { botId, revision: config.revision };
  return {
    mode,
    selected,
    saved,
    scope,
    editing,
    selectMode,
    setProvider,
    reset,
    edit: () => setEditing(true),
    selectScope(next: string) {
      if (next === "isolated" || next === "shared") setScope(next);
    },
    modeChange: mode !== config.mode && mode !== "CUSTOM" ? { ...header, mode } : null,
    customInput(
      settings: Pick<Extract<BotMemorySaveInput, { mode: "CUSTOM" }>, "settings" | "credentials">,
    ): BotMemorySaveInput | null {
      if (mode !== "CUSTOM" || !selected) return null;
      return { ...header, mode, provider: selected.id, defaultMemoryScope: scope, ...settings };
    },
  };
}
