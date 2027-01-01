import { ClientError } from "@rakazo/core";
import { z } from "zod";
import type { MemoryProviderDefinition } from "../../../memory/memory-provider-descriptor.js";
import { MEMORY_SECRET_MIN_LENGTH } from "../../../memory/memory-provider-descriptor.js";
import {
  localServiceRequiresPrivateEndpoint,
  localServiceTrust,
  mcpPrivateEndpointAllowed,
} from "../../../network/local-service-endpoint.js";
import {
  EngramFailure,
  engramSession,
  normalizeOrigin,
  pinEngramOrigin,
  validateEngramKey,
} from "./engram-client.js";
import { EngramMemoryProvider } from "./engram-memory-provider.js";

function collaboration(settings: Record<string, string>) {
  const workspace = settings.workspace?.trim();
  const teamId = settings.teamId?.trim().toLowerCase();
  if (
    (workspace && !/^[a-z0-9][a-z0-9_-]{0,126}$/i.test(workspace)) ||
    (teamId && !z.uuid().safeParse(teamId).success)
  ) {
    throw new EngramFailure("invalid");
  }
  return { ...(workspace ? { workspace } : {}), ...(teamId ? { teamId } : {}) };
}
function binding(settings: Record<string, string>) {
  const tenant = z.uuid().parse(settings.bindingTenant).toLowerCase();
  const principal = z.uuid().parse(settings.bindingPrincipal).toLowerCase();
  return { bindingTenant: tenant, bindingPrincipal: principal };
}
function explicitSetupFailure(error: unknown): never {
  if (error instanceof EngramFailure) {
    throw new ClientError(error.kind === "denied" ? "FORBIDDEN" : "BAD_REQUEST", error.message);
  }
  throw error;
}

export const engramMemory = {
  botOnly: true,
  nonRetainingQueries: true,
  settings: {
    displayName: "Engram",
    fields: [
      {
        key: "baseUrl",
        label: "Service origin",
        kind: "url",
        required: true,
        scopesSecrets: true,
        placeholder: "https://memory.example.test",
      },
      {
        key: "apiKey",
        label: "Bot API key",
        kind: "secret",
        required: true,
        minLength: MEMORY_SECRET_MIN_LENGTH,
      },
      {
        key: "workspace",
        label: "Shared workspace slug",
        kind: "text",
        required: false,
        advanced: true,
      },
      { key: "teamId", label: "Shared team ID", kind: "text", required: false, advanced: true },
    ],
    connectionLabel: () => "Engram",
  },
  requiresPrivateEndpoint: (settings) =>
    localServiceRequiresPrivateEndpoint({ ...settings, mode: "local" }),
  classifySettings: async (settings) => {
    try {
      const baseUrl = normalizeOrigin(settings.baseUrl ?? "");
      const pin = await pinEngramOrigin(baseUrl, { allowPrivateEndpoint: true });
      return { baseUrl, ...collaboration(settings), endpointTrust: pin.trust };
    } catch (error) {
      explicitSetupFailure(error);
    }
  },
  revalidate: async (settings) => {
    await pinEngramOrigin(normalizeOrigin(settings.baseUrl ?? ""), {
      allowPrivateEndpoint: mcpPrivateEndpointAllowed(process.env),
      trust: localServiceTrust(settings),
    });
  },
  prepare: async (settings, credentials, options) => {
    try {
      const baseUrl = normalizeOrigin(settings.baseUrl ?? "");
      const apiKey = validateEngramKey(credentials.apiKey);
      const collaborationSettings = collaboration(settings);
      const pin = await pinEngramOrigin(baseUrl, {
        allowPrivateEndpoint: options?.allowPrivateEndpoint === true,
        trust: settings.endpointTrust ? localServiceTrust(settings) : undefined,
      });
      const session = engramSession({ baseUrl, apiKey, pin });
      const identity = await session.identity();
      await session.checkCapability();
      return {
        settings: {
          baseUrl,
          ...collaborationSettings,
          endpointTrust: pin.trust,
          bindingTenant: identity.tenant_id.toLowerCase(),
          bindingPrincipal: identity.principal_id.toLowerCase(),
        },
        credentials: { apiKey },
      };
    } catch (error) {
      explicitSetupFailure(error);
    }
  },
  create: (settings, credentials) =>
    new EngramMemoryProvider({
      baseUrl: normalizeOrigin(settings.baseUrl ?? ""),
      apiKey: validateEngramKey(credentials.apiKey),
      trust: localServiceTrust(settings),
      ...collaboration(settings),
      ...binding(settings),
    }),
  credentialTarget: (settings) => normalizeOrigin(settings.baseUrl ?? ""),
  principalBinding: (settings) => {
    const { bindingTenant, bindingPrincipal } = binding(settings);
    return `${bindingTenant}:${bindingPrincipal}`;
  },
} satisfies MemoryProviderDefinition;
