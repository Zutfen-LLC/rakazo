import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type {
  AdapterContext,
  DurableMemoryScope,
  SecretStore,
  SemanticMemoryProvider,
} from "@rakazo/adapter-kit";
import type { MemoryProviderDescriptor } from "@rakazo/contracts";
import { settingsFieldProblem, visibleSettingsFields } from "@rakazo/core";
import type { PrismaClient } from "@rakazo/db";
import { effectiveMemoryScope } from "@rakazo/db";
import { getLogger } from "@rakazo/logging";
import {
  findSpaceOwnerAccountMemoryProvider,
  openAccountMemoryProvider,
} from "./account-memory-provider.js";
import { guardBotMemoryProvider } from "./bot-memory-generation.js";
import type { HistoryCleanupResult, HistoryCleanupTarget } from "./memory-history-origin.js";
import { removeRetiredMemoryHistory, secretVersion } from "./memory-history-origin.js";
import type { MemoryProviderDefinition } from "./memory-provider-descriptor.js";
import { memoryConnectionIdentity } from "./memory-provider-descriptor.js";
import { knownMemoryProvider, memoryProviders } from "./memory-providers.js";

export { MemoryProviderPrivateEndpointRequiredError } from "../providers/memory/serenity/serenity-memory-provider.js";

export interface MemoryProviderConnectionInput {
  provider: string;
  settings: Record<string, string>;
  credentials: Record<string, string>;
  /** When false, providers must not probe endpoints that classify as private. */
  allowPrivateEndpoint?: boolean;
}

export interface PreparedMemoryProviderConnection {
  provider: string;
  settings: Record<string, string>;
  credentials: Record<string, string>;
}

export interface ConfiguredMemoryProvider {
  provider: SemanticMemoryProvider;
  defaultScope: DurableMemoryScope;
  /**
   * The canonical effective memory scope this connection resolved under — the bot's own scope
   * over the configuration's default. Callers request this scope instead of recomputing one from
   * a bot record they loaded independently, so one resolution owns the scope decision; the
   * guarded admission still re-fences the actual request against the rows it locks.
   */
  effectiveScope: DurableMemoryScope;
}

export interface MemoryProviderResolver {
  resolve(spaceId: string, botId: string): Promise<ConfiguredMemoryProvider | null>;
  hasNonRetainingProfile?(spaceId: string, botId: string): Promise<boolean>;
  removeRetiredHistory?(
    context: AdapterContext,
    target: HistoryCleanupTarget,
  ): Promise<HistoryCleanupResult>;
}

function memoryProviderAdapter(provider: string): MemoryProviderDefinition {
  const adapter = knownMemoryProvider(provider);
  if (!adapter) throw new Error(`Unknown memory provider "${provider}".`);
  return adapter;
}

/** Every provider's settings form, in the order a Space picks from; the first is offered first. */
export function memoryProviderDescriptors(
  scope: "space" | "bot" = "bot",
): MemoryProviderDescriptor[] {
  return Object.entries<MemoryProviderDefinition>(memoryProviders).flatMap(
    ([
      id,
      {
        botOnly,
        settings: { displayName, fields },
      },
    ]) =>
      scope === "space" && botOnly
        ? []
        : [{ id, displayName, fields, ...(botOnly ? { botOnly } : {}) }],
  );
}

export function memoryProviderIsBotOnly(provider: string): boolean {
  return knownMemoryProvider(provider)?.botOnly === true;
}

/** Global uniqueness is independent of Rakazo Space and remote origin aliases. */
export function memoryProviderPrincipalBinding(
  provider: string,
  preparedSettings: Record<string, string>,
): string | undefined {
  const adapter = memoryProviderAdapter(provider);
  if (!adapter.botOnly) return undefined;
  const binding = adapter.principalBinding?.(preparedSettings);
  if (!binding) throw new Error("The memory provider principal could not be bound.");
  return createHash("sha256")
    .update(JSON.stringify([provider, binding]))
    .digest("hex");
}

/** One line naming a saved connection, or nothing for a provider this build does not have. */
export function memoryProviderConnectionLabel(
  provider: string,
  settings: Record<string, string>,
): string | undefined {
  return knownMemoryProvider(provider)?.settings.connectionLabel(settings);
}

/**
 * Refuses settings the provider's form would not send. Settings no field names are left to the
 * provider, and so are secrets: only it knows whether a key is needed where it connects.
 */
export function assertMemoryProviderSettings(
  provider: string,
  settings: Record<string, string>,
): void {
  const { fields } = memoryProviderAdapter(provider).settings;
  for (const field of visibleSettingsFields(fields, settings)) {
    if (field.kind === "secret") continue;
    const problem = settingsFieldProblem(field, settings);
    if (!problem) continue;
    if (problem.message) throw new Error(problem.message);
    if (problem.rule === "required") throw new Error(`${field.key} is required`);
    if (problem.rule === "length") throw new Error(`${field.key} is the wrong length`);
    throw new Error(`${field.key} is not one of its choices`);
  }
}

/** The stored settings an edit carries over because no field of the form holds them. */
export function keptMemoryProviderSettings(
  provider: string,
  stored: Record<string, string>,
): Record<string, string> {
  const kept = memoryProviderAdapter(provider).settings.keptSettings ?? [];
  return Object.fromEntries(
    kept.flatMap((key) => (stored[key] === undefined ? [] : [[key, stored[key]]])),
  );
}

/** Adapters classify their settings; callers enforce the deployment trust boundary. */
export function memoryProviderRequiresPrivateEndpoint(
  provider: string,
  settings: Record<string, string>,
): boolean {
  return memoryProviderAdapter(provider).requiresPrivateEndpoint(settings);
}

/** Where a provider's stored credentials would be sent and what they could read there. */
export function memoryProviderCredentialTarget(
  provider: string,
  settings: Record<string, string>,
): string {
  return memoryProviderAdapter(provider).credentialTarget(settings);
}

/**
 * Run provider-specific trust classification (DNS, etc.) without credentialed probes.
 * Callers must authorize private endpoints through operator configuration before prepare/probe.
 */
export async function classifyMemoryProviderSettings(
  provider: string,
  settings: Record<string, string>,
): Promise<Record<string, string>> {
  const adapter = memoryProviderAdapter(provider);
  return adapter.classifySettings ? adapter.classifySettings(settings) : settings;
}

export async function prepareMemoryProviderConnection(
  input: MemoryProviderConnectionInput,
): Promise<PreparedMemoryProviderConnection> {
  const prepared = await memoryProviderAdapter(input.provider).prepare(
    input.settings,
    input.credentials,
    { allowPrivateEndpoint: input.allowPrivateEndpoint },
  );
  return { provider: input.provider, ...prepared };
}

export function createMemoryProvider(
  provider: string,
  settings: Record<string, string>,
  credentials: Record<string, string>,
  connectionVersion?: string,
): SemanticMemoryProvider {
  return memoryProviderAdapter(provider).create(settings, credentials, connectionVersion);
}

export function toStringRecord(value: unknown): Record<string, string> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  return Object.fromEntries(
    Object.entries(value).filter(
      (entry): entry is [string, string] => typeof entry[1] === "string",
    ),
  );
}

function decodeCredentials(provider: string, plaintext: string): Record<string, string> {
  try {
    const credentials = toStringRecord(JSON.parse(plaintext));
    if (Object.keys(credentials).length > 0) return credentials;
  } catch {
    // Configurations created before the generic provider boundary stored the API key directly.
  }
  const legacyCredentials = memoryProviderAdapter(provider).decodeLegacyCredentials?.(plaintext);
  if (legacyCredentials) return legacyCredentials;
  throw new Error(`Stored credentials for memory provider "${provider}" are invalid.`);
}

/** Decrypts a Space's stored provider credentials. */
export async function loadMemoryProviderCredentials(
  secrets: Pick<SecretStore, "load">,
  provider: string,
  secret: { id: string; ciphertext: string },
): Promise<Record<string, string>> {
  return decodeCredentials(provider, await secrets.load(secret.ciphertext, secret.id));
}

/** How a Space's own connection reads, from its row. */
export function spaceMemoryConnection(
  config: {
    provider: string;
    settings: unknown;
    defaultMemoryScope: string;
    secret: { id: string; ciphertext: string };
  },
  secrets: Pick<SecretStore, "load">,
) {
  return {
    provider: config.provider,
    settings: toStringRecord(config.settings),
    defaultMemoryScope: (config.defaultMemoryScope === "shared" ? "shared" : "isolated") as
      | "isolated"
      | "shared",
    loadCredentials: () => loadMemoryProviderCredentials(secrets, config.provider, config.secret),
  };
}

type EffectiveMemoryClient = Pick<PrismaClient, "spaceMemoryConfig" | "spaceMember" | "secret">;

export interface EffectiveMemoryProvider {
  provider: string;
  settings: Record<string, string>;
  defaultMemoryScope: "isolated" | "shared";
  /** Changes when the stored connection does, so work bound to the old one stops. */
  connectionVersion: string;
  loadCredentials(): Promise<Record<string, string>>;
}

/**
 * The connection a Space's memory goes through: its own when it has one, else its owner's account
 * one. A shared Space keeps one provider for every member, the one its owner chose, as a Space's
 * own provider has always been the owner's to set.
 */
export async function findEffectiveMemoryProvider(
  prisma: EffectiveMemoryClient,
  secrets: Pick<SecretStore, "load">,
  spaceId: string,
): Promise<EffectiveMemoryProvider | null> {
  const own = await prisma.spaceMemoryConfig.findUnique({
    where: { spaceId },
    include: { secret: true },
  });
  if (own) {
    return {
      ...spaceMemoryConnection(own, secrets),
      // Memory connection saves create a new secret ID when credentials change.
      connectionVersion: JSON.stringify([own.id, own.secretId, own.provider]),
    };
  }
  const account = await findSpaceOwnerAccountMemoryProvider(prisma, secrets, spaceId);
  if (!account) return null;
  const credentials = Object.entries(account.credentials).sort(([a], [b]) => a.localeCompare(b));
  return {
    provider: account.provider,
    settings: account.settings,
    defaultMemoryScope: account.defaultMemoryScope,
    // Every save seals a new record, so the version follows the credentials, not the record.
    connectionVersion: JSON.stringify([
      "account",
      account.ownerId,
      account.provider,
      createHash("sha256").update(JSON.stringify(credentials)).digest("hex"),
    ]),
    loadCredentials: async () => account.credentials,
  };
}

export class SpaceMemoryProviderResolver implements MemoryProviderResolver {
  constructor(
    private readonly prisma: EffectiveMemoryClient &
      Pick<PrismaClient, "$transaction"> &
      Partial<Pick<PrismaClient, "bot" | "botMemoryConnection" | "secret">>,
    private readonly secrets: SecretStore,
  ) {}

  removeRetiredHistory(
    context: AdapterContext,
    target: HistoryCleanupTarget,
  ): Promise<HistoryCleanupResult> {
    return removeRetiredMemoryHistory(
      this.prisma,
      context,
      target,
      async ({ provider, settings, secret, accountOwned }) => {
        const adapter = knownMemoryProvider(provider);
        if (!adapter || (accountOwned && adapter.botOnly)) return null;
        const values = toStringRecord(settings);
        if (
          adapter.requiresPrivateEndpoint(values) &&
          process.env.MCP_ALLOW_PRIVATE_ENDPOINT !== "true"
        )
          return null;
        try {
          await adapter.revalidate?.(values);
          const account = accountOwned
            ? await openAccountMemoryProvider(this.secrets, secret)
            : null;
          if (
            account &&
            (account.provider !== provider || !isDeepStrictEqual(account.settings, values))
          )
            return null;
          const credentials =
            account?.credentials ??
            (await loadMemoryProviderCredentials(this.secrets, provider, secret));
          return createMemoryProvider(provider, values, credentials);
        } catch {
          return null;
        }
      },
    );
  }

  async hasNonRetainingProfile(spaceId: string, botId: string): Promise<boolean> {
    const configured = await this.prisma.botMemoryConnection?.findUnique({
      where: { botId_spaceId: { botId, spaceId } },
      select: { mode: true, provider: true, principalBinding: true },
    });
    return (
      configured?.mode === "CUSTOM" &&
      Boolean(
        configured.provider &&
          configured.principalBinding &&
          knownMemoryProvider(configured.provider)?.nonRetainingQueries,
      )
    );
  }

  async resolve(spaceId: string, botId: string): Promise<ConfiguredMemoryProvider | null> {
    if (!botId) return null;
    if (!this.prisma.bot || !this.prisma.botMemoryConnection) return null;
    const bot = await this.prisma.bot.findFirst({
      where: { id: botId, spaceId },
      select: { id: true, memoryScope: true },
    });
    if (!bot) return null;
    const selection = await this.prisma.botMemoryConnection.findUnique({
      where: { botId_spaceId: { botId, spaceId } },
    });
    if (selection?.mode === "DISABLED") return null;
    if (selection && selection.mode !== "INHERIT" && selection.mode !== "CUSTOM") return null;
    if (selection?.mode === "CUSTOM") {
      if (!selection.provider || !selection.settings || !selection.secretId) return null;
      const secret = await this.prisma.secret?.findUnique({ where: { id: selection.secretId } });
      if (!secret || secret.spaceId !== spaceId || secret.kind !== "bot-memory-provider")
        return null;
      return this.resolveConfig(
        spaceId,
        botId,
        {
          id: selection.revision,
          secretId: selection.secretId,
          provider: selection.provider,
          settings: selection.settings,
          defaultMemoryScope: selection.defaultMemoryScope,
          principalBinding: selection.principalBinding,
          secret,
        },
        selection.revision,
        "CUSTOM",
        bot.memoryScope,
      );
    }
    return this.resolveSpace(spaceId, botId, selection?.revision, bot.memoryScope);
  }

  private async resolveSpace(
    spaceId: string,
    botId: string,
    overrideRevision?: string,
    botMemoryScope?: string | null,
  ): Promise<ConfiguredMemoryProvider | null> {
    const config = await this.prisma.spaceMemoryConfig.findUnique({
      where: { spaceId },
      include: { secret: true },
    });
    if (config) {
      return this.resolveConfig(
        spaceId,
        botId,
        config,
        overrideRevision,
        "INHERIT",
        botMemoryScope,
      );
    }
    const account = await findSpaceOwnerAccountMemoryProvider(this.prisma, this.secrets, spaceId);
    if (!account) return null;
    return this.resolveConfig(
      spaceId,
      botId,
      {
        ...account,
        id: account.secret.id,
        secretId: account.secret.id,
        account,
      },
      overrideRevision,
      "INHERIT",
      botMemoryScope,
    );
  }

  private async resolveConfig(
    spaceId: string,
    botId: string,
    config: {
      id: string;
      secretId: string;
      provider: string;
      settings: unknown;
      defaultMemoryScope: string;
      principalBinding?: string | null;
      secret: { id: string; ciphertext: string };
      account?: { ownerId: string; credentials: Record<string, string> };
    },
    overrideRevision?: string,
    mode: "INHERIT" | "CUSTOM" = "INHERIT",
    botMemoryScope: string | null = null,
  ): Promise<ConfiguredMemoryProvider | null> {
    try {
      const settings = toStringRecord(config.settings);
      const adapter = knownMemoryProvider(config.provider);
      if (
        !adapter ||
        (adapter.botOnly &&
          (mode !== "CUSTOM" ||
            config.principalBinding !==
              memoryProviderPrincipalBinding(config.provider, settings))) ||
        (adapter.requiresPrivateEndpoint(settings) &&
          process.env.MCP_ALLOW_PRIVATE_ENDPOINT !== "true")
      )
        return null;
      await adapter.revalidate?.(settings);
      const credentials =
        config.account?.credentials ??
        (await loadMemoryProviderCredentials(this.secrets, config.provider, config.secret));
      const target = adapter.credentialTarget(settings);
      const version = JSON.stringify([
        spaceId,
        botId,
        overrideRevision ?? null,
        config.id,
        config.secretId,
        config.provider,
        target,
        ...(config.account
          ? ["account", config.account.ownerId, secretVersion(config.secret.ciphertext)]
          : []),
      ]);
      const provider = createMemoryProvider(config.provider, settings, credentials, version);
      if (!provider.connectionIdentity) {
        Object.defineProperty(provider, "connectionIdentity", {
          value: memoryConnectionIdentity(version, target),
        });
      }
      return {
        provider: guardBotMemoryProvider(
          this.prisma,
          {
            spaceId,
            botId,
            mode,
            overrideRevision: overrideRevision ?? null,
            configId: config.id,
            provider: config.provider,
            settings,
            defaultScope: config.defaultMemoryScope,
            memoryScope: botMemoryScope,
            secretId: config.secretId,
            ciphertext: config.secret.ciphertext,
            accountOwnerId: config.account?.ownerId,
          },
          provider,
          credentials,
        ),
        defaultScope: config.defaultMemoryScope === "shared" ? "shared" : "isolated",
        effectiveScope: effectiveMemoryScope(botMemoryScope, config.defaultMemoryScope),
      };
    } catch {
      // An optional external store cannot block native memory or disclose a provider failure.
      getLogger().warn("Semantic memory disabled: stored connection unavailable");
      return null;
    }
  }
}
