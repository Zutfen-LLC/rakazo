import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type {
  AdapterContext,
  DurableMemoryScope,
  SecretStore,
  SemanticMemoryProvider,
  SemanticMemoryResponse,
} from "@rakazo/adapter-kit";
import type { MemoryProviderDescriptor } from "@rakazo/contracts";
import { settingsFieldProblem, visibleSettingsFields } from "@rakazo/core";
import type { PrismaClient, ThreadEvents } from "@rakazo/db";
import {
  accountPreferencesChangesScope,
  botMemoryActivationStatus,
  currentDbContext,
  isOwnerRole,
  runAsSystem,
} from "@rakazo/db";
import { bestEffort, getLogger } from "@rakazo/logging";
import {
  ACCOUNT_MEMORY_PROVIDER_KIND,
  isUnreadableAccountMemoryProvider,
  loadAccountMemoryProvider,
  openAccountMemoryProvider,
} from "./account-memory-provider.js";
import { guardBotMemoryProvider } from "./bot-memory-generation.js";
import type { HistoryCleanupResult, HistoryCleanupTarget } from "./memory-history-origin.js";
import { removeRetiredMemoryHistory } from "./memory-history-origin.js";
import type { MemoryProviderDefinition } from "./memory-provider-descriptor.js";
import { memoryConnectionIdentity } from "./memory-provider-descriptor.js";
import {
  botMemoryProviders,
  knownBotOnlyMemoryProvider,
  knownMemoryProvider,
  memoryProviders,
} from "./memory-providers.js";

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
}

export interface MemoryProviderResolveOptions {
  retryOnFailure?: boolean;
  botId?: string;
}

export interface MemoryProviderResolver {
  resolve(
    spaceId: string,
    options?: MemoryProviderResolveOptions,
  ): Promise<ConfiguredMemoryProvider | null>;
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
  scope: "space" | "bot" = "space",
): MemoryProviderDescriptor[] {
  const providers =
    scope === "bot" ? { ...memoryProviders, ...botMemoryProviders } : memoryProviders;
  return Object.entries<MemoryProviderDefinition>(providers).map(([id, definition]) => ({
    id,
    displayName: definition.settings.displayName,
    fields: definition.settings.fields,
    ...(definition.botOnly && { botOnly: definition.botOnly }),
  }));
}

export function memoryProviderIsBotOnly(provider: string): boolean {
  return knownBotOnlyMemoryProvider(provider) !== undefined;
}

/** Matches the stored principal reservation without persisting its raw tenant/principal pair. */
export function memoryProviderPrincipalBinding(
  provider: string,
  preparedSettings: Record<string, string>,
) {
  const adapter = knownBotOnlyMemoryProvider(provider);
  if (!adapter) return undefined;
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
type StoredSpaceConnection = {
  id: string;
  provider: string;
  settings: unknown;
  defaultMemoryScope: string;
  secretId: string;
  secret?: { id: string; ciphertext: string; accountRefusedAt?: Date | null };
};
type RuntimeMemorySelection = {
  memoryScope: string | null;
  botConnection: {
    mode: string;
    revision: string;
    provider: string | null;
    settings: unknown;
    defaultMemoryScope: string;
    principalBinding: string | null;
    secretId: string | null;
  } | null;
  spaceConnection: StoredSpaceConnection | null;
};

export interface EffectiveMemoryProvider {
  provider: string;
  settings: Record<string, string>;
  defaultMemoryScope: "isolated" | "shared";
  /** Changes when the stored connection does, so work bound to the old one stops. */
  connectionVersion: string;
  secretId: string;
  accountRefusedAt: Date | null;
  /** Topic scope for `memory` change signals when this connection's refusal status changes. */
  changeScope: string;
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
  stored?: StoredSpaceConnection | null,
): Promise<EffectiveMemoryProvider | null> {
  const own =
    stored === undefined
      ? await prisma.spaceMemoryConfig.findUnique({
          where: { spaceId },
        })
      : stored;
  if (own) {
    if (memoryProviderIsBotOnly(own.provider)) return null;
    const inlineSecret = (own as StoredSpaceConnection).secret;
    const secret =
      inlineSecret ??
      (await prisma.secret.findUniqueOrThrow({
        where: { id: own.secretId },
        select: { id: true, ciphertext: true, accountRefusedAt: true },
      }));
    return {
      ...spaceMemoryConnection({ ...own, secret }, secrets),
      // Memory connection saves create a new secret ID when credentials change.
      connectionVersion: JSON.stringify([own.id, own.secretId, own.provider]),
      secretId: own.secretId,
      accountRefusedAt: secret.accountRefusedAt ?? null,
      changeScope: spaceId,
    };
  }
  const owners = await prisma.spaceMember.findMany({
    where: { spaceId, role: { contains: "owner" } },
    orderBy: { createdAt: "asc" },
    select: { userId: true, role: true },
  });
  const ownerId = owners.find((member) => isOwnerRole(member.role))?.userId;
  if (!ownerId) return null;
  // A member's run reads the owner's record, which belongs to another user.
  const account = await runAsSystem("a Space's memory provider from its owner's account", () =>
    loadAccountMemoryProvider(prisma, secrets, ownerId),
  ).catch((error: unknown) => {
    // A record that opens but no longer reads as a connection counts as none, as Settings shows
    // it, so the owner can connect again. Any other failure is one to retry.
    if (!isUnreadableAccountMemoryProvider(error)) throw error;
    getLogger().warn("Account memory provider could not be read", { error });
    return null;
  });
  if (!account || memoryProviderIsBotOnly(account.provider)) return null;
  const credentials = Object.entries(account.credentials).sort(([a], [b]) => a.localeCompare(b));
  return {
    provider: account.provider,
    settings: account.settings,
    defaultMemoryScope: account.defaultMemoryScope,
    // Every save seals a new record, so the version follows the credentials, not the record.
    connectionVersion: JSON.stringify([
      "account",
      ownerId,
      account.provider,
      createHash("sha256").update(JSON.stringify(credentials)).digest("hex"),
    ]),
    secretId: account.secret.id,
    accountRefusedAt: account.accountRefusedAt,
    changeScope: accountPreferencesChangesScope(ownerId),
    loadCredentials: async () => account.credentials,
  };
}

type MemoryChangeEvents = Pick<ThreadEvents, "publishSpaceChange">;

async function recordAccountRefusal(
  prisma: EffectiveMemoryClient,
  secretId: string,
  changeScope: string,
  events?: MemoryChangeEvents,
): Promise<void> {
  const updated = await bestEffort(
    "record memory account refusal",
    runAsSystem("update memory provider refusal state", () =>
      prisma.secret.updateMany({
        where: {
          id: secretId,
          kind: { in: ["memory-provider", ACCOUNT_MEMORY_PROVIDER_KIND] },
          accountRefusedAt: null,
        },
        data: { accountRefusedAt: new Date() },
      }),
    ),
  );
  if (updated?.count) {
    await bestEffort(
      "publish memory account refusal",
      events?.publishSpaceChange?.(changeScope, "memory"),
    );
  }
}

/**
 * Records a connection's account refusal on its secret once. Cleared only when the owner saves
 * the connection (which re-probes the provider), never by local no-op calls like `purgeHistory`.
 */
function trackMemoryAccountRefusal(
  prisma: EffectiveMemoryClient,
  secretId: string,
  changeScope: string,
  initiallyRefused: boolean,
  provider: SemanticMemoryProvider,
  events?: MemoryChangeEvents,
): SemanticMemoryProvider {
  let refused = initiallyRefused;
  async function observe<T extends SemanticMemoryResponse<unknown>>(call: Promise<T>): Promise<T> {
    const result = await call;
    if (!result.ok && result.accountRefused && !refused) {
      refused = true;
      await recordAccountRefusal(prisma, secretId, changeScope, events);
    }
    return result;
  }
  return {
    ...(provider.indexNotes !== undefined && { indexNotes: provider.indexNotes }),
    ...(provider.conversationStorage !== undefined && {
      conversationStorage: provider.conversationStorage,
    }),
    ...(provider.connectionIdentity !== undefined && {
      connectionIdentity: provider.connectionIdentity,
    }),
    describe: () => provider.describe(),
    recall: (request, context) => observe(provider.recall(request, context)),
    save: (request, context) => observe(provider.save(request, context)),
    purgeHistory: (request, context) => observe(provider.purgeHistory(request, context)),
    ...(provider.forget && {
      forget: (request, context) => observe(provider.forget!(request, context)),
    }),
    ...(provider.retainConversation && {
      retainConversation: (request, context) =>
        observe(provider.retainConversation!(request, context)),
    }),
    ...(provider.retainedConversationSettled && {
      retainedConversationSettled: (pending, context) =>
        observe(provider.retainedConversationSettled!(pending, context)),
    }),
    ...(provider.reflect && {
      reflect: (request, context) => observe(provider.reflect!(request, context)),
    }),
  };
}

export class SpaceMemoryProviderResolver implements MemoryProviderResolver {
  constructor(
    private readonly prisma: EffectiveMemoryClient &
      Pick<PrismaClient, "botMemoryConnection" | "$queryRaw" | "$transaction">,
    private readonly secrets: Pick<SecretStore, "load">,
    private readonly allowPrivateEndpoint: boolean,
    private readonly events?: MemoryChangeEvents,
  ) {}

  removeRetiredHistory(context: AdapterContext, target: HistoryCleanupTarget) {
    return removeRetiredMemoryHistory(
      this.prisma,
      context,
      target,
      async ({ provider, settings, secret, accountOwned }) => {
        const adapter = accountOwned
          ? knownMemoryProvider(provider)
          : (knownBotOnlyMemoryProvider(provider) ?? knownMemoryProvider(provider));
        const values = toStringRecord(settings);
        if (!adapter || (adapter.requiresPrivateEndpoint(values) && !this.allowPrivateEndpoint))
          return null;
        try {
          await adapter.revalidate?.(values);
          const account = accountOwned
            ? await openAccountMemoryProvider(this.secrets, secret)
            : null;
          if (
            accountOwned &&
            (!account ||
              account.provider !== provider ||
              !isDeepStrictEqual(account.settings, values))
          )
            return null;
          const credentials =
            account?.credentials ??
            (await loadMemoryProviderCredentials(this.secrets, provider, secret));
          return adapter.create(values, credentials);
        } catch {
          return null;
        }
      },
    );
  }

  async hasNonRetainingProfile(spaceId: string, botId: string): Promise<boolean> {
    const actor = currentDbContext();
    if (actor?.kind === "tenant" && actor.spaceId !== spaceId) return false;
    const configured = await runAsSystem("inspect bot memory retention profile", () =>
      this.prisma.botMemoryConnection.findUnique({
        where: { botId_spaceId: { botId, spaceId } },
        select: { mode: true, provider: true },
      }),
    );
    // Broken/unavailable custom settings must not enable retention to the inherited store.
    return (
      configured?.mode === "CUSTOM" &&
      !!configured.provider &&
      knownBotOnlyMemoryProvider(configured.provider)?.nonRetainingQueries === true
    );
  }

  private async selectBot(spaceId: string, botId: string) {
    const readSelection = () => {
      // Selection and the inherited Space profile are one snapshot and one hot-path query.
      // No credential is read here, and the Space profile is never used for another mode.
      return this.prisma.$queryRaw<RuntimeMemorySelection[]>`
        SELECT b."memoryScope", to_jsonb(c) AS "botConnection", to_jsonb(s) AS "spaceConnection"
        FROM bots b
        LEFT JOIN bot_memory_connections c ON c."botId" = b.id AND c."spaceId" = b."spaceId"
        LEFT JOIN space_memory_configs s ON s."spaceId" = b."spaceId"
          AND (c.mode IS NULL OR c.mode = 'INHERIT')
        WHERE b.id = ${botId} AND b."spaceId" = ${spaceId}
      `;
    };
    const [bot] = currentDbContext()
      ? await readSelection()
      : await runAsSystem("resolve the bot’s memory profile in its Space", readSelection);
    if (!bot) return { kind: "disabled" } as const;
    const selection = bot.botConnection;
    if (!selection || selection.mode === "INHERIT")
      return { kind: "inherit", stored: bot.spaceConnection } as const;
    return runAsSystem("check activation and open the bot’s custom connection", async () => {
      if (
        selection.mode !== "CUSTOM" ||
        !selection.provider ||
        !selection.secretId ||
        !selection.principalBinding
      )
        return { kind: "disabled" } as const;
      const adapter = knownBotOnlyMemoryProvider(selection.provider);
      if (
        !adapter?.nonRetainingQueries ||
        (await botMemoryActivationStatus(this.prisma)) !== "ready"
      )
        return { kind: "disabled" } as const;
      const secret = await this.prisma.secret.findFirst({
        where: {
          id: selection.secretId,
          spaceId,
          kind: "bot-memory-provider",
          memoryCleanupUntil: null,
        },
        select: { id: true, ciphertext: true },
      });
      return secret
        ? ({
            kind: "custom",
            bot,
            selection,
            secret,
            adapter,
            provider: selection.provider,
            principalBinding: selection.principalBinding,
          } as const)
        : ({ kind: "disabled" } as const);
    });
  }

  private async resolveCustom(
    spaceId: string,
    botId: string,
    options: MemoryProviderResolveOptions,
  ) {
    try {
      const chosen = await this.selectBot(spaceId, botId);
      if (chosen.kind !== "custom") return chosen;
      const { bot, selection, secret, adapter, provider, principalBinding } = chosen;
      const settings = toStringRecord(selection.settings);
      if (
        principalBinding !== memoryProviderPrincipalBinding(provider, settings) ||
        (adapter.requiresPrivateEndpoint(settings) && !this.allowPrivateEndpoint)
      )
        return { kind: "disabled" } as const;
      await adapter.revalidate?.(settings);
      // Custom credentials do not have the Space providers' legacy plaintext format.
      const credentials = toStringRecord(
        JSON.parse(await this.secrets.load(secret.ciphertext, secret.id)),
      );
      const defaultScope = selection.defaultMemoryScope === "shared" ? "shared" : "isolated";
      const identity = memoryConnectionIdentity(
        JSON.stringify([
          spaceId,
          botId,
          selection.revision,
          provider,
          secret.id,
          createHash("sha256").update(secret.ciphertext).digest("hex"),
          principalBinding,
          Object.entries(settings).sort(([a], [b]) => a.localeCompare(b)),
          defaultScope,
          bot.memoryScope,
        ]),
        adapter.credentialTarget(settings),
      )!;
      return {
        kind: "custom",
        config: {
          provider: guardBotMemoryProvider(
            this.prisma,
            {
              spaceId,
              botId,
              revision: selection.revision,
              provider,
              settings,
              principalBinding,
              defaultScope,
              memoryScope: bot.memoryScope,
              secretId: secret.id,
              ciphertext: secret.ciphertext,
              identity,
            },
            adapter.create(settings, credentials),
            credentials,
          ),
          defaultScope,
        },
      } as const;
    } catch {
      if (options.retryOnFailure) throw new Error("Bot memory connection resolution failed");
      getLogger().warn("Bot memory disabled: stored connection unavailable");
      return { kind: "disabled" } as const;
    }
  }

  async resolve(
    spaceId: string,
    options?: MemoryProviderResolveOptions,
  ): Promise<ConfiguredMemoryProvider | null> {
    let stored: StoredSpaceConnection | null | undefined;
    if (options?.botId !== undefined) {
      const actor = currentDbContext();
      if (actor?.kind === "tenant" && actor.spaceId !== spaceId) return null;
      const chosen = await this.resolveCustom(spaceId, options.botId, options);
      if (chosen.kind !== "inherit") return chosen.kind === "custom" ? chosen.config : null;
      stored = chosen.stored;
    }
    const config = await findEffectiveMemoryProvider(this.prisma, this.secrets, spaceId, stored);
    if (!config) return null;
    const { settings } = config;
    if (memoryProviderRequiresPrivateEndpoint(config.provider, settings)) {
      // Saved configurations cannot bypass an operator's current network policy.
      if (!this.allowPrivateEndpoint) return null;
    }
    const adapter = memoryProviderAdapter(config.provider);
    try {
      await adapter.revalidate?.(settings);
    } catch {
      if (options?.retryOnFailure) throw new Error("Memory endpoint revalidation failed");
      getLogger().warn("Semantic memory disabled: endpoint revalidation failed");
      return null;
    }
    const provider = createMemoryProvider(
      config.provider,
      settings,
      await config.loadCredentials(),
      config.connectionVersion,
    );
    return {
      provider: trackMemoryAccountRefusal(
        this.prisma,
        config.secretId,
        config.changeScope,
        config.accountRefusedAt !== null,
        provider,
        this.events,
      ),
      defaultScope: config.defaultMemoryScope,
    };
  }
}
