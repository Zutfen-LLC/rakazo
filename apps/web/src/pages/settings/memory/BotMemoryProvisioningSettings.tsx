import { Trans, useLingui } from "@lingui/react/macro";
import type { RpcInput } from "@rakazo/contracts";
import { Button, Field, FieldLabel, FormActions, Input } from "@rakazo/ui-web";
import { useQuery } from "@tanstack/react-query";
import { useEffect, useId, useState } from "react";
import { ConfirmDialog } from "../../../components/ConfirmDialog";
import { useOwnSpaces } from "../../../components/integrations/space-availability";
import { Notice } from "../../../components/Notice";
import {
  SettingsGroup,
  SettingsRow,
  SettingsSwitchRow,
} from "../../../components/settings/SettingsRows";
import { useSave, useSpaceQueries } from "../../../lib/query/query";
import { SpaceRpcProvider } from "../../../lib/query/space-rpc";
import { errorText } from "../../../lib/query/user-error";

/** Each Space's Engram connection, which gives its bots separate memories. Owners only. */
export function BotMemoryProvisioningSettings({
  onBusyChange,
}: {
  onBusyChange?: (busy: boolean) => void;
}) {
  const spaces = useOwnSpaces();
  return spaces.map((space) => (
    <SpaceRpcProvider key={space.id} spaceId={space.id}>
      <SpaceProvisioning
        spaceName={spaces.length > 1 ? space.name : null}
        onBusyChange={onBusyChange}
      />
    </SpaceRpcProvider>
  ));
}

function SpaceProvisioning({
  spaceName,
  onBusyChange,
}: {
  spaceName: string | null;
  onBusyChange?: (busy: boolean) => void;
}) {
  const { t } = useLingui();
  const queries = useSpaceQueries();
  const read = queries.memory.provisioning.queryOptions();
  const connection = useQuery(read).data;
  const [connecting, setConnecting] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const stale = [read.queryKey, queries.memory.botProvisioning.key()];
  const connect = useSave({
    sensitive: true,
    save: (input: RpcInput<"memory/connectProvisioning">, rpc) =>
      rpc.memory.connectProvisioning(input),
    stale,
    onSaved: () => setConnecting(false),
  });
  const update = useSave({
    save: (autoProvision: boolean, rpc) => rpc.memory.updateProvisioning({ autoProvision }),
    stale,
    failed: t`Could not save`,
  });
  const disconnect = useSave({
    save: (_: undefined, rpc) => rpc.memory.disconnectProvisioning(),
    stale,
    onSaved: () => setConfirming(false),
    failed: t`Could not disconnect Engram`,
  });
  const busy = connect.pending || update.pending || disconnect.pending;
  useEffect(() => {
    onBusyChange?.(busy);
    return () => onBusyChange?.(false);
  }, [busy, onBusyChange]);

  // Members, and deployments without bot connections, have nothing to set up here.
  if (connection === undefined) return null;
  return (
    <SettingsGroup
      title={
        spaceName ? <Trans>Engram for bots in {spaceName}</Trans> : <Trans>Engram for bots</Trans>
      }
      data-testid="bot-memory-provisioning"
    >
      {connecting ? (
        <ConnectForm
          portalOrigin={connection?.portalOrigin ?? ""}
          autoProvision={connection?.autoProvision ?? true}
          busy={busy}
          error={connect.error ? errorText(connect.error, t`Could not connect Engram`) : null}
          onCancel={() => {
            setConnecting(false);
            connect.reset();
          }}
          onConnect={connect.run}
        />
      ) : (
        <SettingsRow
          label={
            connection ? connection.portalOrigin : <Trans>A separate memory for each bot</Trans>
          }
          control={
            <>
              {connection ? (
                <Button variant="ghost" disabled={busy} onClick={() => setConfirming(true)}>
                  <Trans>Disconnect</Trans>
                </Button>
              ) : null}
              <Button variant="secondary" disabled={busy} onClick={() => setConnecting(true)}>
                {connection ? <Trans>Replace token</Trans> : <Trans>Connect</Trans>}
              </Button>
            </>
          }
        />
      )}
      {connection && !connecting ? (
        <SettingsSwitchRow
          label={<Trans>Set up new bots automatically</Trans>}
          checked={connection.autoProvision}
          disabled={busy}
          onCheckedChange={update.run}
        />
      ) : null}
      {confirming ? (
        <ConfirmDialog
          title={t`Disconnect Engram from this Space?`}
          description={t`Bots that are already set up keep their memory. New bots cannot be set up.`}
          confirmLabel={t`Disconnect`}
          busy={disconnect.pending}
          onCancel={() => setConfirming(false)}
          onConfirm={() => disconnect.run(undefined)}
        />
      ) : null}
    </SettingsGroup>
  );
}

function ConnectForm({
  portalOrigin,
  autoProvision,
  busy,
  error,
  onCancel,
  onConnect,
}: {
  portalOrigin: string;
  autoProvision: boolean;
  busy: boolean;
  error: string | null;
  onCancel: () => void;
  onConnect: (input: RpcInput<"memory/connectProvisioning">) => void;
}) {
  const id = useId();
  const [address, setAddress] = useState(portalOrigin);
  const [token, setToken] = useState("");
  const ready = Boolean(address.trim() && token.trim());
  return (
    <form
      className="space-y-4 p-4"
      onSubmit={(event) => {
        event.preventDefault();
        if (ready && !busy) onConnect({ portalOrigin: address, token, autoProvision });
      }}
    >
      {error ? <Notice tone="error">{error}</Notice> : null}
      <Field>
        <FieldLabel htmlFor={`${id}-address`}>
          <Trans>Engram address</Trans>
        </FieldLabel>
        <Input
          id={`${id}-address`}
          type="url"
          placeholder="https://"
          value={address}
          disabled={busy}
          onChange={(event) => setAddress(event.target.value)}
        />
      </Field>
      <Field>
        <FieldLabel htmlFor={`${id}-token`}>
          <Trans>Connection token</Trans>
        </FieldLabel>
        <Input
          id={`${id}-token`}
          type="password"
          autoComplete="off"
          value={token}
          disabled={busy}
          onChange={(event) => setToken(event.target.value)}
        />
      </Field>
      <FormActions>
        <Button type="button" variant="ghost" disabled={busy} onClick={onCancel}>
          <Trans>Cancel</Trans>
        </Button>
        <Button type="submit" variant="secondary" disabled={busy || !ready}>
          <Trans>Connect</Trans>
        </Button>
      </FormActions>
    </form>
  );
}
