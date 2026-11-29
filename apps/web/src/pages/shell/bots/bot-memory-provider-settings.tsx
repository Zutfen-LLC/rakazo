import { Trans, useLingui } from "@lingui/react/macro";
import { Button, Field, FieldLabel, OptionSelect, SectionHeading, Toggle } from "@rakazo/ui-web";
import { useQuery } from "@tanstack/react-query";
import { useId, useState } from "react";
import type { ProviderSettingsDraft } from "../../../components/models/ProviderSettingsForm";
import { ProviderSettingsForm } from "../../../components/models/ProviderSettingsForm";
import { Notice } from "../../../components/Notice";
import { useSave, useSpaceQueries } from "../../../lib/query/query";
import { errorCode, errorText } from "../../../lib/query/user-error";

type Scope = "isolated" | "shared";
type SaveInput =
  | { botId: string; revision: string | null; mode: "INHERIT" | "DISABLED" }
  | {
      botId: string;
      revision: string | null;
      mode: "CUSTOM";
      provider: string;
      settings: Record<string, string>;
      credentials: Record<string, string>;
      defaultMemoryScope: Scope;
    };
type Config = {
  mode: "INHERIT" | "CUSTOM" | "DISABLED";
  revision: string | null;
  provider: string | null;
  settings: Record<string, string>;
  defaultMemoryScope: Scope;
  configured: boolean;
};

export function BotMemoryProviderSettings({ botId }: { botId: string }) {
  const { t } = useLingui();
  const queries = useSpaceQueries();
  const configQuery = useQuery(queries.memory.botProviderConfig.queryOptions({ input: { botId } }));
  const providersQuery = useQuery(queries.memory.providers.queryOptions());
  const unavailable = errorCode(configQuery.error) === "NOT_FOUND";
  const config = configQuery.data as Config | undefined;
  const providers = providersQuery.data;
  const spaceQuery = useQuery({
    ...queries.memory.providerConfig.queryOptions(),
    enabled: config?.mode === "INHERIT",
  });
  const spaceProvider = spaceQuery.data?.provider;
  const inheritedProvider = spaceProvider
    ? (providers?.find((item) => item.id === spaceProvider)?.displayName ?? spaceProvider)
    : null;
  const [provider, setProvider] = useState("");
  const [scopeDraft, setScope] = useState<Scope | null>(null);
  const scope = scopeDraft ?? config?.defaultMemoryScope ?? "isolated";
  const [editing, setEditing] = useState(false);
  const resetDraft = () => {
    setProvider("");
    setScope(null);
    setEditing(false);
  };
  const save = useSave<SaveInput, Config>({
    save: (input, rpc) => rpc.memory.saveBotProviderConfig(input) as Promise<Config>,
    stale: [queries.memory.botProviderConfig.queryKey({ input: { botId } })],
    onSaved: resetDraft,
  });
  const id = useId();
  if (unavailable) return null;
  const descriptor = providers?.find((entry) => entry.id === (provider || config?.provider));
  const failed = save.error ? errorText(save.error, t`Could not save bot memory settings`) : null;
  const submit = (settings: ProviderSettingsDraft) => {
    if (!config || !descriptor) return;
    save.run({
      botId,
      revision: config.revision,
      mode: "CUSTOM",
      provider: descriptor!.id,
      settings: settings.settings,
      credentials: settings.credentials,
      defaultMemoryScope: scope,
    });
  };
  return (
    <section className="space-y-3" data-testid="bot-memory-provider-settings">
      <SectionHeading variant="heading">
        <Trans>Bot memory provider</Trans>
      </SectionHeading>
      {configQuery.isLoading || providersQuery.isLoading ? (
        <p>
          <Trans>Loading memory settings…</Trans>
        </p>
      ) : configQuery.isError || providersQuery.isError ? (
        <Notice tone="error">
          {errorText(configQuery.error ?? providersQuery.error)}{" "}
          <Button
            variant="ghost"
            size="sm"
            onClick={() => {
              void configQuery.refetch();
              void providersQuery.refetch();
            }}
          >
            <Trans>Retry</Trans>
          </Button>
        </Notice>
      ) : null}
      {failed ? <Notice tone="error">{failed}</Notice> : null}
      {config?.mode === "INHERIT" && (
        <p
          className="text-body-sm text-muted-foreground"
          data-testid="bot-memory-inherited-provider"
        >
          <Trans>Space memory provider</Trans>:{" "}
          {spaceQuery.isError ? (
            <Trans>Could not load Space memory settings</Trans>
          ) : spaceQuery.isPending ? (
            <Trans>Loading Space memory settings…</Trans>
          ) : (
            (inheritedProvider ?? <Trans>No provider configured</Trans>)
          )}
        </p>
      )}
      {config && providers && (
        <div className="space-y-3 rounded-xl bg-muted/50 p-4">
          <Field>
            <FieldLabel htmlFor={`${id}-provider`}>
              <Trans>Memory provider</Trans>
            </FieldLabel>
            <OptionSelect
              id={`${id}-provider`}
              value={provider || config.provider || ""}
              onValueChange={(next) => {
                setProvider(next);
                setEditing(true);
              }}
              options={providers.map((item) => ({ value: item.id, label: item.displayName }))}
            />
          </Field>
          <div className="flex gap-2">
            <Toggle
              variant="segmented"
              pressed={scope === "isolated"}
              onPressedChange={() => setScope("isolated")}
            >
              <Trans>Isolated</Trans>
            </Toggle>
            <Toggle
              variant="segmented"
              pressed={scope === "shared"}
              onPressedChange={() => setScope("shared")}
            >
              <Trans>Shared</Trans>
            </Toggle>
          </div>
          {descriptor && (editing || config.mode !== "CUSTOM") && (
            <ProviderSettingsForm
              key={descriptor.id}
              fields={descriptor.fields}
              saved={
                config.mode === "CUSTOM" && config.provider === descriptor.id
                  ? config.settings
                  : undefined
              }
              busy={save.pending}
              advancedSettings={null}
              onSubmit={(value) => submit(value)}
            />
          )}
          <div className="flex flex-wrap gap-2">
            {editing ? (
              <Button variant="ghost" disabled={save.pending} onClick={resetDraft}>
                <Trans>Cancel</Trans>
              </Button>
            ) : null}
            {config.mode === "CUSTOM" && !editing ? (
              <Button variant="secondary" onClick={() => setEditing(true)}>
                <Trans>Edit</Trans>
              </Button>
            ) : null}
            {config.mode !== "DISABLED" && (
              <Button
                variant="outline"
                disabled={save.pending}
                onClick={() => save.run({ botId, revision: config.revision, mode: "DISABLED" })}
              >
                <Trans>Disable</Trans>
              </Button>
            )}
            {config.mode !== "INHERIT" && (
              <Button
                variant="ghost"
                disabled={save.pending}
                onClick={() => save.run({ botId, revision: config.revision, mode: "INHERIT" })}
              >
                <Trans>Use Space settings</Trans>
              </Button>
            )}
          </div>
        </div>
      )}
    </section>
  );
}
