import { DelegateExternalExecution } from "@rakazo/contracts";
import { describe, expect, it } from "vitest";
import { digest, validateFixtureRequest } from "./contracts.js";
import { externalExecutionInputForTargets } from "./external-execution.tool-definition.js";

const request = {
  target: "deterministic-fixture",
  objective: "verify",
  acceptanceChecks: ["observed"],
};
describe("external execution request boundary", () => {
  it("accepts only concrete fixture requests without arbitrary transport, identity or failpoint controls", () => {
    expect(validateFixtureRequest(request).objective).toBe("verify");
    expect(() => validateFixtureRequest({ ...request, target: "remote" })).toThrow();
    expect(
      DelegateExternalExecution.safeParse({ request, invocationId: "chosen-by-model" }).success,
    ).toBe(false);
    expect(() => validateFixtureRequest({ ...request, failpoint: "send_marked" })).toThrow();
  });
  it("rejects requests whose combined UTF-8 data exceeds the durable budget", () => {
    expect(() => validateFixtureRequest({ ...request, objective: "界".repeat(6000) })).toThrow(
      "size limit",
    );
  });
  it("hashes the canonical request that the database actually stores", () => {
    const source = validateFixtureRequest({
      ...request,
      objective: "verify\0data",
      contextManifest: [{ label: "\u202EContext\u202C", text: "sample" }],
    });
    const stored = validateFixtureRequest({
      ...request,
      objective: "verify�data",
      contextManifest: [{ label: "Context", text: "sample" }],
    });
    expect(digest(source)).toBe(digest(stored));
  });
});

it("advertises only configured native targets in the delegation tool schema", () => {
  const call = {
    request: {
      target: "native-runs",
      targetId: "isolated",
      objective: "Check",
      acceptanceChecks: ["Result"],
    },
  };
  expect(externalExecutionInputForTargets([]).safeParse(call).success).toBe(false);
  expect(externalExecutionInputForTargets(["isolated"]).safeParse(call).success).toBe(true);
  expect(externalExecutionInputForTargets(["other"]).safeParse(call).success).toBe(false);
});
