// @vitest-environment jsdom

import { deferred } from "@rakazo/core/test-async";
import type { ReactNode } from "react";
import { act, createElement } from "react";
import type { Root } from "react-dom/client";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  selected: "space-1" as string | null,
  selectSpace: vi.fn(),
  replace: vi.fn(),
  params: {} as { spaceId?: string },
  generation: 1,
  ready: 1,
  apiBase: "https://app.example.test",
  loadVerifiedScope: vi.fn(),
  loadSessionToken: vi.fn(),
  verifiedScope: vi.fn(),
  alert: vi.fn(),
}));

const { element } = vi.hoisted(() => ({
  element:
    (tag: string) =>
    ({ children, onPress }: { children?: ReactNode; onPress?: () => void }) =>
      createElement(tag, onPress ? { onClick: onPress } : null, children),
}));

vi.mock("expo-router", () => ({
  useIsFocused: () => true,
  useLocalSearchParams: () => state.params,
  useRouter: () => ({ replace: state.replace }),
}));
vi.mock("react-native", () => ({
  ActivityIndicator: () => createElement("progress"),
  Alert: { alert: state.alert },
  Pressable: element("button"),
  Text: element("span"),
  View: element("div"),
}));
vi.mock("../../components/thread/thread-screen", () => ({
  Thread: ({ userId }: { userId: string }) => createElement("main", null, `thread:${userId}`),
}));
vi.mock("../api/api", () => ({
  currentApiBase: () => state.apiBase,
  selectedSpaceId: () => state.selected,
}));
vi.mock("../spaces/organizations", () => ({ selectSpaceAcrossOrganizations: state.selectSpace }));
vi.mock("../api/verified-scope", () => ({ verifiedScope: state.verifiedScope }));
vi.mock("../native/native", () => ({ useMobileTokens: () => ({}) }));
vi.mock("../api/session", () => ({
  currentReadySessionGeneration: () => state.ready,
  currentSessionGeneration: () => state.generation,
  subscribeSessionGeneration: () => () => undefined,
  loadSessionToken: state.loadSessionToken,
  loadVerifiedScope: state.loadVerifiedScope,
}));
vi.mock("../api/user-error", () => ({ errorText: () => "error" }));

import ThreadRoute from "../../app/thread";

let root: Root;
let container: HTMLDivElement;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  state.selected = "space-1";
  state.params = {};
  state.generation = 1;
  state.ready = 1;
  state.apiBase = "https://app.example.test";
  state.loadSessionToken.mockReset().mockResolvedValue("token");
  state.loadVerifiedScope.mockReset().mockResolvedValue({
    apiBase: state.apiBase,
    userId: "user-1",
  });
  state.verifiedScope.mockReset().mockResolvedValue(null);
  state.alert.mockReset();
  state.selectSpace.mockReset();
  state.replace.mockReset();
  container = document.createElement("div");
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  vi.unstubAllGlobals();
});

const render = () => act(async () => root.render(createElement(ThreadRoute)));

it("does not start verification for a settled signed-out generation", async () => {
  state.generation = 2;
  state.ready = 2;
  state.loadSessionToken.mockResolvedValue("");
  state.loadVerifiedScope.mockResolvedValue(null);

  await render();

  expect(state.verifiedScope).not.toHaveBeenCalled();
  expect(state.alert).not.toHaveBeenCalled();
});

it("ignores a verification rejection after sign-out before effect cleanup", async () => {
  const saved = deferred<null>();
  state.loadVerifiedScope.mockReturnValueOnce(saved.promise);
  await render();
  state.generation = 2;
  state.ready = 2;
  // Do not rerender: the rejection arrives before React can clean up this effect.
  await act(async () => saved.reject(new Error("Unauthorized")));

  expect(state.alert).not.toHaveBeenCalled();
});

it("ignores a verification rejection after the server base changes", async () => {
  const saved = deferred<null>();
  state.loadVerifiedScope.mockReturnValueOnce(saved.promise);
  await render();
  state.apiBase = "https://other.example.test";
  await act(async () => saved.reject(new Error("Unauthorized")));

  expect(state.alert).not.toHaveBeenCalled();
});

it("does not enter server verification after ownership changes during saved-scope loading", async () => {
  const saved = deferred<null>();
  state.loadVerifiedScope.mockReturnValueOnce(saved.promise);
  await render();
  state.generation = 2;
  state.ready = 2;
  await act(async () => saved.resolve(null));
  expect(state.verifiedScope).not.toHaveBeenCalled();
  expect(state.alert).not.toHaveBeenCalled();
});

it("retries a genuine current-session network error and verifies the owner", async () => {
  vi.useFakeTimers();
  try {
    state.loadVerifiedScope.mockRejectedValueOnce(new TypeError("network unavailable"));
    await render();
    expect(state.alert).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(1);
    await act(async () => vi.advanceTimersByTimeAsync(5000));
    expect(state.loadVerifiedScope).toHaveBeenCalledTimes(2);
    expect(state.alert).toHaveBeenCalledTimes(1);
  } finally {
    vi.useRealTimers();
  }
});

it("alerts for a verification error owned by the current signed-in session", async () => {
  state.loadVerifiedScope.mockRejectedValueOnce(new Error("Unauthorized"));

  await render();

  expect(state.alert).toHaveBeenCalledTimes(1);
  expect(state.alert).toHaveBeenCalledWith("Could not continue", "error");
});

it("switches to the requested space before showing the thread", async () => {
  state.params = { spaceId: "space-2" };
  state.selectSpace.mockImplementation(async (spaceId: string) => {
    state.selected = spaceId;
    return true;
  });
  await render();
  expect(state.selectSpace).toHaveBeenCalledWith("space-2");
  expect(container.textContent).toBe("thread:user-1");
});

it("offers a way back when the space switch fails or is rolled back", async () => {
  state.params = { spaceId: "space-2" };
  // selectSpace reports success but a failed write rolled the selection back.
  state.selectSpace.mockResolvedValue(true);
  await render();
  expect(container.textContent).toContain("Could not switch spaces");
  expect(container.textContent).not.toContain("thread:");
  act(() => container.querySelector("button")?.click());
  expect(state.replace).toHaveBeenCalledWith("/");
});

it("shows the thread without switching when no space is requested", async () => {
  await render();
  expect(state.selectSpace).not.toHaveBeenCalled();
  expect(container.textContent).toBe("thread:user-1");
});

it("draws the next chat in its first commit once a chat confirmed the account", async () => {
  await render();
  act(() => root.unmount());
  root = createRoot(container);

  act(() => root.render(createElement(ThreadRoute)));

  expect(container.textContent).toBe("thread:user-1");
});
