import type { BotMemoryProvisioning } from "@rakazo/contracts";
import { expect, it } from "vitest";
import { botMemorySetupMessage } from "./bot-memory-setup.js";

it("tells a full account from a refused connection", () => {
  const text = (status: BotMemoryProvisioning["status"], reason: string | null = null) =>
    botMemorySetupMessage({ status, reason }).message;
  expect(text("capacity_exhausted")).toContain("No Engram seats are free");
  expect(text("denied", "grant_invalid")).toContain("Reconnect it in Settings");
  expect(text("denied", "identity_mismatch")).toContain("nothing was connected");
  expect(text("unavailable")).toContain("no external memory yet");
});
