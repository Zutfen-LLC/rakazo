import type {
  AdapterContext,
  SemanticMemoryProvider,
  SemanticMemoryResponse,
} from "@rakazo/adapter-kit";
import { deadlineSignal, redactedRanges } from "@rakazo/core";
import type { PrismaClient } from "@rakazo/db";

export interface BotMemoryGeneration {
  spaceId: string;
  botId: string;
  mode: "INHERIT" | "CUSTOM";
  overrideRevision: string | null;
  configId: string;
  provider: string;
  settings: Record<string, string>;
  defaultScope: string;
  secretId: string;
  ciphertext: string;
}

const unavailable = { ok: false, error: "The memory connection is unavailable." } as const;

function sameSettings(left: Record<string, string>, right: Record<string, string>) {
  return (
    Object.keys(left).length === Object.keys(right).length &&
    Object.entries(left).every(([key, value]) => Object.hasOwn(right, key) && right[key] === value)
  );
}

/**
 * The shared row locks last through the provider operation. An admin changing the mode locks the
 * bot before writing; rotation, deletion, and settings writes also take the affected row locks.
 * If rotation wins, this actor cannot start an operation through the previously loaded connection.
 */
export function guardBotMemoryProvider(
  prisma: Pick<PrismaClient, "$transaction">,
  bound: BotMemoryGeneration,
  provider: SemanticMemoryProvider,
  credentials: Record<string, string>,
): SemanticMemoryProvider {
  const protectedValues = Object.values(credentials)
    .filter(Boolean)
    .flatMap((value) => [value, encodeURIComponent(value), Buffer.from(value).toString("base64")]);
  function containsCredential(result: unknown): boolean {
    let echo = false;
    JSON.stringify(result, (key, value) => {
      if (
        !echo &&
        (redactedRanges(key, protectedValues).length ||
          (typeof value === "string" && redactedRanges(value, protectedValues).length))
      )
        echo = true;
      return value;
    });
    return echo;
  }
  async function invoke<T>(
    context: AdapterContext,
    botId: string,
    effect: (callContext: AdapterContext) => Promise<SemanticMemoryResponse<T>>,
  ): Promise<SemanticMemoryResponse<T>> {
    if (context.spaceId !== bound.spaceId || context.botId !== bound.botId || botId !== bound.botId)
      return unavailable;
    const signal = deadlineSignal(30_000, context.signal);
    try {
      return await prisma.$transaction(
        async (tx) => {
          const [bot] = await tx.$queryRaw<Array<{ id: string }>>`
          SELECT id FROM bots WHERE id = ${bound.botId} AND "spaceId" = ${bound.spaceId} FOR SHARE
        `;
          if (!bot) return unavailable;
          const [override] = await tx.$queryRaw<
            Array<{
              mode: string;
              revision: string;
              provider: string | null;
              settings: Record<string, string> | null;
              secretId: string | null;
              defaultMemoryScope: string;
            }>
          >`
          SELECT mode, revision, provider, settings, "secretId", "defaultMemoryScope"
          FROM bot_memory_connections WHERE "botId" = ${bound.botId} AND "spaceId" = ${bound.spaceId} FOR SHARE
        `;
          if (
            (override?.mode ?? "INHERIT") !== bound.mode ||
            (override?.revision ?? null) !== bound.overrideRevision
          )
            return unavailable;
          const [config] =
            bound.mode === "CUSTOM"
              ? [{ ...override, id: override?.revision }]
              : await tx.$queryRaw<
                  Array<{
                    id: string;
                    provider: string;
                    settings: Record<string, string>;
                    secretId: string;
                    defaultMemoryScope: string;
                  }>
                >`
              SELECT id, provider, settings, "secretId", "defaultMemoryScope"
              FROM space_memory_configs WHERE "spaceId" = ${bound.spaceId} FOR SHARE
            `;
          if (
            !config ||
            config.id !== bound.configId ||
            config.secretId !== bound.secretId ||
            config.provider !== bound.provider ||
            config.defaultMemoryScope !== bound.defaultScope ||
            !config.settings ||
            !sameSettings(config.settings, bound.settings)
          )
            return unavailable;
          const [secret] = await tx.$queryRaw<Array<{ ciphertext: string }>>`
          SELECT ciphertext FROM secrets WHERE id = ${bound.secretId} AND "spaceId" = ${bound.spaceId} FOR SHARE
        `;
          if (!secret || secret.ciphertext !== bound.ciphertext || signal.aborted)
            return unavailable;
          const result = await effect({ ...context, signal });
          return result.ok && !containsCredential(result.value) ? result : unavailable;
        },
        { timeout: 45_000 },
      );
    } catch {
      return unavailable;
    }
  }
  const forget = provider.forget?.bind(provider);
  const reflect = provider.reflect?.bind(provider);
  const retain = provider.retainConversation?.bind(provider);
  const settle = provider.retainedConversationSettled?.bind(provider);
  return {
    connectionIdentity: provider.connectionIdentity,
    describe: () => provider.describe(),
    recall: (request, context) =>
      invoke(context, request.botId, (callContext) => provider.recall(request, callContext)),
    save: (request, context) =>
      invoke(context, request.botId, (callContext) => provider.save(request, callContext)),
    purgeHistory: (request, context) =>
      invoke(context, request.botId, (callContext) => provider.purgeHistory(request, callContext)),
    ...(forget
      ? {
          forget: (request, context) =>
            invoke(context, request.botId, (callContext) => forget(request, callContext)),
        }
      : {}),
    ...(reflect
      ? {
          reflect: (request, context) =>
            invoke(context, request.botId, (callContext) => reflect(request, callContext)),
        }
      : {}),
    ...(retain
      ? {
          retainConversation: (request, context) =>
            invoke(context, request.botId, (callContext) => retain(request, callContext)),
        }
      : {}),
    ...(settle
      ? {
          retainedConversationSettled: (pending, context) =>
            invoke(context, bound.botId, (callContext) => settle(pending, callContext)),
        }
      : {}),
  };
}
