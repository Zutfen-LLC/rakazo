import { randomUUID } from "node:crypto";
import type {
  AdapterContext,
  DurableMemoryScope,
  SemanticMemoryProvider,
  SemanticMemoryResponse,
} from "@rakazo/adapter-kit";
import { deadlineSignal, redactedRanges } from "@rakazo/core";
import type { Prisma, PrismaClient } from "@rakazo/db";
import { effectiveMemoryScope } from "@rakazo/db";
import {
  ACCOUNT_MEMORY_PROVIDER_KIND,
  admitAccountMemoryProvider,
} from "./account-memory-provider.js";
import { secretVersion } from "./memory-history-origin.js";

export interface BotMemoryGeneration {
  spaceId: string;
  botId: string;
  mode: "INHERIT" | "CUSTOM";
  overrideRevision: string | null;
  configId: string;
  provider: string;
  settings: Record<string, string>;
  defaultScope: string;
  /** The bot's own memory scope when the connection was resolved: part of the scope authority. */
  memoryScope: string | null;
  secretId: string;
  ciphertext: string;
  accountOwnerId?: string;
}

const unavailable = {
  ok: false,
  error: "The memory connection is unavailable.",
} as const;
const unavailablePrivate = { ...unavailable, failureKind: "unavailable" } as const;
const uncertainPrivate = {
  ok: false,
  error: "The provider outcome is unknown. The request was not retried.",
  failureKind: "uncertain",
} as const;
const unsupportedPurge = {
  ok: false,
  error: "This memory provider does not support conversation history purge.",
  failureKind: "unsupported",
} as const;

function sameSettings(left: Record<string, string>, right: Record<string, string>) {
  return (
    Object.keys(left).length === Object.keys(right).length &&
    Object.entries(left).every(([key, value]) => Object.hasOwn(right, key) && right[key] === value)
  );
}

/**
 * The shared row locks last through the provider operation. An admin changing the mode locks the
 * bot before writing; rotation, deletion, settings writes, and scope changes also take the
 * affected row locks. If rotation or a scope restriction wins, this actor cannot start an
 * operation through the previously loaded connection, and an already admitted operation holds
 * its locks through the network effect so a concurrent restriction lands only after it commits.
 * The scope authority the effective memory scope is resolved from — the Space (or custom
 * connection) default and the bot's own scope — is fenced like every other bound input, so a
 * restriction landing between resolution and admission fails closed and the retry re-resolves.
 * The fence covers the request itself, not only the bound snapshot: a scope-bearing request is
 * admitted only when the effective scope of the rows under these admission locks authorizes it,
 * so a caller's independently computed — or simply asserted — scope can never widen the write.
 */
export function guardBotMemoryProvider(
  prisma: Pick<PrismaClient, "$transaction">,
  bound: BotMemoryGeneration,
  provider: SemanticMemoryProvider,
  credentials: Record<string, string>,
): SemanticMemoryProvider {
  const capabilities = provider.describe().capabilities;
  const privateQueries = capabilities.nonRetainingQueries === true;
  const refused = privateQueries ? unavailablePrivate : unavailable;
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
    history?: { threadId: string; generation: number; direct: boolean },
    pendingReceipt?: (value: T) => string | undefined,
    requestScope?: DurableMemoryScope,
  ): Promise<SemanticMemoryResponse<T>> {
    if (context.spaceId !== bound.spaceId || context.botId !== bound.botId || botId !== bound.botId)
      return refused;
    const signal = deadlineSignal(30_000, context.signal);
    let invoked = false;
    try {
      async function run<V>(onAuthorized: (tx: Prisma.TransactionClient) => Promise<V>) {
        return prisma.$transaction(
          async (tx) => {
            if (bound.accountOwnerId) {
              // Take the parent lock before checking absent rows. A first Space config or
              // membership insert cannot commit past the foreign key check until admission ends.
              const [space] = await tx.$queryRaw<Array<{ id: string }>>`
                SELECT id FROM spaces WHERE id = ${bound.spaceId} FOR UPDATE
              `;
              if (!space || bound.mode !== "INHERIT") return refused;
            }
            const [bot] = await tx.$queryRaw<Array<{ id: string; memoryScope: string | null }>>`
          SELECT id, "memoryScope" FROM bots WHERE id = ${bound.botId} AND "spaceId" = ${bound.spaceId} FOR SHARE
        `;
            // A restricted (or widened) bot scope must not admit an operation that resolved
            // under the previous scope: refuse so the retry re-resolves the narrowed authority.
            if (!bot || bot.memoryScope !== bound.memoryScope) return refused;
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
              return refused;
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
            if (bound.accountOwnerId) {
              if (
                config ||
                !(await admitAccountMemoryProvider(
                  tx,
                  bound.spaceId,
                  bound.accountOwnerId,
                  bound.secretId,
                  bound.ciphertext,
                ))
              )
                return refused;
            } else {
              if (
                !config ||
                config.id !== bound.configId ||
                config.secretId !== bound.secretId ||
                config.provider !== bound.provider ||
                config.defaultMemoryScope !== bound.defaultScope ||
                !config.settings ||
                !sameSettings(config.settings, bound.settings)
              )
                return refused;
              const [secret] = await tx.$queryRaw<Array<{ ciphertext: string }>>`
          SELECT ciphertext FROM secrets WHERE id = ${bound.secretId} AND "spaceId" = ${bound.spaceId}
          AND kind = ${bound.mode === "CUSTOM" ? "bot-memory-provider" : "memory-provider"}
          AND "memoryCleanupUntil" IS NULL FOR SHARE
        `;
              if (!secret || secret.ciphertext !== bound.ciphertext) return refused;
            }
            if (requestScope === "shared") {
              // The request's own scope is a claim, never authorization: the effective scope of
              // the rows this admission holds under lock decides. A shared request while the
              // locked current authority is isolated refuses, so the bounded retry re-resolves
              // the connection and narrows; an isolated request always fits the narrower bank.
              const authorizedScope = effectiveMemoryScope(bot.memoryScope, bound.defaultScope);
              if (authorizedScope !== "shared") return refused;
            }
            if (history) {
              const [thread] = await tx.$queryRaw<Array<{ id: string }>>`
              SELECT id FROM threads WHERE id = ${history.threadId} AND "spaceId" = ${bound.spaceId}
                AND "historyCompactionGeneration" = ${history.generation}
                AND (${history.direct} = false OR "botId" = ${bound.botId}) FOR SHARE
            `;
              if (!thread) return refused;
            }
            if (signal.aborted) return refused;
            return onAuthorized(tx);
          },
          { timeout: 45_000 },
        );
      }
      const id = history ? randomUUID() : undefined;
      if (history && id) {
        const recorded = await run(async (tx) => {
          await tx.memoryHistoryWrite.create({
            data: {
              id,
              spaceId: bound.spaceId,
              userId: context.userId,
              botId: bound.botId,
              threadId: history.threadId,
              generation: history.generation,
              provider: bound.provider,
              settings: bound.settings,
              secretId: bound.secretId,
              ...(bound.accountOwnerId
                ? {
                    secretKind: ACCOUNT_MEMORY_PROVIDER_KIND,
                    accountSecretOwnerId: bound.accountOwnerId,
                  }
                : {
                    secretKind: bound.mode === "CUSTOM" ? "bot-memory-provider" : "memory-provider",
                  }),
              secretVersion: secretVersion(bound.ciphertext),
            },
          });
          return { ok: true } as const;
        });
        if (!recorded.ok) return refused;
      }
      return await run(async (tx) => {
        invoked = true;
        const result = await effect({ ...context, signal });
        if (!result.ok) {
          return privateQueries && result.failureKind && !containsCredential(result)
            ? result
            : refused;
        }
        if (containsCredential(result)) return privateQueries ? uncertainPrivate : refused;
        if (id) {
          const receipt = pendingReceipt?.(result.value);
          await tx.memoryHistoryWrite.update({
            where: { id },
            data: receipt ? { pendingReceipt: receipt } : { writeState: "accepted" },
          });
        }
        return result;
      });
    } catch {
      return privateQueries && invoked ? uncertainPrivate : refused;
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
      invoke(
        context,
        request.botId,
        (callContext) => provider.recall(request, callContext),
        undefined,
        undefined,
        request.scope,
      ),
    save: async (request, context) => {
      if (
        request.source.kind === "history" &&
        provider.describe().capabilities.storesHistorySummaries
      ) {
        if (!context.threadId) return unavailable;
        return invoke(
          context,
          request.botId,
          (callContext) => provider.save(request, callContext),
          {
            threadId: context.threadId,
            generation: request.source.generation,
            direct: true,
          },
          undefined,
          request.scope,
        );
      }
      return invoke(
        context,
        request.botId,
        (callContext) => provider.save(request, callContext),
        undefined,
        undefined,
        request.scope,
      );
    },
    // Runtime connections must never delete historical data. Only a retired origin grants that.
    purgeHistory: async () => (capabilities.purgeHistory ? unavailable : unsupportedPurge),
    ...(forget
      ? {
          forget: (request, context) =>
            invoke(
              context,
              request.botId,
              (callContext) => forget(request, callContext),
              undefined,
              undefined,
              request.scope,
            ),
        }
      : {}),
    ...(reflect
      ? {
          reflect: (request, context) =>
            invoke(
              context,
              request.botId,
              (callContext) => reflect(request, callContext),
              undefined,
              undefined,
              request.scope,
            ),
        }
      : {}),
    ...(retain
      ? {
          retainConversation: (request, context) =>
            invoke(
              context,
              request.botId,
              (callContext) => retain(request, callContext),
              {
                threadId: request.threadId,
                generation: request.generation,
                direct: request.conversation === "direct",
              },
              (value) => value.pending,
              request.scope,
            ),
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
