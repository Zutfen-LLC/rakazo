import { createPublicKey } from "node:crypto";
import {
  cancelResponseBody,
  cancelResponseBodyAndWait,
  deadlineSignal,
  readResponseWithin,
  requestDeadline,
  withAbort,
} from "@rakazo/core";
import { z } from "zod";
import type {
  LocalServicePin,
  LocalServiceTrust,
} from "../../../network/local-service-endpoint.js";
import {
  fetchLocalService,
  parseServiceBaseUrl,
  pinLocalServiceHost,
  withLocalServiceResponse,
} from "../../../network/local-service-endpoint.js";
import type { PrivacyRecallOptions } from "./sdk/client.js";

const CONTRACT = "semantic-recall-sealed-v1";
const CAPABILITY = "/v1/recall/privacy-capability";
const RECALL = "/v1/recall/privacy/v1";
const REMEMBER = "/v1/remember";
const WHOAMI = "/whoami";
const LOOPS = new Set(["127.0.0.1", "[::1]"]);
const REQUEST_TIMEOUT = 8_000;

export function sealedRecallDeadline(parent: AbortSignal) {
  const expires = performance.now() + REQUEST_TIMEOUT;
  const { signal, dispose } = requestDeadline(REQUEST_TIMEOUT, "Sealed recall expired.", parent);
  let submitted = false;
  // A timer callback can be delayed by a busy JS event loop. The check at the
  // submission and delivery boundaries must still honor elapsed wall time.
  return {
    signal,
    dispose,
    expired: () => signal.aborted || performance.now() >= expires,
    markSubmitted: () => {
      submitted = true;
    },
    failure: () => new EngramFailure(submitted ? "uncertain" : "unavailable"),
  };
}

export type SealedRecallDeadline = ReturnType<typeof sealedRecallDeadline>;
const RESPONSE_LIMIT = 256 * 1024;

type FailureKind = "unsupported" | "unavailable" | "denied" | "invalid" | "uncertain";
const errors: Record<FailureKind, string> = {
  unsupported: "The service does not support sealed memory recall.",
  unavailable: "The memory service is unavailable.",
  denied: "The memory service refused authorization.",
  invalid: "The service refused an invalid request or stale worker key.",
  uncertain: "The provider outcome is unknown. The request was not retried.",
};
export class EngramFailure extends Error {
  constructor(readonly kind: FailureKind) {
    super(errors[kind]);
  }
}

export function normalizeOrigin(value: string): string {
  const url = parseServiceBaseUrl(value.trim());
  if (url.pathname !== "/" || (url.protocol !== "https:" && !LOOPS.has(url.hostname))) {
    throw new EngramFailure("invalid");
  }
  return url.origin;
}

function requireOrigin(origin: string) {
  const approved = (process.env.SEMANTIC_MEMORY_TRUSTED_ORIGINS ?? "").split(",");
  if (!approved.some((entry) => entry.trim() === origin)) throw new EngramFailure("denied");
}

export async function pinEngramOrigin(
  baseUrl: string,
  options: {
    allowPrivateEndpoint: boolean;
    trust?: LocalServiceTrust;
    signal?: AbortSignal;
    awaitLookup?: boolean;
    resolveHostname?: import("../../../network/network-address.js").ResolveHostname;
  },
) {
  requireOrigin(baseUrl);
  return pinLocalServiceHost(baseUrl, options);
}

export function validateEngramKey(value: string | undefined): string {
  const key = value?.trim() ?? "";
  if (key.length < 8 || key.length > 512 || !/^[\x21-\x7e]+$/.test(key))
    throw new EngramFailure("invalid");
  return key;
}

const identitySchema = z.object({
  principal_id: z.uuid(),
  tenant_id: z.uuid(),
  principal_type: z.literal("agent"),
  api_key_id: z.uuid(),
  scopes: z
    .array(z.string())
    .refine((s) => s.length === 2 && s.includes("read") && s.includes("write")),
});
const discoverySchema = z.strictObject({
  contract: z.literal(CONTRACT),
  ready: z.literal(true),
  public_key: z.string().max(424),
});

function outcome(status: number | undefined, posted: boolean): FailureKind {
  if (status === 401 || status === 403) return "denied";
  if (status === 400 || status === 412 || status === 413 || status === 415 || status === 422)
    return "invalid";
  if (status === 404 || status === 405) return "unsupported";
  if (posted && (status === undefined || (status >= 200 && status < 400) || status >= 500))
    return "uncertain";
  return "unavailable";
}

/** Fixed-path, same-origin transport for the pinned SDK. No error bodies escape this boundary. */
export function engramSession({
  baseUrl,
  apiKey,
  pin,
  signal: parent,
  fetch: transport,
  recallDeadline,
}: {
  baseUrl: string;
  apiKey: string;
  pin: LocalServicePin;
  signal?: AbortSignal;
  fetch?: typeof fetch;
  recallDeadline?: SealedRecallDeadline;
}) {
  const origin = normalizeOrigin(baseUrl);
  const deadline = recallDeadline?.signal ?? deadlineSignal(REQUEST_TIMEOUT, parent);
  const expired = () => recallDeadline?.expired() ?? deadline.aborted;
  let status: number | undefined;
  let posted = false;
  let recalling = false;
  const safeFetch = async (input: string, init: RequestInit = {}): Promise<Response> => {
    requireOrigin(origin);
    const target = new URL(input);
    const path = target.pathname;
    const method = init.method ?? "GET";
    const supported =
      method === "GET"
        ? path === CAPABILITY || path === WHOAMI
        : method === "POST" && (path === RECALL || path === REMEMBER);
    if (
      !supported ||
      target.origin !== origin ||
      target.search ||
      target.hash ||
      target.username ||
      target.password
    )
      throw new EngramFailure("denied");
    const recallExchange = recalling || recallDeadline !== undefined;
    const signal =
      !recallExchange && init.signal ? AbortSignal.any([deadline, init.signal]) : deadline;
    if (recallExchange && expired()) throw new EngramFailure("unavailable");
    signal.throwIfAborted();
    const headers = new Headers(init.headers);
    headers.set("cache-control", "no-store");
    status = undefined;
    const connection = { baseUrl: origin, ...pin, fetch: transport };
    const request: RequestInit = {
      ...init,
      headers,
      signal,
      redirect: "error",
      credentials: "omit",
    };
    const discard = async (response: Response) => {
      if (recallExchange) await cancelResponseBodyAndWait(response);
      else cancelResponseBody(response);
    };
    const consume = async (response: Response) => {
      if (recallExchange && expired()) {
        await discard(response);
        throw new EngramFailure(posted ? "uncertain" : "unavailable");
      }
      status = response.status;
      if (response.redirected || (response.url && response.url !== input)) {
        await discard(response);
        throw new EngramFailure(posted ? "uncertain" : "invalid");
      }
      if (status !== 200 && !(path === REMEMBER && status === 201)) {
        await discard(response);
        // The SDK needs the status, not server or intermediary diagnostics.
        return new Response(null, { status });
      }
      const bytes = await readResponseWithin(response, {
        maxBytes: RESPONSE_LIMIT,
        signal,
        awaitCancellation: recallExchange,
        tooLargeMessage: "Memory service response is too large.",
      });
      return new Response(new Uint8Array(bytes), { status });
    };
    if (!recallExchange && method !== "POST") {
      return consume(await fetchLocalService(connection, input, request));
    }
    return withLocalServiceResponse(
      connection,
      input,
      request,
      () => {
        if (expired() || posted) throw new EngramFailure("unavailable");
        if (method === "POST") {
          posted = true;
          recallDeadline?.markSubmitted();
        }
      },
      consume,
    );
  };
  let sdk: Promise<import("./sdk/client.js").EngramClient> | undefined;
  const client = () =>
    (sdk ??= import("./sdk/client.js").then(
      ({ EngramClient }) =>
        new EngramClient(origin, apiKey, { fetchImpl: safeFetch, timeoutMillis: REQUEST_TIMEOUT }),
    ));
  return {
    async identity() {
      try {
        const identity = identitySchema.safeParse(await (await client()).whoami());
        if (!identity.success) throw new EngramFailure("denied");
        return identity.data;
      } catch (error) {
        throw error instanceof EngramFailure ? error : new EngramFailure(outcome(status, false));
      }
    },
    async checkCapability() {
      try {
        const response = await safeFetch(origin + CAPABILITY, {
          headers: { authorization: `Bearer ${apiKey}`, accept: "application/json" },
        });
        if (response.status !== 200) throw new EngramFailure(outcome(response.status, false));
        const capability = discoverySchema.safeParse(await response.json());
        if (!capability.success) throw new EngramFailure("unsupported");
        const der = Buffer.from(capability.data.public_key, "base64");
        if (der.toString("base64") !== capability.data.public_key)
          throw new EngramFailure("invalid");
        const key = createPublicKey({ key: der, type: "spki", format: "der" });
        if (
          key.asymmetricKeyType !== "rsa" ||
          key.asymmetricKeyDetails?.modulusLength !== 2048 ||
          key.asymmetricKeyDetails.publicExponent !== 65537n
        )
          throw new EngramFailure("invalid");
      } catch (error) {
        throw error instanceof EngramFailure ? error : new EngramFailure("unavailable");
      }
    },
    async recall(query: string, options: PrivacyRecallOptions) {
      if (recalling || expired()) throw new EngramFailure("unavailable");
      recalling = true;
      posted = false;
      status = undefined;
      const operation = (async () => {
        try {
          const result = await (await client()).privacyRecall(query, options);
          if (expired()) throw new EngramFailure("uncertain");
          return result;
        } catch {
          if (expired()) throw new EngramFailure(posted ? "uncertain" : "unavailable");
          throw new EngramFailure(status === 200 && !posted ? "invalid" : outcome(status, posted));
        } finally {
          recalling = false;
        }
      })();
      // Provider recalls already have an outer caller race; expose real settlement to that owner.
      if (recallDeadline) return operation;
      return withAbort(operation, deadline).catch((error: unknown) => {
        if (expired()) throw new EngramFailure(posted ? "uncertain" : "unavailable");
        throw error;
      });
    },
    async remember(
      content: string,
      options: Parameters<Awaited<ReturnType<typeof client>>["remember"]>[1],
    ) {
      posted = false;
      status = undefined;
      try {
        return await (await client()).remember(content, options);
      } catch {
        throw new EngramFailure(status === 404 ? "denied" : outcome(status, posted));
      }
    },
  };
}
