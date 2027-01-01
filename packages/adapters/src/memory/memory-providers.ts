import { cauraMemory } from "../providers/memory/caura/caura-memory.js";
import { engramMemory } from "../providers/memory/engram/engram-memory.js";
import { hindsightMemory } from "../providers/memory/hindsight/hindsight-memory.js";
import { honchoMemory } from "../providers/memory/honcho/honcho-memory.js";
import { mnemoverseMemory } from "../providers/memory/mnemoverse/mnemoverse-memory.js";
import { serenityMemory } from "../providers/memory/serenity/serenity-memory.js";
import { supermemoryMemory } from "../providers/memory/supermemory/supermemory-memory.js";
import type { MemoryProviderDefinition } from "./memory-provider-descriptor.js";
import { withNoteIndex } from "./memory-provider-descriptor.js";

/**
 * Every memory provider this build has, by id. The factory, Settings and the conformance
 * fixtures all read from here. A Space picks from them in this order; the first is offered first.
 */
export const memoryProviders = {
  supermemory: supermemoryMemory,
  serenity: serenityMemory,
  honcho: withNoteIndex(honchoMemory),
  hindsight: hindsightMemory,
  mnemoverse: mnemoverseMemory,
  caura: withNoteIndex(cauraMemory),
} satisfies Record<string, MemoryProviderDefinition>;

// These definitions must never resolve from Space or account settings.
export const botMemoryProviders = {
  engram: engramMemory,
} satisfies Record<string, MemoryProviderDefinition & { botOnly: true }>;

export function knownBotOnlyMemoryProvider(id: string): MemoryProviderDefinition | undefined {
  return Object.hasOwn(botMemoryProviders, id)
    ? botMemoryProviders[id as keyof typeof botMemoryProviders]
    : undefined;
}

/** An id this build has a Space memory provider for. Outside adapters a provider id is an opaque string. */
export type MemoryProviderId = keyof typeof memoryProviders;

export function knownMemoryProvider(id: string): MemoryProviderDefinition | undefined {
  return Object.hasOwn(memoryProviders, id) ? memoryProviders[id as MemoryProviderId] : undefined;
}
