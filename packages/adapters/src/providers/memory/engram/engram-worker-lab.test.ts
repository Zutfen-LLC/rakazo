import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { engramSession } from "./engram-client.js";

const fixturePath = process.env.R02_DISPOSABLE_ENGRAM_FIXTURE;
const alternate = process.env.R02_LEDGER_OFF_ORIGIN;
const describeLab = fixturePath && alternate ? describe : describe.skip;
const CANARY = "r02-ingress-fault-conversation-¡⊡!";

function fixtureOrigin(input: string): string {
  const value = new URL(input);
  if (value.protocol !== "http:" || value.hostname !== "127.0.0.1" || value.origin !== input) {
    throw new Error("The fault test requires an explicit disposable loopback origin.");
  }
  return input;
}

describeLab("sealed recall against disposable Engram worker routing", () => {
  it.each(["normal", "wrong_worker", "lost_response", "timeout"] as const)(
    "handles %s without re-posting or sending the query outside the envelope",
    async (scenario) => {
      const fixture = z
        .object({ baseUrl: z.string(), apiKey: z.string() })
        .parse(JSON.parse(await readFile(fixturePath!, "utf8")));
      const upstream = fixtureOrigin(fixture.baseUrl);
      const other = fixtureOrigin(alternate!);
      expect(upstream).not.toBe(other);
      const calls: Array<{ path: string; status: number; sealed: boolean }> = [];
      const controller = new AbortController();
      const server = createServer(async (request, reply) => {
        const path = request.url;
        const isPost = request.method === "POST" && path === "/v1/recall/privacy/v1";
        if (!isPost && !(request.method === "GET" && path === "/v1/recall/privacy-capability")) {
          reply.writeHead(400).end();
          return;
        }
        try {
          const chunks: Buffer[] = [];
          for await (const chunk of request) chunks.push(Buffer.from(chunk));
          const body = Buffer.concat(chunks).toString("utf8");
          const destination = isPost && scenario === "wrong_worker" ? other : upstream;
          const next = await fetch(destination + path, {
            method: request.method,
            redirect: "error",
            headers: {
              authorization: request.headers.authorization ?? "",
              "content-type": "application/json",
              "x-engram-recall-privacy": String(request.headers["x-engram-recall-privacy"] ?? ""),
            },
            body: isPost ? body : undefined,
          });
          const text = await next.text();
          let sealed = !body;
          if (isPost)
            sealed =
              !body.includes(CANARY) &&
              Object.keys(JSON.parse(body)).sort().join(",") === "ciphertext,nonce,wrapped_key";
          calls.push({ path: path!, status: next.status, sealed });
          if (isPost && scenario === "lost_response") {
            reply.destroy();
            return;
          }
          if (isPost && scenario === "timeout") {
            controller.abort(
              new DOMException("Fixture deadline elapsed before delivery", "TimeoutError"),
            );
            return;
          }
          reply.writeHead(next.status, { "content-type": "application/json" }).end(text);
        } catch {
          reply.writeHead(502).end();
        }
      });
      await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(0, "127.0.0.1", resolve);
      });
      const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      vi.stubEnv("SEMANTIC_MEMORY_TRUSTED_ORIGINS", baseUrl);
      try {
        const client = engramSession({
          baseUrl,
          apiKey: fixture.apiKey,
          pin: { trust: "private" },
          signal: controller.signal,
        });
        const result = client.recall(CANARY, {
          item_budget: 3,
          byte_budget: 8_192,
          token_budget: 2_048,
        });
        if (scenario === "normal")
          await expect(result).resolves.toMatchObject({ receipt_status: "recorded" });
        else
          await expect(result).rejects.toMatchObject({
            kind: scenario === "wrong_worker" ? "invalid" : "uncertain",
          });
        expect(calls).toEqual([
          { path: "/v1/recall/privacy-capability", status: 200, sealed: true },
          {
            path: "/v1/recall/privacy/v1",
            status: scenario === "wrong_worker" ? 422 : 200,
            sealed: true,
          },
        ]);
      } finally {
        vi.unstubAllEnvs();
        server.closeAllConnections();
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    },
  );
});
