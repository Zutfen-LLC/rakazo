import { useLingui } from "@lingui/react/macro";
import type { BotMemoryFormProps, BotMemorySaveInput } from "@rakazo/chat-ui/bot-memory-settings";
import {
  botMemoryFormKey,
  botMemorySetupAction,
  botMemoryUnavailable,
  useBotMemoryDraft,
} from "@rakazo/chat-ui/bot-memory-settings";
import type { ProviderSettingsField } from "@rakazo/contracts";
import {
  initialSettingsValues,
  keepsSavedSecrets,
  settingsFieldProblem,
  settingsSubmission,
  visibleSettingsFields,
} from "@rakazo/core";
import { botMemorySetupMessage } from "@rakazo/i18n/bot-memory-setup";
import { useState } from "react";
import { Alert } from "react-native";
import { errorText } from "../../lib/api/user-error";
import { formRead, rpcQuery, useSave } from "../../lib/query/query";
import { useScreenQuery } from "../../lib/query/screen-query";
import {
  SettingsGroup,
  SettingsInputRow,
  SettingsRow,
  SettingsSwitch,
} from "../settings/settings-group";
import { ErrorText } from "../ui/error-text";
import { MenuPicker } from "../ui/menu-picker";

export function BotMemoryProviderSettings({ botId }: { botId: string }) {
  const { t } = useLingui();
  const read = formRead(rpcQuery("memory/botProviderConfig", { botId }));
  const config = useScreenQuery(read, { onForeground: false });
  const providers = useScreenQuery(rpcQuery("memory/providers", { scope: "bot" }), {
    enabled: config.isSuccess,
  });
  const save = useSave({
    sensitive: true,
    save: (input: BotMemorySaveInput, send) => send("memory/saveBotProviderConfig", input),
    stale: [read.queryKey],
  });
  if (botMemoryUnavailable(config.error)) return null;
  if (config.isError || providers.isError) {
    return (
      <SettingsGroup label={t`Bot memory provider`} footer={t`Could not load bot memory settings`}>
        <SettingsRow
          title={t`Retry`}
          onPress={() => void (config.isError ? config.refetch() : providers.refetch())}
        />
      </SettingsGroup>
    );
  }
  if (!config.data || !providers.data) return null;
  return (
    <BotMemoryForm
      key={botMemoryFormKey(read.queryKey, config.data)}
      botId={botId}
      config={config.data}
      providers={providers.data}
      pending={save.pending}
      failure={save.error}
      onSave={save.run}
    />
  );
}

function BotMemoryForm(props: BotMemoryFormProps & { failure: Error | null }) {
  const { config, providers, pending, failure, onSave } = props;
  const { t } = useLingui();
  const draft = useBotMemoryDraft(props);
  const { mode, scope, editing, selected, saved, modeChange } = draft;
  const [settingsDraft, setSettingsDraft] = useState<Record<string, string>>({});
  const [advanced, setAdvanced] = useState(false);
  const space = useScreenQuery(rpcQuery("memory/providerConfig"), { enabled: mode === "INHERIT" });
  const inherited = providers.find((entry) => entry.id === space.data?.provider);
  const fields = selected?.fields ?? [];
  const values = { ...initialSettingsValues(fields, saved), ...settingsDraft };
  const visible = visibleSettingsFields(fields, values);
  const keepsSecrets = keepsSavedSecrets(fields, values, saved);
  const ready = visible.every((field) => !settingsFieldProblem(field, values, keepsSecrets));
  const resetFields = () => {
    setSettingsDraft({});
    setAdvanced(false);
  };
  const advancedFields = visible.filter((field) => field.advanced);
  const renderField = (field: ProviderSettingsField) => {
    const value = values[field.key] ?? "";
    const change = (next: string) => setSettingsDraft((prior) => ({ ...prior, [field.key]: next }));
    if (field.kind === "toggle")
      return (
        <SettingsSwitch
          key={field.key}
          label={field.label}
          detail={field.description}
          value={value === "true"}
          disabled={pending}
          onChange={(next) => change(String(next))}
        />
      );
    if (field.kind === "select")
      return (
        <MenuPicker
          key={field.key}
          label={field.label}
          value={value}
          disabled={pending}
          choices={(field.options ?? []).map((option) => ({
            key: option.value,
            label: option.label,
          }))}
          onChange={change}
        />
      );
    const secret = field.kind === "secret";
    return (
      <SettingsInputRow
        key={field.key}
        accessibilityLabel={field.label}
        placeholder={
          secret && keepsSecrets && field.required ? t`Leave blank to keep saved key` : field.label
        }
        autoCapitalize="none"
        autoCorrect={false}
        autoComplete="off"
        textContentType="none"
        importantForAutofill="no"
        editable={!pending}
        secureTextEntry={secret}
        keyboardType={field.kind === "url" ? "url" : "default"}
        value={value}
        onChangeText={change}
      />
    );
  };

  return (
    <SettingsGroup label={t`Bot memory provider`} accessibilityLabel={t`Bot memory provider`}>
      <BotMemorySetupRow botId={props.botId} />
      <MenuPicker
        label={t`Memory mode`}
        value={mode}
        disabled={pending}
        choices={[
          { key: "INHERIT", label: t`Use Space settings` },
          { key: "CUSTOM", label: t`Use a separate provider` },
          { key: "DISABLED", label: t`Off` },
        ]}
        onChange={(next) => {
          draft.selectMode(next);
          resetFields();
        }}
      />
      {mode === "INHERIT" ? (
        <SettingsRow
          title={t`Inherited provider`}
          value={
            space.isError
              ? t`Could not load inherited memory settings`
              : space.isPending
                ? t`Loading…`
                : space.data
                  ? (inherited?.displayName ?? t`Provider unavailable`)
                  : t`No provider configured`
          }
          onPress={space.isError ? () => void space.refetch() : undefined}
        />
      ) : null}
      {mode === "CUSTOM" && !editing ? (
        <SettingsRow
          title={selected?.displayName ?? t`Provider unavailable`}
          value={selected ? (config.configured ? t`Configured` : t`Not configured`) : undefined}
          chevron="right"
          accessibilityRole="button"
          accessibilityLabel={t`Edit memory provider`}
          disabled={pending}
          onPress={draft.edit}
        />
      ) : null}
      {mode === "CUSTOM" && editing ? (
        <MenuPicker
          label={t`Provider`}
          value={selected?.id ?? ""}
          placeholder={t`Choose a memory provider`}
          disabled={pending}
          choices={providers.map((entry) => ({ key: entry.id, label: entry.displayName }))}
          onChange={(next) => {
            draft.setProvider(next);
            resetFields();
          }}
        />
      ) : null}
      {mode === "CUSTOM" && editing && selected ? (
        <MenuPicker
          label={t`Default memory scope`}
          value={scope}
          disabled={pending}
          choices={[
            { key: "isolated", label: t`Isolated` },
            { key: "shared", label: t`Shared` },
          ]}
          onChange={draft.selectScope}
        />
      ) : null}
      {mode === "CUSTOM" && editing
        ? visible.filter((field) => !field.advanced).map(renderField)
        : null}
      {mode === "CUSTOM" && editing && advancedFields.length > 0 ? (
        <SettingsRow
          title={t`Advanced provider settings`}
          chevron="down"
          accessibilityRole="button"
          accessibilityState={{ expanded: advanced }}
          disabled={pending}
          onPress={() => setAdvanced(!advanced)}
        />
      ) : null}
      {mode === "CUSTOM" && editing && advanced ? advancedFields.map(renderField) : null}
      {failure ? (
        <ErrorText style={{ padding: 12 }}>
          {errorText(failure, t`Could not save bot memory settings`)}
        </ErrorText>
      ) : null}
      {editing || modeChange ? (
        <SettingsRow
          title={t`Cancel`}
          disabled={pending}
          onPress={() => {
            draft.reset();
            resetFields();
          }}
        />
      ) : null}
      {editing || modeChange ? (
        <SettingsRow
          title={pending ? t`Saving…` : t`Save memory settings`}
          disabled={pending || (mode === "CUSTOM" && (!selected || !ready))}
          onPress={() => {
            const input =
              modeChange ?? (ready ? draft.customInput(settingsSubmission(fields, values)) : null);
            if (input) onSave(input);
          }}
        />
      ) : null}
    </SettingsGroup>
  );
}

/** Gives the bot its own Engram memory through the Space's connection, which is made on the web. */
function BotMemorySetupRow({ botId }: { botId: string }) {
  const { t, i18n } = useLingui();
  const read = rpcQuery("memory/botProvisioning", { botId });
  const query = useScreenQuery(read);
  const setup = query.data;
  const start = useSave({
    save: (replaceExisting: boolean, send) =>
      send("memory/provisionBot", {
        botId,
        replaceExisting,
        ...(setup?.reconnectChallenge && { reconnectChallenge: setup.reconnectChallenge }),
      }),
    stale: [read.queryKey, rpcQuery("memory/botProviderConfig", { botId }).queryKey],
  });
  const action = botMemorySetupAction(setup);
  if (!setup || !action) return null;
  const confirmReplace = () =>
    Alert.alert(
      t`Replace this bot's memory connection?`,
      t`The bot starts with an empty Engram memory. Memories in its current connection stay there and are not copied.`,
      [
        { text: t`Cancel`, style: "cancel" },
        { text: t`Replace`, style: "destructive", onPress: () => start.run(true) },
      ],
    );
  return (
    <>
      <SettingsRow title={t`Own Engram memory`} detail={i18n._(botMemorySetupMessage(setup))} />
      {action === "none" ? null : (
        <SettingsRow
          title={
            action === "setup"
              ? t`Set up Engram memory`
              : action === "retry"
                ? t`Retry Engram setup`
                : t`Reconnect Engram memory`
          }
          disabled={start.pending}
          onPress={() => (setup.replacesExisting ? confirmReplace() : start.run(false))}
        />
      )}
      {start.error ? (
        <ErrorText style={{ padding: 12 }}>
          {errorText(start.error, t`Could not set up Engram memory`)}
        </ErrorText>
      ) : null}
    </>
  );
}
