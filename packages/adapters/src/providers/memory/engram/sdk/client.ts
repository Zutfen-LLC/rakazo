// EngramClient — a thin, typed, zero-dependency async client over the
// Engram REST memory plane. Parity contract with the Python SDK
// (sdk/engram-client/engram_client/client.py):
//
// * Bearer-token auth via the `authorization` header only; the tenant is
//   always derived server-side from the credential, never sent by the client.
// * Structured error mapping purely by status code (see errors.ts); the
//   `detail` payload passes through untouched. Non-JSON *error* bodies
//   surface as raw text detail; non-JSON *successful* bodies are a protocol
//   violation and throw EngramProtocolError (parity with the Python SDK's
//   `resp.json()`), never a string masquerading as the typed result.
// * Request bodies omit unset optional fields (the JSON encoding of
//   `exclude_none`); field names keep the wire spelling.
// * Single attempt per call, default 30 s timeout, no automatic retries and
//   no streaming: the supported endpoints are plain request/response JSON.
//   Safe idempotent retry behavior comes from the server contract (remember
//   dedup returns `status: "deduped"`; feedback 429 carries `Retry-After`).
// * No logging of any kind — in particular the API key never reaches logs,
//   errors, or exception messages.

import { parseRetryAfter } from "@rakazo/core";
import type {
  ConflictResolution,
  ConflictResolutionResponse,
  FeedbackRequest,
  FeedbackResponse,
  ItemMetadataPatchRequest,
  PrivacyRecallEnvelope,
  PrivacyRecallRequest,
  PrivacyRecallResponse,
  RecallRequest,
  RecallResponse,
  RememberRequest,
  RememberResponse,
  ReviewChangeRequest,
  ReviewQueueQueryParams,
  SearchRequest,
  SearchResponse,
  VerifyRequest,
} from "./contract.gen.js";
import { OPERATIONS } from "./contract.gen.js";
import { EngramProtocolError, errorForResponse } from "./errors.js";
import type { ItemPatchResponse, ReviewMutationResponse, WhoAmIResponse } from "./types.js";

/** Injectable fetch implementation (tests substitute a recorder). */
export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

export type PrivacyRecallOptions = Omit<PrivacyRecallRequest, "query">;

const PRIVACY_CONTRACT = "semantic-recall-sealed-v1";
const UUID_FORMAT = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export interface EngramClientOptions {
  /** Per-request timeout in milliseconds (default 30 000, like the Python SDK). */
  timeoutMillis?: number;
  fetchImpl: FetchLike;
}

function retryAfterSeconds(header: string | null) {
  const milliseconds = parseRetryAfter(header);
  return milliseconds === undefined ? null : Math.ceil(milliseconds / 1000);
}

const DEFAULT_TIMEOUT_MILLIS = 30_000;

type OperationName = keyof typeof OPERATIONS;

interface RequestInitOptions {
  pathParams?: Record<string, string>;
  query?: Record<string, unknown>;
  body?: unknown;
}

/** Omit `undefined`/`null` valued keys, matching the server's `exclude_none` wire form. */
function pruneNullish<T extends Record<string, unknown>>(value: T): T {
  const out: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value)) {
    if (item !== undefined && item !== null) {
      out[key] = item;
    }
  }
  return out as T;
}

/**
 * Thin typed client for the Engram memory service.
 *
 * ```ts
 * const client = new EngramClient(origin, apiKey, { fetchImpl: transport });
 * const me = await client.whoami();
 * const written = await client.remember("Deploy gate requires two approvals");
 * const packet = await client.recall({ mode: "startup" });
 * ```
 */
export class EngramClient {
  private readonly baseUrl: string;
  private readonly headers: Record<string, string>;
  private readonly timeoutMillis: number;
  private readonly requestTransport: FetchLike;

  constructor(baseUrl: string, apiKey: string | null, options: EngramClientOptions) {
    this.baseUrl = baseUrl.replace(/\/+$/, "");
    this.timeoutMillis = options.timeoutMillis ?? DEFAULT_TIMEOUT_MILLIS;
    this.requestTransport = options.fetchImpl;
    this.headers = { accept: "application/json" };
    if (apiKey != null && apiKey !== "") {
      warnIfPlaintextHttp(this.baseUrl);
      this.headers.authorization = `Bearer ${apiKey}`;
    }
  }

  /** Resolved principal, tenant, scopes — the cheapest auth sanity check. */
  whoami(): Promise<WhoAmIResponse> {
    return this.request("whoami");
  }

  /**
   * Write a memory item with dedup, trust defaults, and supersession.
   *
   * Defaults mirror the server: `source_type: "manual"`, `importance: 0.5`,
   * `sensitivity: "normal"`. `metadata` is unsupported — omit it or pass an
   * empty object; the server rejects nonempty metadata with 422.
   * `visibility` omitted lets the server derive a safe default
   * (ENG-SCOPE-001): private without a workspace, workspace-shared with one.
   * Re-sending identical content is safe: the server answers
   * `status: "deduped"` instead of duplicating.
   */
  remember(
    content: string,
    options: Omit<RememberRequest, "content"> = {},
  ): Promise<RememberResponse> {
    const body = pruneNullish({
      content,
      kind: options.kind,
      wing: options.wing,
      room: options.room,
      workspace: options.workspace,
      visibility: options.visibility,
      source_type: options.source_type ?? "manual",
      source_session: options.source_session,
      metadata: options.metadata ?? {},
      subject_type: options.subject_type,
      subject_id: options.subject_id,
      subject_name: options.subject_name,
      importance: options.importance ?? 0.5,
      sensitivity: options.sensitivity ?? "normal",
      external_id: options.external_id,
      external_source: options.external_source,
      classification_run_id: options.classification_run_id,
      correlation_id: options.correlation_id,
      ingest_id: options.ingest_id,
    });
    return this.request("remember", { body });
  }

  /**
   * Recall a bounded working set. `mode` defaults to `"startup"`
   * (deterministic active memories); `"semantic"` is query-driven and may
   * include proposed items tagged with warnings. `recall_profile` resolves
   * to the safe tenant default when omitted.
   */
  recall(options: RecallRequest = {}): Promise<RecallResponse> {
    const body = pruneNullish({
      mode: options.mode ?? "startup",
      query: options.query,
      workspace: options.workspace,
      byte_budget: options.byte_budget,
      token_budget: options.token_budget,
      item_budget: options.item_budget,
      recall_profile: options.recall_profile,
    });
    return this.request("recall", { body });
  }

  /** Fresh discovery is mandatory; never sends this query to ordinary recall. */
  async privacyRecall(
    query: string,
    options: PrivacyRecallOptions = {},
  ): Promise<Omit<PrivacyRecallResponse, "items" | "pinned_omitted_count"> & { items: unknown[] }> {
    const origin = new URL(this.baseUrl);
    if (
      origin.username ||
      origin.password ||
      origin.search ||
      origin.hash ||
      (origin.protocol !== "https:" &&
        !(
          origin.protocol === "http:" &&
          ["localhost", "127.0.0.1", "[::1]"].includes(origin.hostname)
        ))
    ) {
      throw new EngramProtocolError("private recall capability unavailable");
    }
    const capability = await this.privateRecallExchange(OPERATIONS.privacyRecallCapability.path, {
      method: "GET",
    });
    if (
      !record(capability) ||
      Object.keys(capability).length !== 3 ||
      capability.contract !== PRIVACY_CONTRACT ||
      capability.ready !== true ||
      typeof capability.public_key !== "string"
    ) {
      throw new EngramProtocolError("private recall capability unavailable");
    }
    const { workspace, byte_budget, token_budget, item_budget, recall_profile } = options;
    let envelope: PrivacyRecallEnvelope;
    try {
      const encoded = capability.public_key;
      if (encoded.length > 424 || btoa(atob(encoded)) !== encoded) throw new Error();
      const der = Uint8Array.from(atob(encoded), (c) => c.charCodeAt(0));
      const publicKey = await crypto.subtle.importKey(
        "spki",
        der,
        { name: "RSA-OAEP", hash: "SHA-256" },
        false,
        ["encrypt"],
      );
      const params = publicKey.algorithm as typeof publicKey.algorithm & {
        modulusLength: number;
        publicExponent: Uint8Array;
      };
      if (params.modulusLength !== 2048 || params.publicExponent.join(",") !== "1,0,1")
        throw new Error();
      const secret = crypto.getRandomValues(new Uint8Array(32));
      const nonce = crypto.getRandomValues(new Uint8Array(12));
      const dataKey = await crypto.subtle.importKey("raw", secret, "AES-GCM", false, ["encrypt"]);
      const enc = new TextEncoder();
      const data = enc.encode(
        JSON.stringify(
          pruneNullish({
            query,
            workspace,
            byte_budget,
            token_budget,
            item_budget,
            recall_profile,
          }),
        ),
      );
      const wrapped = await crypto.subtle.encrypt({ name: "RSA-OAEP" }, publicKey, secret);
      const sealed = await crypto.subtle.encrypt(
        {
          name: "AES-GCM",
          iv: nonce,
          additionalData: enc.encode(PRIVACY_CONTRACT),
          tagLength: 128,
        },
        dataKey,
        data,
      );
      const b64 = (bytes: Uint8Array) =>
        btoa(Array.from(bytes, (n) => String.fromCharCode(n)).join(""));
      envelope = {
        wrapped_key: b64(new Uint8Array(wrapped)),
        nonce: b64(nonce),
        ciphertext: b64(new Uint8Array(sealed)),
      };
    } catch {
      throw new EngramProtocolError("private recall capability unavailable");
    }
    const result = await this.privateRecallExchange(OPERATIONS.privacyRecall.path, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "X-Engram-Recall-Privacy": PRIVACY_CONTRACT,
      },
      body: JSON.stringify(envelope),
    });
    if (
      !record(result) ||
      typeof result.recall_log_id !== "string" ||
      !UUID_FORMAT.test(result.recall_log_id) ||
      typeof result.working_set !== "string" ||
      typeof result.item_count !== "number" ||
      !Number.isSafeInteger(result.item_count) ||
      typeof result.byte_count !== "number" ||
      !Number.isSafeInteger(result.byte_count) ||
      typeof result.omitted_count !== "number" ||
      !Number.isSafeInteger(result.omitted_count) ||
      !Array.isArray(result.items) ||
      !(
        (result.receipt_status === "disabled" && result.receipt_id === null) ||
        (result.receipt_status === "recorded" &&
          typeof result.receipt_id === "string" &&
          UUID_FORMAT.test(result.receipt_id))
      )
    ) {
      throw new EngramProtocolError("private recall request failed");
    }
    return {
      recall_log_id: result.recall_log_id,
      working_set: result.working_set,
      item_count: result.item_count,
      byte_count: result.byte_count,
      omitted_count: result.omitted_count,
      items: result.items,
      receipt_status: result.receipt_status,
      receipt_id: result.receipt_id,
    };
  }

  private async privateRecallExchange(path: string, request: RequestInit): Promise<unknown> {
    const endpoint = new URL(this.baseUrl + path).href;
    try {
      const response = await this.requestTransport(endpoint, {
        ...request,
        headers: { ...this.headers, ...request.headers, "cache-control": "no-store" },
        redirect: "error",
        credentials: "omit",
        signal: AbortSignal.timeout(this.timeoutMillis),
      });
      if (
        response.status === 200 &&
        !response.redirected &&
        (!response.url || response.url === endpoint)
      ) {
        return await response.json();
      }
    } catch {
      // Privacy-specific errors never preserve request, response or cause data.
    }
    throw new EngramProtocolError(
      request.method === "GET"
        ? "private recall capability unavailable"
        : "private recall request failed",
    );
  }

  /** Search memories; `mode` defaults to `"hybrid"`, `limit` to 10 (1–100). */
  search(query: string, options: Omit<SearchRequest, "query"> = {}): Promise<SearchResponse> {
    const body = pruneNullish({
      query,
      mode: options.mode ?? "hybrid",
      limit: options.limit ?? 10,
      wing: options.wing,
      room: options.room,
      kind: options.kind,
    });
    return this.request("search", { body });
  }

  /**
   * Record or replace the caller's canonical verdict (`"useful"`/`"noise"`)
   * on an item. 201 = recorded, 200 = updated/unchanged. Exceeding the daily
   * limit answers 429 with `Retry-After` (exposed as
   * `error.retryAfterSeconds` on the thrown EngramClientError).
   */
  feedback(options: FeedbackRequest): Promise<FeedbackResponse> {
    const body = pruneNullish({ ...options });
    return this.request("feedback", { body });
  }

  /**
   * Items awaiting review (`review_status="proposed"`), newest first.
   * Requires the `review` scope. Entries are untyped dicts on the wire.
   * With no options the request carries no query at all: the server then
   * applies its own default limit (50), and the query-less GET is the only
   * request shape purpose-bound review.queue delegation credentials
   * (`engdr_`) authorize. Explicit options are forwarded verbatim for
   * ordinary API-key callers.
   */
  reviewQueue(options: ReviewQueueQueryParams = {}): Promise<Array<Record<string, unknown>>> {
    // request() drops undefined/null query values; no default is injected
    // here — an implicit `?limit=50` would be a delegation purpose mismatch
    // (engram/delegation_auth.py::review_purpose_from_request) that denies
    // the request and revokes the single-use credential.
    const query: Record<string, unknown> = { ...options };
    return this.request("reviewQueue", { query });
  }

  /**
   * Change an item's review status (activate, dispute, withdraw, reject…).
   * Mixed-purpose endpoint: collaborative transitions need only `write`,
   * privileged review decisions additionally need `review` — the server
   * answers 403 with the required scope when the caller's key lacks it, and
   * 409 for invalid transitions. `event` in the response is null on no-ops.
   */
  changeReviewStatus(
    itemId: string,
    options: ReviewChangeRequest,
  ): Promise<ReviewMutationResponse> {
    const body = pruneNullish({ ...options });
    return this.request("itemReviewChange", { pathParams: { item_id: itemId }, body });
  }

  /**
   * Mark an item human-verified. Requires the `review` scope and a
   * `user`/`admin` principal; verification never changes review_status.
   */
  verifyItem(itemId: string, options: VerifyRequest = {}): Promise<ReviewMutationResponse> {
    const body = pruneNullish({ ...options });
    return this.request("itemVerify", { pathParams: { item_id: itemId }, body });
  }

  /**
   * Correct item metadata (wing, room, visibility, importance, pinned) —
   * content is append-only and can only be replaced by supersession.
   */
  patchItem(itemId: string, options: ItemMetadataPatchRequest = {}): Promise<ItemPatchResponse> {
    const body = pruneNullish({ ...options });
    return this.request("itemPatch", { pathParams: { item_id: itemId }, body });
  }

  /**
   * Resolve a detected conflict on an item (accept/reject/merge the
   * counterpart). Requires the `review` scope.
   */
  resolveItemConflict(
    itemId: string,
    options: ConflictResolution,
  ): Promise<ConflictResolutionResponse> {
    const body = pruneNullish({ ...options });
    return this.request("itemConflictResolve", { pathParams: { item_id: itemId }, body });
  }

  // ---- internals -------------------------------------------------------

  private async request<T>(operation: OperationName, init: RequestInitOptions = {}): Promise<T> {
    const info = OPERATIONS[operation];
    let path: string = info.path;
    for (const [name, value] of Object.entries(init.pathParams ?? {})) {
      path = path.replace(`{${name}}`, encodeURIComponent(value));
    }
    const url = new URL(this.baseUrl + path);
    for (const [name, value] of Object.entries(init.query ?? {})) {
      if (value !== undefined && value !== null) {
        url.searchParams.set(name, String(value));
      }
    }

    const headers: Record<string, string> = { ...this.headers };
    let body: string | undefined;
    if (init.body !== undefined) {
      headers["content-type"] = "application/json";
      body = JSON.stringify(init.body);
    }

    // Node fetch has no default timeout; mirror the Python SDK's 30 s.
    // No supported endpoint redirects; `redirect: "error"` makes a stray
    // 3xx (misconfigured proxy) fail loudly instead of being followed —
    // and never re-sent with the bearer header attached.
    const response = await this.requestTransport(url.toString(), {
      method: info.method,
      headers,
      body,
      redirect: "error",
      signal: AbortSignal.timeout(this.timeoutMillis),
    });

    const text = await response.text();
    if (!response.ok) {
      // Error bodies may legitimately be non-JSON (proxies, gateways);
      // keep the raw text as the detail fallback.
      throw errorForResponse(
        response.status,
        parseJsonOrText(text),
        retryAfterSeconds(response.headers.get("retry-after")),
      );
    }
    try {
      return JSON.parse(text) as T;
    } catch {
      // Parity with the Python SDK's `resp.json()`: a successful exchange
      // with a non-JSON body is a protocol violation, never a string
      // masquerading as the typed result. The message is static — it never
      // echoes the body, headers, or URL, so it cannot leak the credential.
      throw new EngramProtocolError(
        `Engram returned a non-JSON body for a successful HTTP ${response.status} response`,
      );
    }
  }
}

/** Error-body parsing: JSON when parseable, otherwise the raw response text. */
function parseJsonOrText(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return text;
  }
}

function warnIfPlaintextHttp(baseUrl: string): void {
  let url: URL;
  try {
    url = new URL(baseUrl);
  } catch {
    return;
  }
  const loopback =
    url.hostname === "localhost" ||
    url.hostname === "127.0.0.1" ||
    url.hostname === "::1" ||
    url.hostname === "[::1]";
  if (url.protocol === "http:" && !loopback) {
    const message =
      `api_key sent over plaintext http to non-loopback host '${url.hostname}'; ` +
      "use https for production";
    if (typeof process !== "undefined" && typeof process.emitWarning === "function") {
      process.emitWarning(message);
    } else {
      // biome-ignore lint/suspicious/noConsole: vendored SDK warning for non-Node runtimes.
      console.warn(message);
    }
  }
}
