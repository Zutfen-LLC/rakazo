import { generateKeyPairSync, randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import { setImmediate } from "node:timers/promises";
import { deferred } from "@rakazo/core/test-async";
import { Agent } from "undici";
import { afterEach, expect, it, vi } from "vitest";
import * as undiciTransport from "../../../network/undici-fetch.js";
import { EngramMemoryProvider } from "./engram-memory-provider.js";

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
  resolveHostname?: import("../../../network/network-address.js").ResolveHostname,
) {
  const { start, batch, identity } = providerFixture(baseUrl, resolveHostname);
  const paths: string[] = [];
  vi.stubGlobal("fetch", async (url: string | URL, init: RequestInit) => {
    const path = new URL(url).pathname;
    paths.push(path);
    let response: Response;
    switch (path) {
      case identityPath:
        response = Response.json(identity);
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
  return { start, batch, paths };
}

function providerFixture(
  baseUrl: string,
  resolveHostname?: import("../../../network/network-address.js").ResolveHostname,
) {
  const tenant = randomUUID();
  const principal = randomUUID();
  const identity = {
    tenant_id: tenant,
    principal_id: principal,
    principal_type: "agent",
    api_key_id: randomUUID(),
    scopes: ["read", "write"],
  };
  vi.stubEnv("SEMANTIC_MEMORY_TRUSTED_ORIGINS", baseUrl);
  vi.stubEnv("MCP_ALLOW_PRIVATE_ENDPOINT", "true");
  const start = (stop = new AbortController()) => ({
    stop,
    result: new EngramMemoryProvider({
      baseUrl,
      apiKey: "eng_fixture_secret",
      trust: "private",
      resolveHostname,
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
  return { start, batch, identity };
}

const unavailable = { ok: false, failureKind: "unavailable" };
const uncertain = { ok: false, failureKind: "uncertain" };

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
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
  const lookup = vi.fn(async () => {
    if (lookup.mock.calls.length === 8) entered.resolve();
    await gate.promise;
    throw new Error("synthetic unresolved hostname");
  });
  const { batch, start, paths } = fixture(undefined, "https://engram.fixture.invalid", lookup);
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
  let reads = 0;
  const cancel = vi.fn(() => gate.promise);
  const { batch, start, paths } = fixture((path, response) => {
    if (path !== postPath || ++posts > 8) return response;
    return new Response(
      new ReadableStream(
        {
          pull() {
            if (++reads === 8) entered.resolve();
            return gate.promise;
          },
          cancel,
        },
        { highWaterMark: 0 },
      ),
    );
  });
  const first = batch();
  await entered.promise;
  try {
    for (const call of first) call.stop.abort();
    await Promise.all(first.map(({ result }) => expect(result).resolves.toMatchObject(uncertain)));
    // Drain the aborted read's rejection continuations while stream cancellation stays pending.
    await setImmediate();
    expect(cancel).toHaveBeenCalledTimes(8);
    const next = start();
    await setImmediate();
    next.stop.abort();
    await expect(next.result).resolves.toMatchObject(unavailable);
    expect(paths.filter((path) => path === identityPath)).toHaveLength(8);
  } finally {
    gate.resolve();
    await setImmediate();
  }
  expect(posts).toBe(8);
  await expect(start().result).resolves.toMatchObject({ ok: true });
  expect(posts).toBe(9);
});

it.each(["parent cancellation", "elapsed deadline before timer dispatch"])(
  "does not submit a successfully sealed query after %s",
  async (condition) => {
    const gate = deferred<void>();
    const entered = deferred<void>();
    const encrypt = crypto.subtle.encrypt.bind(crypto.subtle);
    vi.spyOn(crypto.subtle, "encrypt").mockImplementation(async (...args) => {
      const encrypted = await encrypt(...args);
      if (typeof args[0] === "object" && args[0].name === "AES-GCM") {
        entered.resolve();
        await gate.promise;
      }
      return encrypted;
    });
    const { start, paths } = fixture();
    const call = start();
    await entered.promise;
    try {
      if (condition === "parent cancellation") {
        call.stop.abort();
        await expect(call.result).resolves.toMatchObject(unavailable);
      } else {
        vi.spyOn(performance, "now").mockReturnValue(performance.now() + 8_000);
      }
    } finally {
      gate.resolve();
      await setImmediate();
    }
    await expect(call.result).resolves.toMatchObject(unavailable);
    expect(paths).toEqual([identityPath, discoveryPath]);
  },
);

it.each(["HTTP 421", "forced second dispatch"])(
  "sends only one sealed POST on %s",
  async (mode) => {
    const paths: string[] = [];
    if (mode === "forced second dispatch") {
      const fetch = undiciTransport.dispatcherFetch;
      vi.spyOn(undiciTransport, "dispatcherFetch").mockImplementation(async (input, init) => {
        const response = await fetch(input, init);
        if (init?.method !== "POST") return response;
        await response.arrayBuffer();
        // Drive the same per-request dispatcher twice, without a second SDK call or discovery.
        return fetch(input, init);
      });
    }
    const server = createServer((request, reply) => {
      const path = request.url ?? "";
      paths.push(path);
      request.resume();
      reply.setHeader("content-type", "application/json");
      if (path === identityPath) {
        reply.end(JSON.stringify(identity));
      } else if (path === discoveryPath) {
        reply.end(
          JSON.stringify({
            contract: "semantic-recall-sealed-v1",
            ready: true,
            public_key: publicKey,
          }),
        );
      } else {
        // The peer has already received the entire POST, including the sealed envelope.
        request.on("end", () => reply.writeHead(mode === "HTTP 421" ? 421 : 200).end("{}"));
      }
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("expected an IP socket");
    const { start, identity } = providerFixture(`http://127.0.0.1:${address.port}`);
    try {
      const result = await start().result;
      expect(paths).toEqual([identityPath, discoveryPath, postPath]);
      expect(result).toMatchObject(uncertain);
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  },
);

it("awaits the real HTTP dispatcher's cleanup before reusing admission", async () => {
  const gate = deferred<void>();
  const entered = deferred<void>();
  let closes = 0;
  let requests = 0;
  const originalClose = Agent.prototype.close;
  const close = vi.spyOn(Agent.prototype, "close");
  Reflect.apply(close.mockImplementation, close, [
    async function (this: Agent) {
      await new Promise<void>((resolve, reject) => {
        Reflect.apply(originalClose, this, [
          (error?: Error) => (error ? reject(error) : resolve()),
        ]);
      });
      if (++closes === 8) entered.resolve();
      await gate.promise;
    },
  ]);
  const server = createServer((_request, reply) => {
    requests += 1;
    reply.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(identity));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("expected an IP socket");
  const { start, batch, identity } = providerFixture(`http://127.0.0.1:${address.port}`);
  const first = batch();
  try {
    await entered.promise;
    for (const call of first) call.stop.abort();
    await Promise.all(
      first.map(({ result }) => expect(result).resolves.toMatchObject(unavailable)),
    );
    await expect(start().result).resolves.toMatchObject(unavailable);
    expect(requests).toBe(8);
    gate.resolve();
    await setImmediate();
    await expect(start().result).resolves.toMatchObject({ ok: false });
    expect(requests).toBe(10); // A fresh identity and discovery, but no valid capability or POST.
  } finally {
    gate.resolve();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

it("blocks the same durable save at the second dispatch boundary", async () => {
  const transport = undiciTransport.dispatcherFetch;
  const secondDispatch = vi.fn();
  vi.spyOn(undiciTransport, "dispatcherFetch").mockImplementation(async (input, init) => {
    const response = await transport(input, init);
    if (init?.method !== "POST") return response;
    await response.arrayBuffer();
    secondDispatch();
    return transport(input, init);
  });
  const paths: string[] = [];
  const server = createServer((request, reply) => {
    paths.push(request.url ?? "");
    if (request.url === identityPath) {
      reply.setHeader("content-type", "application/json");
      reply.end(JSON.stringify(identity));
      return;
    }
    request.on("end", () => reply.writeHead(200).end("{}"));
    request.resume();
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("expected an IP socket");
  const baseUrl = `http://127.0.0.1:${address.port}`;
  const { identity } = providerFixture(baseUrl);
  const provider = new EngramMemoryProvider({
    baseUrl,
    apiKey: "eng_fixture_secret",
    trust: "private",
    bindingTenant: identity.tenant_id,
    bindingPrincipal: identity.principal_id,
  });
  try {
    const result = await provider.save(
      {
        content: "Approved synthetic memory",
        botId: randomUUID(),
        scope: "isolated",
        source: { kind: "durable" },
      },
      {
        signal: new AbortController().signal,
        operationId: randomUUID(),
        traceId: randomUUID(),
        spaceId: randomUUID(),
        userId: randomUUID(),
      },
    );
    expect(paths, JSON.stringify(result)).toEqual([identityPath, "/v1/remember"]);
    expect(secondDispatch).toHaveBeenCalledOnce();
    expect(result).toMatchObject(uncertain);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
