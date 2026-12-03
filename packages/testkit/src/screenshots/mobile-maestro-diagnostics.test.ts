import { expect, it } from "vitest";
import { summarizeMaestroFailure } from "./mobile-maestro-diagnostics.js";

it("selects the earliest failed leaf and does not expose private Maestro data", () => {
  expect(
    summarizeMaestroFailure([
      { command: { runFlowCommand: {} }, metadata: { status: "FAILED", sequenceNumber: 9 } },
      { command: { tapOnElement: {} }, metadata: { status: "FAILED", sequenceNumber: 20 } },
      {
        command: {
          assertConditionCommand: { condition: { visible: { textRegex: "synthetic-private" } } },
        },
        metadata: { status: "FAILED", sequenceNumber: 11, error: "synthetic-private" },
      },
    ]),
  ).toBe("Maestro failed command: assertion (sequence 11)\n");
});

it("identifies a known assertion using its public fixture label", () => {
  expect(
    summarizeMaestroFailure([
      {
        command: { assertConditionCommand: { condition: { visible: { textRegex: "Scripted" } } } },
        metadata: { status: "FAILED", sequenceNumber: 12 },
      },
    ]),
  ).toBe("Maestro failed command: assertion: scripted-voice-option (sequence 12)\n");
});

it("publishes only allowlisted keyboard assertion labels", () => {
  function result(label: string) {
    return summarizeMaestroFailure([
      {
        command: {
          assertConditionCommand: { label, condition: { visible: { textRegex: "private-text" } } },
        },
        metadata: { status: "FAILED", sequenceNumber: 58 },
      },
    ]);
  }
  expect(result("keyboard-resumed-draft")).toBe(
    "Maestro failed command: assertion: keyboard-resumed-draft (sequence 58)\n",
  );
  expect(result("keyboard-private-text")).toBe("Maestro failed command: assertion (sequence 58)\n");
});
