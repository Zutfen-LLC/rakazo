import { BACKGROUND_HELPER_TRIGGER } from "@rakazo/core";
import { describe, expect, it, vi } from "vitest";
import type { RunContext } from "../runs/assembly/run-context.js";
import { applyTool } from "../runs/tools/run-tools.js";
import { refusalCode } from "../runs/turn/tool-refusal.js";
import { externalExecutionTools } from "./external-execution.tool-definition.js";

function context(options: { archived?: boolean; trigger?: string; offered?: boolean } = {}) {
  const reassign = vi.fn();
  const admit = vi.fn();
  const ctx = {
    deps: { externalExecutions: { reassign, admit } },
    run: {
      spaceId: "fixture-space",
      userId: "fixture-person",
      botId: "fixture-bot",
      trigger: options.trigger ?? "user",
    },
    runId: "fixture-run",
    bot: { id: "fixture-bot" },
    thread: { id: "fixture-thread" },
    secrets: [],
    context: { signal: new AbortController().signal },
    state: { ...(options.archived ? { selfArchived: true } : {}) },
    source: {},
    tools: {
      disabled: new Set(),
      offered: options.offered === false ? [] : externalExecutionTools,
      builtins: externalExecutionTools,
    },
  } as unknown as RunContext;
  return { ctx, reassign, admit };
}

describe("external native tool preconditions", () => {
  it("stops a self-archived bot before the early custody dispatch", async () => {
    const { ctx, reassign } = context({ archived: true });
    const result = await applyTool(ctx, "external_execution_reassign", {}, "archived-call");
    expect(refusalCode(result)).toBe("bot_archived");
    expect(reassign).not.toHaveBeenCalled();
  });
  it("rejects hostile helper delegation even if the runtime offers it", async () => {
    const { ctx, admit } = context({ trigger: BACKGROUND_HELPER_TRIGGER });
    const result = await applyTool(ctx, "delegate_external_execution", {}, "helper-call");
    expect(refusalCode(result)).toBe("helper_tool_unavailable");
    expect(admit).not.toHaveBeenCalled();
  });
  it("rejects an external mutation that the run was not offered", async () => {
    const { ctx, reassign } = context({ trigger: "created", offered: false });
    const result = await applyTool(ctx, "external_execution_reassign", {}, "unoffered-call");
    expect(refusalCode(result)).toBe("tool_not_offered");
    expect(reassign).not.toHaveBeenCalled();
  });
});
