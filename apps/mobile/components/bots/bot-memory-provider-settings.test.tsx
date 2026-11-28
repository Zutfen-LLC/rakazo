// @vitest-environment jsdom

import type { ReactNode } from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { BotMemoryProviderSettings } from "./bot-memory-provider-settings";

const fixture = vi.hoisted(() => ({ space: null as { provider: string } | null }));

vi.mock("@lingui/react/macro", () => ({
  useLingui: () => ({ t: (parts: TemplateStringsArray) => parts[0] }),
}));
vi.mock("../../lib/native/native", () => ({ useMobileTokens: () => ({}) }));
vi.mock("../../lib/api/user-error", () => ({ errorText: (error: Error) => error.message }));
vi.mock("../../lib/query/query", () => ({ rpcQuery: (name: string) => name, useSave: () => ({}) }));
vi.mock("../../lib/query/screen-query", () => ({
  useScreenQuery: (name: string, options: { enabled?: boolean }) => ({
    data:
      name === "memory/botProviderConfig"
        ? { mode: "INHERIT", provider: null, defaultMemoryScope: "isolated" }
        : name === "memory/providers"
          ? [{ id: "supermemory", displayName: "Supermemory" }]
          : options.enabled
            ? fixture.space
            : undefined,
  }),
}));
vi.mock("../settings/settings-group", () => ({
  SettingsGroup: ({ children }: { children: ReactNode }) => <section>{children}</section>,
  SettingsRow: ({ title, value }: { title: string; value?: string }) => (
    <fieldset aria-label={title}>{value}</fieldset>
  ),
  SettingsInputRow: () => null,
}));
vi.mock("../ui/menu-picker", () => ({ MenuPicker: () => null }));
vi.mock("react-native", () => ({
  Text: ({ children }: { children: ReactNode }) => <p>{children}</p>,
}));

it.each([
  [{ provider: "supermemory" }, "Supermemory"],
  [null, "No provider configured"],
])("shows the effective Space provider in INHERIT (%j)", (space, label) => {
  fixture.space = space;
  const container = document.createElement("div");
  const root = createRoot(container);
  try {
    act(() => root.render(<BotMemoryProviderSettings botId="fixture-bot" />));
    expect(container.querySelector('[aria-label="Space memory provider"]')?.textContent).toBe(
      label,
    );
  } finally {
    act(() => root.unmount());
  }
});
