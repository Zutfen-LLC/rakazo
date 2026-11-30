import { generateKeyPairSync, randomUUID } from "node:crypto";
import { setImmediate } from "node:timers/promises";
import { deferred } from "@rakazo/core/test-async";
import { afterEach, expect, it, vi } from "vitest";
import { EngramMemoryProvider } from "./engram-memory-provider.js";

const lookup = vi.hoisted(() => vi.fn());
vi.mock("node:dns/promises", async (original) => ({
  ...(await original<typeof import("node:dns/promises")>()),
  lookup,
}));

const identityPath = "/whoami";
const discoveryPath = "/v1/recall/privacy-capability";
const postPath = "/v1/recall/privacy/v1";
const publicKey = generateKeyPairSync("rsa", {
  modulusLength: 2048,
  publicKeyEncoding: { type: "spki", format: "der" },
  privateKeyEncoding: { type: "pkcs8", format: "pem" },
}).publicKey.toString("base64");

function fixture(
  intercept?: (
    path: string,
    response: Response,
    signal: AbortSignal,
  ) => Response | Promise<Response>,
  baseUrl = "http://127.0.0.1:1",
) {
  const tenant = randomUUID();
  const principal = randomUUID();
  const paths: string[] = [];
  vi.stubEnv("SEMANTIC_MEMORY_TRUSTED_ORIGINS", baseUrl);
  vi.stubEnv("MCP_ALLOW_PRIVATE_ENDPOINT", "true");
  vi.stubGlobal("fetch", async (url: string | URL, init: RequestInit) => {
    const path = new URL(url).pathname;
    paths.push(path);
    let response: Response;
    switch (path) {
      case identityPath:
        response = Response.json({
          tenant_id: tenant,
          principal_id: principal,
          principal_type: "agent",
          api_key_id: randomUUID(),
          scopes: ["read", "write"],
        });
        break;
      case discoveryPath:
        response = Response.json({
          contract: "semantic-recall-sealed-v1",
          ready: true,
          public_key: publicKey,
        });
        break;
      case postPath:
        response = Response.json({
          recall_log_id: randomUUID(),
          receipt_status: "disabled",
          receipt_id: null,
          working_set: "",
          item_count: 0,
          byte_count: 0,
          omitted_count: 0,
          items: [],
        });
        break;
      default:
        throw new Error(`Unexpected fixture path: ${path}`);
    }
    if (!init.signal) throw new Error("missing request signal");
    return intercept?.(path, response, init.signal) ?? response;
  });
  const start = (stop = new AbortController()) => ({
    stop,
    result: new EngramMemoryProvider({
      baseUrl,
      apiKey: "eng_fixture_secret",
      trust: "private",
      bindingTenant: tenant,
      bindingPrincipal: principal,
    }).recall(
      { query: "Synthetic sealed query", scope: "isolated", limit: 1, botId: randomUUID() },
      {
        signal: stop.signal,
        operationId: randomUUID(),
        traceId: randomUUID(),
        spaceId: randomUUID(),
        userId: randomUUID(),
      },
    ),
  });
  const batch = (size = 8) => Array.from({ length: size }, () => start());
  return { start, batch, paths };
}

const unavailable = { ok: false, failureKind: "unavailable" };
const uncertain = { ok: false, failureKind: "uncertain" };

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  lookup.mockReset();
});

it("cancelled callers cannot turn eight outstanding identity requests into sixteen", async () => {
  const gate = deferred<void>();
  const entered = deferred<void>();
  let active = 0;
  let peak = 0;
  const { batch, paths } = fixture(async (path, response) => {
    if (path !== identityPath) return response;
    active += 1;
    peak = Math.max(peak, active);
    if (active === 8) entered.resolve();
    await gate.promise;
    active -= 1;
    return response;
  });
  const first = batch();
  await entered.promise;
  const cancel = (calls: typeof first) => {
    for (const call of calls) call.stop.abort();
    return Promise.all(calls.map((call) => call.result));
  };
  try {
    expect(await cancel(first)).toEqual(Array(8).fill(expect.objectContaining(unavailable)));
    for (const _wave of [1, 2, 3]) {
      const more = batch();
      await setImmediate();
      // Cancel even on the reviewed head so RED reports the outstanding count instead of hanging.
      expect(await cancel(more)).toEqual(Array(8).fill(expect.objectContaining(unavailable)));
      expect(peak, "peak outstanding transport work").toBe(8);
    }
  } finally {
    gate.resolve();
    await setImmediate();
  }
  expect(paths).toEqual(Array(8).fill(identityPath));
  expect((await Promise.all(batch().map((call) => call.result))).every((value) => value.ok)).toBe(
    true,
  );
  expect(paths.filter((path) => path === postPath)).toHaveLength(8);
});

it("holds origin lookup capacity until the underlying DNS operation settles", async () => {
  const gate = deferred<void>();
  const entered = deferred<void>();
  lookup.mockImplementation(async () => {
    if (lookup.mock.calls.length === 8) entered.resolve();
    await gate.promise;
    throw new Error("synthetic unresolved hostname");
  });
  const { batch, start, paths } = fixture(undefined, "https://engram.fixture.invalid");
  const first = batch();
  await entered.promise;
  try {
    for (const call of first) call.stop.abort();
    await Promise.all(
      first.map(({ result }) => expect(result).resolves.toMatchObject(unavailable)),
    );
    const next = batch();
    await setImmediate();
    for (const call of next) call.stop.abort();
    await Promise.all(next.map(({ result }) => expect(result).resolves.toMatchObject(unavailable)));
    expect(lookup).toHaveBeenCalledTimes(8);
  } finally {
    gate.resolve();
    await setImmediate();
  }
  await expect(start().result).resolves.toMatchObject(unavailable);
  expect(lookup).toHaveBeenCalledTimes(9);
  expect(paths).toEqual([]);
});

it.each([discoveryPath, postPath])(
  "retains capacity through a cancelled %s fetch",
  async (heldPath) => {
    const gate = deferred<void>();
    const entered = deferred<void>();
    let held = 0;
    const { batch, start, paths } = fixture(async (path, response) => {
      if (path === heldPath) {
        if (++held === 8) entered.resolve();
        await gate.promise;
      }
      return response;
    });
    const first = batch();
    await entered.promise;
    try {
      for (const call of first) call.stop.abort();
      const outcome = heldPath === postPath ? uncertain : unavailable;
      await Promise.all(first.map(({ result }) => expect(result).resolves.toMatchObject(outcome)));
      const next = start();
      await setImmediate();
      next.stop.abort();
      await expect(next.result).resolves.toMatchObject(unavailable);
      expect(paths.filter((path) => path === identityPath)).toHaveLength(8);
    } finally {
      gate.resolve();
      await setImmediate();
    }
    const initialPosts = heldPath === postPath ? 8 : 0;
    expect(paths.filter((path) => path === postPath)).toHaveLength(initialPosts);
    await expect(start().result).resolves.toMatchObject({ ok: true });
    expect(paths.filter((path) => path === postPath)).toHaveLength(initialPosts + 1);
  },
);

it("returns at the internal eight-second deadline without dropping a pending sealing slot", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
  const gate = deferred<void>();
  const entered = deferred<void>();
  const original = crypto.subtle.importKey.bind(crypto.subtle);
  const sealing = vi.spyOn(crypto.subtle, "importKey").mockImplementation(async (...args) => {
    if (args[0] === "spki") {
      if (sealing.mock.calls.length === 8) entered.resolve();
      await gate.promise;
      // Fail the fixture synchronously after the gate to make recovery ordering deterministic.
      throw new Error("synthetic sealing completion");
    }
    return original(...args);
  });
  const { batch, start, paths } = fixture();
  const first = batch();
  let delivered = 0;
  const observed = Promise.all(
    first.map(({ result }) =>
      result.then((value) => {
        delivered += 1;
        return value;
      }),
    ),
  );
  await entered.promise;
  try {
    await vi.advanceTimersByTimeAsync(7_999);
    expect(delivered).toBe(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(delivered).toBe(8);
    expect(await observed).toEqual(Array(8).fill(expect.objectContaining(unavailable)));
    await expect(start().result).resolves.toMatchObject(unavailable);
    expect(paths.filter((path) => path === identityPath)).toHaveLength(8);
  } finally {
    gate.resolve();
    await setImmediate();
    sealing.mockRestore();
  }
  expect(paths).not.toContain(postPath);
  await expect(start().result).resolves.toMatchObject({ ok: true });
});

it("holds admission until asynchronous POST response-body cancellation finishes", async () => {
  const gate = deferred<void>();
  const entered = deferred<void>();
  let posts = 0;
  const cancel = vi.fn(() => gate.promise);
  const { batch, start, paths } = fixture((path, response) => {
    if (path !== postPath || ++posts > 8) return response;
    if (posts === 8) entered.resolve();
    return new Response(new ReadableStream({ cancel }));
  });
  const first = batch();
  await entered.promise;
  try {
    for (const call of first) call.stop.abort();
    await Promise.all(first.map(({ result }) => expect(result).resolves.toMatchObject(uncertain)));
    const next = start();
    await setImmediate();
    next.stop.abort();
    await expect(next.result).resolves.toMatchObject(unavailable);
    expect(cancel).toHaveBeenCalledTimes(8);
    expect(paths.filter((path) => path === identityPath)).toHaveLength(8);
  } finally {
    gate.resolve();
    await setImmediate();
  }
  expect(posts).toBe(8);
  await expect(start().result).resolves.toMatchObject({ ok: true });
  expect(posts).toBe(9);
});
