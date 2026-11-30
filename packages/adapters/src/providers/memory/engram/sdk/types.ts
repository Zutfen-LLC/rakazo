// Hand-maintained mirrors for endpoints the server declares with
// `response_model=None` (untyped dict responses — see the OpenAPI artifact).
// These follow the same doctrine as the Python SDK's standalone models
// (sdk/engram-client/engram_client/models.py): a thin copy of the wire shape,
// drift-checked by shared fixtures (tests/test_ts_sdk_fixture_parity.py).
// Everything the OpenAPI document DOES type lives in contract.gen.ts.

/** Effective memory profile bound to the caller's principal (from /whoami). */
export interface WhoAmIMemoryProfile {
  id: string;
  slug: string;
  active_revision_id: string;
  version: number;
}

/** Response of GET /whoami — the auth-sanity endpoint. */
export interface WhoAmIResponse {
  principal_id: string;
  principal_type: "agent" | "user" | "admin" | "system";
  tenant_id: string;
  scopes: string[];
  api_key_id: string | null;
  memory_profile: WhoAmIMemoryProfile | null;
}

/**
 * Envelope returned by the review/verify mutation endpoints
 * (POST /v1/items/{id}/review, POST /v1/items/{id}/verify).
 * `event` is null when the request was a no-op (same-state transition).
 * The server types the item row as an untyped dict; keep it opaque rather
 * than inventing a schema the contract does not define.
 */
export interface ReviewMutationResponse {
  item: Record<string, unknown>;
  event: Record<string, unknown> | null;
}

/**
 * Envelope returned by PATCH /v1/items/{id} (metadata correction).
 * Same as ReviewMutationResponse plus every event written by the patch
 * (one per changed field; empty when nothing changed).
 */
export interface ItemPatchResponse {
  item: Record<string, unknown>;
  event: Record<string, unknown> | null;
  events: Array<Record<string, unknown>>;
}

/**
 * Body of the feedback 429 response (daily verdict limit). Surfaced via
 * `EngramHTTPError.body` alongside the parsed `Retry-After` header.
 */
export interface FeedbackRateLimitBody {
  detail: string;
  limit: number;
  reset_at: string;
}
