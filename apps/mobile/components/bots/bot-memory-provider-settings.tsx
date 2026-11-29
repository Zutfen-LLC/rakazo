import { useLingui } from "@lingui/react/macro";
import { errorCode } from "@rakazo/core";
import { useState } from "react";
import { Text } from "react-native";
import { errorText } from "../../lib/api/user-error";
import { useMobileTokens } from "../../lib/native/native";
import { rpcQuery, useSave } from "../../lib/query/query";
import { useScreenQuery } from "../../lib/query/screen-query";
import { SettingsGroup, SettingsInputRow, SettingsRow } from "../settings/settings-group";
import { MenuPicker } from "../ui/menu-picker";

/** Bot-specific memory routing. Credentials are write-only and never copied from a read. */
export function BotMemoryProviderSettings({ botId }: { botId: string }) {
  const { t } = useLingui();
  const tokens = useMobileTokens();
  const configQuery = useScreenQuery(rpcQuery("memory/botProviderConfig", { botId }), {
    onForeground: false,
  });
  const providersQuery = useScreenQuery(rpcQuery("memory/providers"), { onForeground: false });
  const config = configQuery.data;
  const providers = providersQuery.data ?? [];
  const [providerId, setProviderId] = useState("");
  const [settingsDraft, setSettings] = useState<Record<string, string>>({});
  const [credentials, setCredentials] = useState<Record<string, string>>({});
  const [scopeDraft, setScope] = useState<"isolated" | "shared" | null>(null);
  const scope = scopeDraft ?? config?.defaultMemoryScope ?? "isolated";
  type Mode = "INHERIT" | "DISABLED" | "CUSTOM";
  const [modeDraft, setMode] = useState<Mode | null>(null);
  const inherits = config !== undefined && (modeDraft ?? config.mode) === "INHERIT";
  const spaceQuery = useScreenQuery(rpcQuery("memory/providerConfig"), {
    enabled: inherits,
    onForeground: false,
  });
  const spaceProvider = spaceQuery.data?.provider;
  const inheritedProvider = spaceProvider
    ? (providers.find((item) => item.id === spaceProvider)?.displayName ?? spaceProvider)
    : null;
  const selected = providers.find((provider) => provider.id === (providerId || config?.provider));
  const settings = {
    ...Object.fromEntries(
      (selected?.fields ?? []).flatMap((field) =>
        field.kind !== "secret" && field.default !== undefined ? [[field.key, field.default]] : [],
      ),
    ),
    ...(selected?.id === config?.provider ? config?.settings : {}),
    ...settingsDraft,
  };
  const resetDraft = () => {
    setMode(null);
    setSettings({});
    setCredentials({});
    setScope(null);
    setProviderId("");
  };
  const save = useSave({
    save: async (mode: Mode, send) => {
      if (!config) throw new Error(t`Could not load memory settings`);
      if (mode === "CUSTOM") {
        if (!selected) throw new Error(t`Choose a memory provider`);
        return send("memory/saveBotProviderConfig", {
          botId,
          revision: config.revision,
          mode,
          provider: selected.id,
          settings,
          credentials,
          defaultMemoryScope: scope,
        });
      }
      return send("memory/saveBotProviderConfig", { botId, revision: config.revision, mode });
    },
    onSaved: () => {
      configQuery.refetch();
      resetDraft();
    },
  });
  const failure = configQuery.error ?? providersQuery.error ?? save.error;
  const unavailable = errorCode(configQuery.error) === "NOT_FOUND";
  if (unavailable) return null;
  if (!config) {
    if (failure)
      return (
        <Text accessibilityRole="alert" style={{ color: tokens.destructive, padding: 16 }}>
          {errorText(failure, t`Could not load memory settings`)}
        </Text>
      );
    return null;
  }
  const activeMode = modeDraft ?? config.mode;
  const dirty =
    activeMode !== config.mode ||
    providerId !== "" ||
    scopeDraft !== null ||
    Object.keys(settingsDraft).length > 0 ||
    Object.keys(credentials).length > 0;
  const cannotSave = !dirty || save.pending || (activeMode === "CUSTOM" && !selected);
  return (
    <SettingsGroup label={t`Memory provider`}>
      <MenuPicker
        label={t`Bot memory`}
        value={activeMode}
        choices={[
          { key: "INHERIT", label: t`Use Space settings` },
          { key: "CUSTOM", label: t`Use a separate provider` },
          { key: "DISABLED", label: t`Off` },
        ]}
        onChange={(value) => setMode(value as Mode)}
      />
      {inherits ? (
        <SettingsRow
          title={t`Space memory provider`}
          value={
            spaceQuery.isError
              ? t`Could not load Space memory settings`
              : spaceQuery.isPending
                ? t`Loading Space memory settings…`
                : (inheritedProvider ?? t`No provider configured`)
          }
        />
      ) : null}
      {activeMode === "CUSTOM" ? (
        <>
          <MenuPicker
            label={t`Provider`}
            value={providerId || config.provider || ""}
            choices={providers.map((item) => ({ key: item.id, label: item.displayName }))}
            onChange={(value) => {
              setProviderId(value);
              setSettings({});
              setCredentials({});
            }}
          />
          {selected?.fields.map((field) => {
            if (
              field.visibleWhen &&
              settings[field.visibleWhen.key] !== (field.visibleWhen.equals ?? "true")
            )
              return null;
            const value =
              field.kind === "secret"
                ? (credentials[field.key] ?? "")
                : (settings[field.key] ?? field.default ?? "");
            return field.kind === "select" || field.kind === "toggle" ? (
              <MenuPicker
                key={field.key}
                label={field.label}
                value={value}
                choices={(field.kind === "toggle"
                  ? [
                      { value: "true", label: t`On` },
                      { value: "false", label: t`Off` },
                    ]
                  : (field.options ?? [])
                ).map((option) => ({
                  key: option.value,
                  label: option.label,
                }))}
                onChange={(next) => setSettings((prior) => ({ ...prior, [field.key]: next }))}
              />
            ) : (
              <SettingsInputRow
                key={field.key}
                accessibilityLabel={field.label}
                placeholder={
                  field.placeholder ??
                  (field.kind === "secret" ? t`Leave blank to keep saved value` : undefined)
                }
                autoCapitalize="none"
                autoCorrect={false}
                secureTextEntry={field.kind === "secret"}
                keyboardType={field.kind === "url" ? "url" : "default"}
                value={value}
                onChangeText={(next) =>
                  field.kind === "secret"
                    ? setCredentials((prior) => ({ ...prior, [field.key]: next }))
                    : setSettings((prior) => ({ ...prior, [field.key]: next }))
                }
              />
            );
          })}
          <MenuPicker
            label={t`Default memory scope`}
            value={scope}
            choices={[
              { key: "isolated", label: t`Private to this bot` },
              { key: "shared", label: t`Shared with the Space` },
            ]}
            onChange={(next) => setScope(next as "isolated" | "shared")}
          />
        </>
      ) : null}
      {failure ? (
        <Text accessibilityRole="alert" style={{ color: tokens.destructive, padding: 12 }}>
          {errorText(failure, t`Could not save memory settings`)}
        </Text>
      ) : null}
      {dirty ? (
        <SettingsRow
          accessibilityRole="button"
          title={t`Cancel`}
          disabled={save.pending}
          onPress={resetDraft}
        />
      ) : null}
      <SettingsRow
        accessibilityRole="button"
        title={save.pending ? t`Saving…` : t`Save memory settings`}
        disabled={cannotSave}
        dimmed={cannotSave}
        onPress={() => save.run(activeMode)}
      />
    </SettingsGroup>
  );
}
