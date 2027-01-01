import { settingsFieldProblem, visibleSettingsFields } from "@rakazo/core";
import { parseServiceBaseUrl } from "../network/local-service-endpoint.js";
import type { MemoryProviderConnectionInput } from "./memory-provider-factory.js";
import { knownBotOnlyMemoryProvider, knownMemoryProvider } from "./memory-providers.js";

function botMemoryConnectionAdapter(provider: string) {
  return knownBotOnlyMemoryProvider(provider) ?? knownMemoryProvider(provider);
}

export function botMemoryPublicSettings(provider: string, settings: Record<string, string>) {
  const fields = botMemoryConnectionAdapter(provider)?.settings.fields ?? [];
  return Object.fromEntries(
    fields.flatMap(({ key, kind }) => {
      if (kind === "secret" || !Object.hasOwn(settings, key)) return [];
      const value = settings[key]!;
      if (kind === "url" && value) {
        try {
          parseServiceBaseUrl(value);
        } catch {
          return [];
        }
      }
      return [[key, value]];
    }),
  );
}

export function botMemoryConnectionInput(input: MemoryProviderConnectionInput) {
  const adapter = botMemoryConnectionAdapter(input.provider);
  if (!adapter) throw new Error("Unknown memory provider");
  const settings = botMemoryPublicSettings(input.provider, input.settings);
  if (
    visibleSettingsFields(adapter.settings.fields, settings).some(
      (field) => field.kind !== "secret" && settingsFieldProblem(field, settings),
    )
  )
    throw new Error("Invalid memory provider settings");
  const credentials = Object.fromEntries(
    adapter.settings.fields.flatMap(({ key, kind }) =>
      kind === "secret" && Object.hasOwn(input.credentials, key) && input.credentials[key]
        ? [[key, input.credentials[key]!]]
        : [],
    ),
  );
  return { adapter, settings, credentials };
}
