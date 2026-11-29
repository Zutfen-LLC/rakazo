import { generateKeyPairSync, randomUUID } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { engramSession, normalizeOrigin } from "./engram-client.js";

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

function session(handler: (path: string, init: RequestInit) => Response | Promise<Response>) {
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
    client: engramSession({ baseUrl, apiKey, pin: { trust: "private" }, fetch }),
    calls,
    fetch,
  };
}

afterEach(() => vi.unstubAllEnvs());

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
