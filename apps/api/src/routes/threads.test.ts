import { ORPCError } from "@orpc/server";
import type { Actor } from "@rakazo/contracts";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { answerComputerRequest } from "../computers/computer-control.js";
import type { RouterDeps } from "../router.js";
import { purgeClearedThreadMemory } from "../threads/thread-memory.js";
import { takeoverReleaser } from "../threads/thread-takeover.js";
import type { ThreadTarget } from "../threads/thread-target.js";

vi.mock("../computers/computer-control.js", () => ({
  answerComputerRequest: vi.fn().mockResolvedValue(null),
}));

const actor = { spaceId: "space-1", userId: "user-1" } as Actor;

describe("takeoverReleaser", () => {
  const findUnique = vi.fn();
  const deps = { prisma: { run: { findUnique } } } as unknown as RouterDeps;

  beforeEach(() => {
    findUnique.mockReset();
    vi.mocked(answerComputerRequest).mockClear();
  });

  it("hands the screen back to the bot of a direct chat", async () => {
    const target = { kind: "bot", botId: "bot-1" } as ThreadTarget;
    await takeoverReleaser(deps, actor, target)("run-1");
    expect(answerComputerRequest).toHaveBeenCalledWith(deps, actor, "bot-1", "done", "run-1");
    expect(findUnique).not.toHaveBeenCalled();
  });

  it("hands the screen back to the group member whose run the reply steers", async () => {
    findUnique.mockResolvedValue({ botId: "bot-2" });
    const target = { kind: "group", memberBotIds: ["bot-1", "bot-2"] } as ThreadTarget;
    await takeoverReleaser(deps, actor, target)("run-2");
    expect(findUnique).toHaveBeenCalledWith({
      where: { id: "run-2", spaceId: "space-1" },
      select: { botId: true },
    });
    expect(answerComputerRequest).toHaveBeenCalledWith(deps, actor, "bot-2", "done", "run-2");
  });

  it("still steers when the bot waits for someone else", async () => {
    vi.mocked(answerComputerRequest).mockRejectedValueOnce(new ORPCError("CONFLICT"));
    const target = { kind: "bot", botId: "bot-1" } as ThreadTarget;
    await expect(takeoverReleaser(deps, actor, target)("run-1")).resolves.toBeUndefined();
  });

  it("releases nothing when the run is gone", async () => {
    findUnique.mockResolvedValue(null);
    const target = { kind: "group", memberBotIds: ["bot-1"] } as ThreadTarget;
    await takeoverReleaser(deps, actor, target)("run-3");
    expect(answerComputerRequest).not.toHaveBeenCalled();
  });
});

describe("purgeClearedThreadMemory", () => {
  it("submits the bounded group-member target without reading current provider settings", async () => {
    const resolve = vi.fn();
    const removeRetiredHistory = vi.fn(async () => "removed" as const);
    const deps = { memoryProviders: { resolve, removeRetiredHistory } } as unknown as RouterDeps;
    const target = {
      kind: "group-member",
      botId: "departing-bot",
      threadId: "group-thread",
    } as const;
    await purgeClearedThreadMemory(deps, actor, target, 3);
    expect(removeRetiredHistory).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ spaceId: actor.spaceId, userId: actor.userId }),
      target,
    );
    expect(resolve).not.toHaveBeenCalled();
  });
});
