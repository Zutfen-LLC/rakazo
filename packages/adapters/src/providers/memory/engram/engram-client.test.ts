import { generateKeyPairSync, randomUUID } from "node:crypto";
import { deferred } from "@rakazo/core/test-async";
import { afterEach, describe, expect, it, vi } from "vitest";
import { engramSession, normalizeOrigin } from "./engram-client.js";
import { EngramMemoryProvider } from "./engram-memory-provider.js";

const baseUrl = "http://127.0.0.1:1";
const apiKey = "eng_fixture_secret";
const canary = "Unretained canary: blue receipts ¬ □.";
const publicKey = generateKeyPairSync("rsa", {
  modulusLength: 2048,
  publicKeyEncoding: { type: "spki", format: "der" },
  privateKeyEncoding: { type: "pkcs8", format: "pem" },
}).publicKey.toString("base64");
const capability = () =>
  Response.json({ contract: "semantic-recall-sealed-v1", ready: true, public_key: publicKey });
const packet = () =>
  Response.json({
    recall_log_id: randomUUID(),
    receipt_status: "disabled",
    receipt_id: null,
    working_set: "",
    item_count: 0,
    byte_count: 0,
    omitted_count: 0,
    items: [],
  });

function session(
  handler: (path: string, init: RequestInit) => Response | Promise<Response>,
  signal?: AbortSignal,
) {
  vi.stubEnv("SEMANTIC_MEMORY_TRUSTED_ORIGINS", baseUrl);
  const calls: string[] = [];
  const fetch = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
    if (!(typeof url === "string") || !init) throw new Error("unexpected fixture request");
    expect(new URL(url).origin).toBe(baseUrl);
    const path = new URL(url).pathname;
    calls.push(path);
    expect(init.redirect).toBe("error");
    expect(new Headers(init.headers).get("authorization")).toBe(`Bearer ${apiKey}`);
    expect(url).not.toContain(canary);
    return handler(path, init);
  });
  return {
    client: engramSession({ baseUrl, apiKey, pin: { trust: "private" }, fetch, signal }),
    calls,
    fetch,
  };
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe("native sealed SDK transport", () => {
  it("discovers for each call and never places the conversation query outside the sealed envelope", async () => {
    const bodies: unknown[] = [];
    const { client, calls } = session((path, init) => {
      if (path.endsWith("privacy-capability")) {
        expect(init.body).toBeUndefined();
        return capability();
      }
      expect(path).toBe("/v1/recall/privacy/v1");
      expect(new Headers(init.headers).get("x-engram-recall-privacy")).toBe(
        "semantic-recall-sealed-v1",
      );
      expect(String(init.body)).not.toContain(canary);
      const body = JSON.parse(String(init.body));
      expect(Object.keys(body).sort()).toEqual(["ciphertext", "nonce", "wrapped_key"]);
      bodies.push(body);
      return packet();
    });
    await expect(client.recall(canary, { item_budget: 5 })).resolves.toMatchObject({
      receipt_status: "disabled",
    });
    await client.recall(canary, { item_budget: 5 });
    expect(calls).toEqual([
      "/v1/recall/privacy-capability",
      "/v1/recall/privacy/v1",
      "/v1/recall/privacy-capability",
      "/v1/recall/privacy/v1",
    ]);
    expect(bodies[0]).not.toEqual(bodies[1]);
  });

  it.each([
    [404, "unsupported"],
    [401, "denied"],
    [503, "unavailable"],
    [302, "unavailable"],
  ] as const)("never sends a query after discovery returns HTTP %s", async (status, kind) => {
    const { client, calls } = session(() => new Response(null, { status }));
    await expect(client.recall(canary, {})).rejects.toMatchObject({ kind });
    expect(calls).toEqual(["/v1/recall/privacy-capability"]);
  });

  it("does not replay an admitted POST whose response was lost", async () => {
    const { client, calls } = session((path) => {
      if (path.endsWith("privacy-capability")) return capability();
      throw new Error(canary);
    });
    await expect(client.recall(canary, {})).rejects.toMatchObject({
      kind: "uncertain",
      message: "The provider outcome is unknown. The request was not retried.",
    });
    expect(calls).toEqual(["/v1/recall/privacy-capability", "/v1/recall/privacy/v1"]);
  });

  it("classifies a sealed-request refusal without echoing a provider error body", async () => {
    const { client, calls } = session((path) =>
      path.endsWith("privacy-capability")
        ? capability()
        : Response.json({ detail: canary }, { status: 422 }),
    );
    await expect(client.recall(canary, {})).rejects.toMatchObject({
      kind: "invalid",
      message: "The service refused an invalid request or stale worker key.",
    });
    expect(calls).toHaveLength(2);
  });

  it("refuses unsafe and no-longer-approved origins before sending credentials", async () => {
    expect(() => normalizeOrigin("http://memory.example.test")).toThrow();
    expect(() => normalizeOrigin("https://user@memory.example.test")).toThrow();
    expect(() => normalizeOrigin("https://memory.example.test/service")).toThrow();
    const { client, fetch } = session(() => packet());
    vi.stubEnv("SEMANTIC_MEMORY_TRUSTED_ORIGINS", "");
    await expect(client.identity()).rejects.toMatchObject({ kind: "denied" });
    expect(fetch).not.toHaveBeenCalled();
  });
});

it.each([false, true])(
  "settles caller cancellation at the submission boundary (%s)",
  async (posted) => {
    const stop = new AbortController();
    const arrived = deferred<void>();
    const release = deferred<Response>();
    const { client, calls } = session((path) => {
      if (posted && path.endsWith("privacy-capability")) return capability();
      arrived.resolve();
      return release.promise;
    }, stop.signal);
    const pending = client.recall(canary, {});
    await arrived.promise;
    stop.abort();
    try {
      await expect(pending).rejects.toMatchObject({ kind: posted ? "uncertain" : "unavailable" });
    } finally {
      release.resolve(posted ? packet() : capability());
      await pending.catch(() => undefined);
    }
    expect(calls.filter((path) => path.endsWith("/privacy/v1"))).toHaveLength(posted ? 1 : 0);
  },
  1000,
);

it("caps concurrent admitted recalls without queuing and releases admission", async () => {
  const tenant = randomUUID();
  const principal = randomUUID();
  const hold = deferred<void>();
  const admitted = deferred<void>();
  const posts: string[] = [];
  let starts = 0;
  vi.stubEnv("SEMANTIC_MEMORY_TRUSTED_ORIGINS", baseUrl);
  vi.stubEnv("MCP_ALLOW_PRIVATE_ENDPOINT", "true");
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string) => {
      const path = new URL(url).pathname;
      if (path === "/whoami") {
        if (++starts === 8) admitted.resolve();
        await hold.promise;
        return Response.json({
          tenant_id: tenant,
          principal_id: principal,
          principal_type: "agent",
          api_key_id: randomUUID(),
          scopes: ["read", "write"],
        });
      }
      if (path.endsWith("privacy-capability")) return capability();
      posts.push(path);
      return packet();
    }),
  );
  const recall = () =>
    new EngramMemoryProvider({
      baseUrl,
      apiKey,
      trust: "private",
      bindingTenant: tenant,
      bindingPrincipal: principal,
    }).recall(
      { query: canary, scope: "isolated", limit: 1, botId: randomUUID() },
      {
        signal: new AbortController().signal,
        operationId: randomUUID(),
        traceId: randomUUID(),
        spaceId: randomUUID(),
        userId: randomUUID(),
      },
    );
  const first = Array.from({ length: 8 }, recall);
  await admitted.promise;
  const overflow = recall();
  hold.resolve();
  expect(await overflow).toMatchObject({ ok: false, failureKind: "unavailable" });
  expect((await Promise.all(first)).every((result) => result.ok)).toBe(true);
  expect(posts).toHaveLength(8);
  expect((await recall()).ok).toBe(true);
  expect(posts).toHaveLength(9);
});

it("propagates one deadline through identity, capability and a slow POST body", async () => {
  const tenant = randomUUID();
  const principal = randomUUID();
  const stop = new AbortController();
  const readStarted = deferred<void>();
  const signals: Array<AbortSignal | null | undefined> = [];
  const paths: string[] = [];
  const cancelled = vi.fn();
  vi.stubEnv("SEMANTIC_MEMORY_TRUSTED_ORIGINS", baseUrl);
  vi.stubEnv("MCP_ALLOW_PRIVATE_ENDPOINT", "true");
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init: RequestInit) => {
      signals.push(init.signal);
      const path = new URL(url).pathname;
      paths.push(path);
      if (path === "/whoami")
        return Response.json({
          tenant_id: tenant,
          principal_id: principal,
          principal_type: "agent",
          api_key_id: randomUUID(),
          scopes: ["read", "write"],
        });
      if (path.endsWith("privacy-capability")) return capability();
      return new Response(
        new ReadableStream({ pull: () => readStarted.resolve(), cancel: cancelled }),
      );
    }),
  );
  const pending = new EngramMemoryProvider({
    baseUrl,
    apiKey,
    trust: "private",
    bindingTenant: tenant,
    bindingPrincipal: principal,
  }).recall(
    { query: canary, scope: "isolated", limit: 1, botId: randomUUID() },
    {
      signal: stop.signal,
      operationId: randomUUID(),
      traceId: randomUUID(),
      spaceId: randomUUID(),
      userId: randomUUID(),
    },
  );
  await readStarted.promise;
  stop.abort(new DOMException("Synthetic deadline expired", "TimeoutError"));
  expect(await pending).toMatchObject({ ok: false, failureKind: "uncertain" });
  expect(paths).toEqual(["/whoami", "/v1/recall/privacy-capability", "/v1/recall/privacy/v1"]);
  expect(signals[0]?.aborted).toBe(true);
  expect(signals.every((signal) => signal === signals[0])).toBe(true);
  expect(cancelled).toHaveBeenCalledTimes(1);
});
