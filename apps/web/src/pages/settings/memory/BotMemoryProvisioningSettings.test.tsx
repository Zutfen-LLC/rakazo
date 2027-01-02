// @vitest-environment ctrl-dom

import type { MemoryProvisioning } from "@rakazo/contracts";
import { flush } from "@rakazo/core/test-async";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import type { Root } from "react-dom/client";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const memory = vi.hoisted(() => ({
  provisioning: vi.fn(),
  botProvisioning: vi.fn(),
  connectProvisioning: vi.fn(),
  updateProvisioning: vi.fn(),
  disconnectProvisioning: vi.fn(),
}));
vi.mock("../../../lib/query/rpc", () => {
  const client = { memory };
  return {
    rpc: client,
    rpcForSpace: () => client,
    createSpaceRpc: () => client,
    selectedSpaceId: () => null,
  };
});
vi.mock("../../../components/integrations/space-availability", () => ({
  useOwnSpaces: () => [{ id: "space", name: "Studio" }],
}));

import { BotMemoryProvisioningSettings } from "./BotMemoryProvisioningSettings";

let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  for (const call of Object.values(memory)) call.mockReset();
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

async function settle() {
  for (let turn = 0; turn < 3; turn += 1) await act(flush);
}

async function render(connection: MemoryProvisioning | null | Error) {
  if (connection instanceof Error) memory.provisioning.mockRejectedValue(connection);
  else memory.provisioning.mockResolvedValue(connection);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  await act(async () =>
    root.render(
      <QueryClientProvider client={client}>
        <BotMemoryProvisioningSettings />
      </QueryClientProvider>,
    ),
  );
  await settle();
}

const button = (name: string) =>
  [...document.querySelectorAll("button")].find((entry) => entry.textContent === name)!;

async function type(input: HTMLInputElement, value: string) {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

it("connects a Space with a hidden token that it does not keep", async () => {
  await render(null);
  await act(async () => button("Connect").click());
  const [address, token] = host.querySelectorAll("input");
  expect(token!.type).toBe("password");
  await type(address!, "https://engram.example");
  await type(token!, "engapp_synthetic");
  const connected = { portalOrigin: "https://engram.example", autoProvision: true };
  memory.connectProvisioning.mockResolvedValue(connected);
  memory.provisioning.mockResolvedValue(connected);
  await act(async () => button("Connect").click());
  await settle();
  expect(memory.connectProvisioning.mock.calls[0]![0]).toEqual({
    portalOrigin: "https://engram.example",
    token: "engapp_synthetic",
    autoProvision: true,
  });
  expect(host.textContent).toContain("Set up new bots automatically");
  expect(host.innerHTML).not.toContain("engapp_synthetic");
});

it("shows nothing to someone who cannot manage the connection", async () => {
  await render(new Error("Forbidden"));
  expect(host.textContent).toBe("");
});
