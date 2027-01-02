import * as z from "zod";

/** A Space's connection that gives each bot its own external memory. Carries no credential. */
export const MemoryProvisioningSchema = z.object({
  portalOrigin: z.string(),
  autoProvision: z.boolean(),
});
export type MemoryProvisioning = z.infer<typeof MemoryProvisioningSchema>;

export const BotMemoryProvisioningSchema = z.object({
  /** Whether the Space can set this bot up. */
  available: z.boolean(),
  /** `none`: never set up this way, or configured by hand since. */
  status: z.enum(["none", "pending", "connected", "capacity_exhausted", "denied", "unavailable"]),
  /** A fixed code that narrows the status, never text from the memory service. */
  reason: z.string().nullable(),
  /** The bot has a connection made by hand, which setting it up would replace. */
  replacesExisting: z.boolean(),
  /** One-use confirmation for an observed inactive Engram identity. */
  reconnectChallenge: z.string().optional(),
});
export type BotMemoryProvisioning = z.infer<typeof BotMemoryProvisioningSchema>;
