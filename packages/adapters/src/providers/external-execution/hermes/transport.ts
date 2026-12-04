import { deadlineSignal, withAbort } from "@rakazo/core";
import { bestEffort } from "@rakazo/logging";
import { ObserverDisconnected } from "../../../external-execution/errors.js";

export type NativeStatus = {
  run_id?: unknown;
  status?: unknown;
  output?: unknown;
  result?: unknown;
  error?: unknown;
  runtime?: { provider?: unknown; model?: unknown; route_source?: unknown };
};
export const nativeIdValid = (value: unknown): value is string =>
  typeof value === "string" && /^run_[a-f0-9]{32}$/.test(value);

export function redactedText(value: unknown, credential: string, max: number): string {
  if (typeof value !== "string") return "";
  let text = value;
  for (const secret of [
    credential,
    encodeURIComponent(credential),
    Buffer.from(credential).toString("base64"),
  ])
    text = text.split(secret).join("[redacted]");
  text = Array.from(text, (character) =>
    character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127 ? " " : character,
  ).join("");
  let bytes = 0;
  let result = "";
  for (const character of text) {
    bytes += Buffer.byteLength(character, "utf8");
    if (bytes > max) break;
    result += character;
  }
  return result;
}

export function nativeTransport(options: {
  baseUrl: string;
  fetch?: typeof fetch;
  requestTimeoutMs?: number;
  maxResponseBytes?: number;
}) {
  let base: URL;
  try {
    base = new URL(options.baseUrl);
  } catch {
    throw new Error("Invalid native endpoint");
  }
  if (
    base.username ||
    base.password ||
    base.search ||
    base.hash ||
    !(
      base.protocol === "https:" ||
      (base.protocol === "http:" && ["127.0.0.1", "localhost", "[::1]"].includes(base.hostname))
    )
  )
    throw new Error("Native endpoint must use HTTPS or loopback without embedded credentials");
  const maxBytes = options.maxResponseBytes ?? 65_536;
  const timeoutMs = options.requestTimeoutMs ?? 10_000;
  if (
    !Number.isInteger(maxBytes) ||
    maxBytes < 256 ||
    maxBytes > 1_048_576 ||
    !Number.isInteger(timeoutMs) ||
    timeoutMs < 1 ||
    timeoutMs > 30_000
  )
    throw new Error("Invalid native transport limits");
  const fetcher = options.fetch ?? fetch;

  async function read(response: Response, signal: AbortSignal, snapshot: boolean) {
    const declared = response.headers.get("content-length");
    if (!snapshot && declared && Number(declared) > maxBytes) {
      if (response.body)
        void bestEffort("cancel oversized native response", response.body.cancel());
      throw new ObserverDisconnected("Native response exceeded configured bound");
    }
    if (!response.body) return "";
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let size = 0;
    try {
      while (true) {
        const { done, value } = await withAbort(reader.read(), signal);
        if (done) break;
        size += value.byteLength;
        if (size > maxBytes) {
          if (snapshot) break;
          throw new ObserverDisconnected("Native response exceeded configured bound");
        }
        chunks.push(value);
        // A snapshot takes only the available bounded replay. It never waits for run completion.
        if (snapshot && Buffer.concat(chunks).includes(Buffer.from("\n\n")) && size >= 4096) break;
      }
    } catch (error) {
      if (!snapshot || !signal.aborted) throw error;
    } finally {
      void bestEffort("close native response reader", reader.cancel());
      reader.releaseLock();
    }
    return Buffer.concat(chunks).toString("utf8");
  }
  return async (
    path: string,
    credential: string,
    init: RequestInit,
    parent: AbortSignal,
    snapshot = false,
  ) => {
    const signal = deadlineSignal(snapshot ? Math.min(timeoutMs, 250) : timeoutMs, parent);
    try {
      signal.throwIfAborted();
      const response = await withAbort(
        fetcher(new URL(path, base), {
          ...init,
          signal,
          redirect: "error",
          headers: {
            Authorization: `Bearer ${credential}`,
            Accept: snapshot ? "text/event-stream" : "application/json",
            ...init.headers,
          },
        }),
        signal,
      );
      const text = await read(response, signal, snapshot);
      if (parent.aborted) parent.throwIfAborted();
      if (snapshot) return { response, text, body: {} as NativeStatus };
      const parsed: unknown = JSON.parse(text);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed))
        throw new ObserverDisconnected("Native response shape was invalid");
      return { response, text: "", body: parsed as NativeStatus };
    } catch {
      if (parent.aborted) parent.throwIfAborted();
      throw new ObserverDisconnected("Native endpoint response unavailable");
    }
  };
}
