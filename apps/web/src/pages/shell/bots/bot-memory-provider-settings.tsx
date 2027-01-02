import { Trans, useLingui } from "@lingui/react/macro";
import type { BotMemoryFormProps, BotMemorySaveInput } from "@rakazo/chat-ui/bot-memory-settings";
import {
  botMemoryFormKey,
  botMemorySetupAction,
  botMemoryUnavailable,
  useBotMemoryDraft,
} from "@rakazo/chat-ui/bot-memory-settings";
import { botMemorySetupMessage } from "@rakazo/i18n/bot-memory-setup";
import { Button, Field, FieldLabel, FormActions, OptionSelect, toast } from "@rakazo/ui-web";
import { useQuery } from "@tanstack/react-query";
import { useId, useState } from "react";
import { ConfirmDialog } from "../../../components/ConfirmDialog";
import type { ProviderSettingsDraft } from "../../../components/models/ProviderSettingsForm";
import { ProviderSettingsForm } from "../../../components/models/ProviderSettingsForm";
import { Notice } from "../../../components/Notice";
import { SettingsGroup, SettingsRow } from "../../../components/settings/SettingsRows";
import { useSave, useSpaceQueries } from "../../../lib/query/query";

export function BotMemoryProviderSettings({ botId }: { botId: string }) {
  const { t } = useLingui();
  const queries = useSpaceQueries();
  const read = queries.memory.botProviderConfig.queryOptions({ input: { botId } });
  const config = useQuery({ ...read, gcTime: 0 });
  const providers = useQuery({
    ...queries.memory.providers.queryOptions({ input: { scope: "bot" } }),
    enabled: config.isSuccess,
  });
  const save = useSave({
    sensitive: true,
    save: (input: BotMemorySaveInput, rpc) => rpc.memory.saveBotProviderConfig(input),
    stale: [read.queryKey],
    onSaved: () => toast.success(t`Saved`),
    failed: t`Could not save bot memory settings`,
  });
  if (botMemoryUnavailable(config.error)) return null;
  if (config.isError || providers.isError) {
    return (
      <Notice tone="error">
        <Trans>Could not load bot memory settings</Trans>{" "}
        <Button
          variant="ghost"
          size="sm"
          onClick={() => void (config.isError ? config.refetch() : providers.refetch())}
        >
          <Trans>Retry</Trans>
        </Button>
      </Notice>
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
      onSave={save.run}
    />
  );
}

function BotMemoryForm(props: BotMemoryFormProps) {
  const { config, providers, pending, onSave } = props;
  const { t } = useLingui();
  const queries = useSpaceQueries();
  const id = useId();
  const draft = useBotMemoryDraft(props);
  const { mode, scope, selected, editing, modeChange, reset } = draft;
  const space = useQuery({
    ...queries.memory.providerConfig.queryOptions(),
    enabled: mode === "INHERIT",
  });

  const inherited = providers.find((entry) => entry.id === space.data?.provider);
  const submit = (settings: ProviderSettingsDraft) => {
    const input = draft.customInput(settings);
    if (input) onSave(input);
  };

  return (
    <SettingsGroup
      title={<Trans>Bot memory provider</Trans>}
      data-testid="bot-memory-provider-settings"
    >
      <BotMemorySetupRow botId={props.botId} />
      <SettingsRow
        label={<Trans>Memory mode</Trans>}
        labelFor={`${id}-mode`}
        control={
          <OptionSelect
            id={`${id}-mode`}
            aria-labelledby={`${id}-mode-label`}
            className="w-56"
            value={mode}
            disabled={pending}
            options={[
              { value: "INHERIT", label: t`Use Space settings` },
              { value: "CUSTOM", label: t`Use a separate provider` },
              { value: "DISABLED", label: t`Off` },
            ]}
            onValueChange={draft.selectMode}
          />
        }
      />
      {mode === "INHERIT" ? (
        <SettingsRow
          label={<Trans>Inherited provider</Trans>}
          description={
            space.isError ? (
              <Trans>Could not load inherited memory settings</Trans>
            ) : space.isPending ? (
              <Trans>Loading…</Trans>
            ) : space.data ? (
              (inherited?.displayName ?? t`Provider unavailable`)
            ) : (
              <Trans>No provider configured</Trans>
            )
          }
          control={
            space.isError ? (
              <Button variant="secondary" onClick={() => void space.refetch()}>
                <Trans>Retry</Trans>
              </Button>
            ) : undefined
          }
        />
      ) : null}
      {mode === "CUSTOM" && !editing ? (
        <SettingsRow
          label={selected?.displayName ?? t`Provider unavailable`}
          description={
            selected ? (config.configured ? t`Configured` : t`Not configured`) : undefined
          }
          control={
            <Button variant="secondary" disabled={pending} onClick={draft.edit}>
              <Trans>Edit</Trans>
            </Button>
          }
        />
      ) : null}
      {mode === "CUSTOM" && editing ? (
        <SettingsRow
          label={<Trans>Provider</Trans>}
          labelFor={`${id}-provider`}
          control={
            <OptionSelect
              id={`${id}-provider`}
              aria-labelledby={`${id}-provider-label`}
              className="w-56"
              value={selected?.id ?? null}
              placeholder={t`Choose a memory provider`}
              disabled={pending}
              options={providers.map((entry) => ({ value: entry.id, label: entry.displayName }))}
              onValueChange={draft.setProvider}
            />
          }
        >
          {selected ? (
            <>
              <Field className="mt-4">
                <FieldLabel htmlFor={`${id}-scope`}>
                  <Trans>Default memory scope</Trans>
                </FieldLabel>
                <OptionSelect
                  id={`${id}-scope`}
                  value={scope}
                  className="w-56"
                  disabled={pending}
                  options={[
                    { value: "isolated", label: t`Isolated` },
                    { value: "shared", label: t`Shared` },
                  ]}
                  onValueChange={draft.selectScope}
                />
              </Field>
              <ProviderSettingsForm
                key={selected.id}
                fields={selected.fields}
                saved={draft.saved}
                busy={pending}
                advancedSettings={null}
                onCancel={reset}
                onSubmit={submit}
              />
            </>
          ) : (
            <FormActions>
              <Button variant="ghost" onClick={reset}>
                <Trans>Cancel</Trans>
              </Button>
            </FormActions>
          )}
        </SettingsRow>
      ) : null}
      {modeChange ? (
        <div className="px-4 py-3">
          <FormActions>
            <Button disabled={pending} variant="ghost" onClick={reset}>
              <Trans>Cancel</Trans>
            </Button>
            <Button disabled={pending} variant="secondary" onClick={() => onSave(modeChange)}>
              <Trans>Save memory settings</Trans>
            </Button>
          </FormActions>
        </div>
      ) : null}
    </SettingsGroup>
  );
}

/** Gives the bot its own Engram memory through the Space's connection. */
function BotMemorySetupRow({ botId }: { botId: string }) {
  const { t, i18n } = useLingui();
  const queries = useSpaceQueries();
  const [confirming, setConfirming] = useState(false);
  const read = queries.memory.botProvisioning.queryOptions({ input: { botId } });
  const setup = useQuery(read).data;
  const start = useSave({
    save: (replaceExisting: boolean, rpc) =>
      rpc.memory.provisionBot({
        botId,
        replaceExisting,
        ...(setup?.reconnectChallenge && { reconnectChallenge: setup.reconnectChallenge }),
      }),
    stale: [
      read.queryKey,
      queries.memory.botProviderConfig.queryOptions({ input: { botId } }).queryKey,
    ],
    onSaved: () => setConfirming(false),
    failed: t`Could not set up Engram memory`,
  });
  const action = botMemorySetupAction(setup);
  if (!setup || !action) return null;
  return (
    <>
      <SettingsRow
        label={<Trans>Own Engram memory</Trans>}
        description={i18n._(botMemorySetupMessage(setup))}
        control={
          action === "none" ? undefined : (
            <Button
              variant="secondary"
              disabled={start.pending}
              onClick={() => (setup.replacesExisting ? setConfirming(true) : start.run(false))}
            >
              {action === "setup" ? (
                <Trans>Set up</Trans>
              ) : action === "retry" ? (
                <Trans>Retry</Trans>
              ) : (
                <Trans>Reconnect</Trans>
              )}
            </Button>
          )
        }
      />
      {confirming ? (
        <ConfirmDialog
          title={t`Replace this bot's memory connection?`}
          description={t`The bot starts with an empty Engram memory. Memories in its current connection stay there and are not copied.`}
          confirmLabel={t`Replace`}
          busy={start.pending}
          onCancel={() => setConfirming(false)}
          onConfirm={() => start.run(true)}
        />
      ) : null}
    </>
  );
}
