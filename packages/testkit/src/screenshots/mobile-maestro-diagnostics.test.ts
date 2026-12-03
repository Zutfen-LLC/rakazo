import { expect, it } from "vitest";
import {
  markSignOutStage,
  signOutTraceReceipt,
  summarizeMaestroFailure,
} from "./mobile-maestro-diagnostics.js";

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

it("records request, bounded response status, and missing transitions without content", () => {
  const withRequest = markSignOutStage({}, "Sign-out POST");
  const withResponse = markSignOutStage(withRequest, "Sign-out response", "http-204");
  const expected =
    "Account screen: not-observed\nSign-out button: not-observed\nSign-out tap: not-observed\n" +
    "Confirmation dialog: not-observed\nSign-out POST: observed\n" +
    "Sign-out response: http-204\nSign-in screen: not-observed\n";
  expect(signOutTraceReceipt(withResponse)).toBe(expected);
  expect(
    signOutTraceReceipt(markSignOutStage(withRequest, "Sign-out response", "synthetic-private")),
  ).not.toContain("synthetic-private");
});

it("records only known sign-out boundary values and suppresses arbitrary content", () => {
  const trace = markSignOutStage(
    markSignOutStage({}, "Account screen"),
    "Sign-out tap",
    "dispatched",
  );
  const receipt = signOutTraceReceipt({ ...trace, "Sign-in screen": "synthetic-private" });
  expect(receipt).toContain("Account screen: observed\n");
  expect(receipt).toContain("Sign-out tap: dispatched\n");
  expect(receipt).toContain("Sign-in screen: not-observed\n");
  expect(receipt).not.toContain("synthetic-private");
});

it("allowlists the keyboard sign-out boundary assertions", () => {
  for (const label of [
    "keyboard-account-open",
    "keyboard-sign-out-button-visible",
    "keyboard-unsent-confirmation",
    "keyboard-sign-out-confirmation-visible",
  ]) {
    expect(
      summarizeMaestroFailure([
        {
          command: {
            assertConditionCommand: { label, condition: { visible: { textRegex: "private" } } },
          },
          metadata: { status: "FAILED", sequenceNumber: 22 },
        },
      ]),
    ).toBe(`Maestro failed command: assertion: ${label} (sequence 22)\n`);
  }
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
