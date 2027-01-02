import type { BotMemoryProvisioning } from "@rakazo/contracts";
import { expect, it } from "vitest";
import { botMemorySetupAction } from "./bot-memory-settings.js";

const setup = (
  status: BotMemoryProvisioning["status"],
  available = true,
): BotMemoryProvisioning => ({ available, status, reason: null, replacesExisting: false });

it("offers the one step that can move a bot's memory setup forward", () => {
  expect(botMemorySetupAction(undefined)).toBeNull();
  expect(botMemorySetupAction(setup("none", false))).toBeNull();
  expect(botMemorySetupAction(setup("none"))).toBe("setup");
  expect(botMemorySetupAction(setup("pending"))).toBe("none");
  expect(botMemorySetupAction(setup("connected"))).toBe("reconnect");
  expect(botMemorySetupAction(setup("connected", false))).toBe("none");
  for (const status of ["capacity_exhausted", "denied", "unavailable"] as const) {
    expect(botMemorySetupAction(setup(status))).toBe("retry");
  }
});
