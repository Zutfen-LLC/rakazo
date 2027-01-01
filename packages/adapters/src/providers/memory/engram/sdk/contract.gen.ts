// GENERATED FILE — DO NOT EDIT.
//
// Regenerate with: python scripts/generate_ts_contract.py
// Source of truth: the runtime OpenAPI document served by GET /openapi.json
// (see docs/openapi.json). CI regenerates and diffs this file; hand edits are
// rejected. Field names keep the wire spelling by design.

// ---- Typed mirrors of the OpenAPI component schemas ----

export interface ConflictResolution {
  resolution: "accepted" | "rejected" | "merged";
  reason?: string | null;
  on_behalf_of_principal_id?: string | null;
}

export interface ConflictResolutionResponse {
  id: string;
  counterpart_id: string;
  status: "resolved" | "unchanged";
  conflict_resolution_status: "accepted" | "rejected" | "merged";
  resolved_at?: string | null;
  resolved_by?: string | null;
  resolver_attribution_status: "recorded" | "legacy_unknown";
  event?: Record<string, unknown> | null;
}

export interface FeedbackRequest {
  item_id: string;
  feedback: "useful" | "noise";
  recall_log_id?: string | null;
}

export interface FeedbackResponse {
  status: "recorded" | "updated" | "unchanged";
  item_id: string;
  feedback: "useful" | "noise";
  previous_feedback?: "useful" | "noise" | null;
  feedback_event_id: string;
  importance: number;
  startup_recall_count: number;
}

export interface HTTPValidationError {
  detail?: Array<ValidationError>;
}

export interface ItemMetadataPatchRequest {
  wing?: string | null;
  room?: string | null;
  visibility?: string | null;
  importance?: number | null;
  pinned?: boolean | null;
  actor_principal_id?: string | null;
  on_behalf_of_principal_id?: string | null;
  reason?: string | null;
}

export interface PrivacyRecallCapability {
  contract: "semantic-recall-sealed-v1";
  ready: true;
  public_key: string;
}

export interface PrivacyRecallEnvelope {
  wrapped_key: string;
  nonce: string;
  ciphertext: string;
}

export interface PrivacyRecallRequest {
  query: string;
  workspace?: string | null;
  byte_budget?: number | null;
  token_budget?: number | null;
  item_budget?: number | null;
  recall_profile?: "legacy" | null;
}

export interface PrivacyRecallResponse {
  working_set: string;
  item_count: number;
  byte_count: number;
  pinned_omitted_count?: number;
  omitted_count: number;
  items?: Array<{
    admission_chain?: {
      version?: "admission-chain-v1";
      outcome?: "admitted";
      authority?: "authoritative";
      shadow_status?: "not_observed";
      stages: Array<{
        stage:
          | "domain_eligibility"
          | "profile_or_recall_eligibility"
          | "trust_review_governance"
          | "conflict_staleness_validity"
          | "final_admission";
        decision: "passed" | "warning" | "unknown" | "not_evaluated";
        reason_codes: Array<
          | "own_agent"
          | "team_membership"
          | "tenancy"
          | "startup_profile"
          | "legacy_profile"
          | "review_active"
          | "review_proposed"
          | "review_disputed"
          | "review_disputed_stay_kind"
          | "review_unknown"
          | "trust_not_evaluated"
          | "valid_at_selection"
          | "validity_unknown"
          | "conflict_unresolved"
          | "conflict_resolved"
          | "conflict_absent"
          | "conflict_unknown"
          | "staleness_not_evaluated"
          | "selected_for_packet"
        >;
        facets?: Array<{
          facet: "review" | "trust" | "conflict" | "staleness" | "validity";
          decision: "passed" | "warning" | "unknown" | "not_evaluated";
          reason_codes: Array<
            | "own_agent"
            | "team_membership"
            | "tenancy"
            | "startup_profile"
            | "legacy_profile"
            | "review_active"
            | "review_proposed"
            | "review_disputed"
            | "review_disputed_stay_kind"
            | "review_unknown"
            | "trust_not_evaluated"
            | "valid_at_selection"
            | "validity_unknown"
            | "conflict_unresolved"
            | "conflict_resolved"
            | "conflict_absent"
            | "conflict_unknown"
            | "staleness_not_evaluated"
            | "selected_for_packet"
          >;
          [key: string]: unknown;
        }>;
        policy_version?: string | null;
        config_version?: string | null;
        profile_id?: string | null;
        profile_revision_id?: string | null;
        [key: string]: unknown;
      }>;
      [key: string]: unknown;
    };
    [key: string]: unknown;
  }>;
  scoring_version?: string;
  config_version?: string;
  recall_log_id: string;
  message?: string | null;
  recall_profile?: string | null;
  signals_version?: string | null;
  omitted_by_admission?: Record<string, number>;
  receipt_status: "disabled" | "recorded";
  receipt_id: string | null;
}

export interface RecallRequest {
  mode?: string;
  query?: string | null;
  workspace?: string | null;
  byte_budget?: number | null;
  token_budget?: number | null;
  item_budget?: number | null;
  recall_profile?: "legacy" | "governed" | "exploratory" | "startup" | null;
}

export interface RecallResponse {
  working_set: string;
  item_count: number;
  byte_count: number;
  pinned_omitted_count?: number;
  omitted_count: number;
  items?: Array<{
    admission_chain?: {
      version?: "admission-chain-v1";
      outcome?: "admitted";
      authority?: "authoritative";
      shadow_status?: "not_observed";
      stages: Array<{
        stage:
          | "domain_eligibility"
          | "profile_or_recall_eligibility"
          | "trust_review_governance"
          | "conflict_staleness_validity"
          | "final_admission";
        decision: "passed" | "warning" | "unknown" | "not_evaluated";
        reason_codes: Array<
          | "own_agent"
          | "team_membership"
          | "tenancy"
          | "startup_profile"
          | "legacy_profile"
          | "review_active"
          | "review_proposed"
          | "review_disputed"
          | "review_disputed_stay_kind"
          | "review_unknown"
          | "trust_not_evaluated"
          | "valid_at_selection"
          | "validity_unknown"
          | "conflict_unresolved"
          | "conflict_resolved"
          | "conflict_absent"
          | "conflict_unknown"
          | "staleness_not_evaluated"
          | "selected_for_packet"
        >;
        facets?: Array<{
          facet: "review" | "trust" | "conflict" | "staleness" | "validity";
          decision: "passed" | "warning" | "unknown" | "not_evaluated";
          reason_codes: Array<
            | "own_agent"
            | "team_membership"
            | "tenancy"
            | "startup_profile"
            | "legacy_profile"
            | "review_active"
            | "review_proposed"
            | "review_disputed"
            | "review_disputed_stay_kind"
            | "review_unknown"
            | "trust_not_evaluated"
            | "valid_at_selection"
            | "validity_unknown"
            | "conflict_unresolved"
            | "conflict_resolved"
            | "conflict_absent"
            | "conflict_unknown"
            | "staleness_not_evaluated"
            | "selected_for_packet"
          >;
          [key: string]: unknown;
        }>;
        policy_version?: string | null;
        config_version?: string | null;
        profile_id?: string | null;
        profile_revision_id?: string | null;
        [key: string]: unknown;
      }>;
      [key: string]: unknown;
    };
    [key: string]: unknown;
  }>;
  scoring_version?: string;
  config_version?: string;
  recall_log_id?: string | null;
  message?: string | null;
  recall_profile?: string | null;
  signals_version?: string | null;
  omitted_by_admission?: Record<string, number>;
}

export interface RememberRequest {
  content: string;
  kind?: string | null;
  wing?: string | null;
  room?: string | null;
  workspace?: string | null;
  visibility?: string | null;
  source_type?:
    | "manual"
    | "import"
    | "migration"
    | "extraction"
    | "sync_turn"
    | "pre_compress"
    | "session_end";
  source_session?: string | null;
  metadata?: Record<string, never>;
  subject_type?: string | null;
  subject_id?: string | null;
  subject_name?: string | null;
  importance?: number;
  sensitivity?: "normal" | "sensitive" | "restricted";
  external_id?: string | null;
  external_source?: string | null;
  classification_run_id?: string | null;
  correlation_id?: string | null;
  ingest_id?: string | null;
}

export interface RememberResponse {
  id: string;
  status: string;
  review_status: string;
  memory_confidence: number;
  deduped_existing_id?: string | null;
  superseded_id?: string | null;
  correlation_id: string;
  ingest_id: string;
  attempt_id: string;
}

export interface ReviewChangeRequest {
  review_status: string;
  reason?: string | null;
  review_notes?: string | null;
  actor_principal_id?: string | null;
  on_behalf_of_principal_id?: string | null;
}

export interface SearchRequest {
  query: string;
  mode?: "keyword" | "semantic" | "hybrid";
  limit?: number;
  wing?: string | null;
  room?: string | null;
  kind?: string | null;
}

export interface SearchResponse {
  results: Array<Record<string, unknown>>;
  total: number;
  message?: string | null;
}

export interface ValidationError {
  loc: Array<string | number>;
  msg: string;
  type: string;
  input?: unknown;
  ctx?: Record<string, unknown>;
}

export interface VerifyRequest {
  reason?: string | null;
  on_behalf_of_principal_id?: string | null;
}

// ---- Query parameters of supported GET operations ----

export interface ReviewQueueQueryParams {
  kind?: string | null;
  workspace?: string | null;
  limit?: number;
  admission_outcome?: string | null;
  admission_blocker?: string | null;
  admission_next_action?: string | null;
  admission_state?: string | null;
  admission_due_before?: string | null;
}

// ---- Supported operations (route table) ----

/** One supported SDK operation, derived from the OpenAPI document.
 * `scopePolicy` mirrors the server's x-engram-scope-policy extension:
 * the scopes a caller needs, and whether some requests on a
 * mixed-purpose endpoint additionally require a stronger scope
 * (`conditional`). `null` means the operation is exempt (no auth). */
export interface OperationInfo {
  readonly method: "GET" | "POST" | "PATCH";
  readonly path: string;
  readonly pathParams: Readonly<Record<string, "string">>;
  readonly queryParams: readonly string[];
  readonly requestBody: string | null;
  readonly responses: Readonly<Record<string, string | null>>;
  readonly scopePolicy: Readonly<Record<string, unknown>> | null;
}

export const OPERATIONS = {
  whoami: {
    method: "GET",
    path: "/whoami",
    pathParams: {},
    queryParams: [],
    requestBody: null,
    responses: { "200": null },
    scopePolicy: { all_of: ["read"], admin_satisfies: true },
  },
  remember: {
    method: "POST",
    path: "/v1/remember",
    pathParams: {},
    queryParams: [],
    requestBody: "RememberRequest",
    responses: { "201": "RememberResponse", "422": "HTTPValidationError" },
    scopePolicy: { all_of: ["write"], admin_satisfies: true },
  },
  recall: {
    method: "POST",
    path: "/v1/recall",
    pathParams: {},
    queryParams: [],
    requestBody: "RecallRequest",
    responses: { "200": "RecallResponse", "422": "HTTPValidationError" },
    scopePolicy: { all_of: ["read"], admin_satisfies: true },
  },
  privacyRecallCapability: {
    method: "GET",
    path: "/v1/recall/privacy-capability",
    pathParams: {},
    queryParams: [],
    requestBody: null,
    responses: { "200": "PrivacyRecallCapability" },
    scopePolicy: { all_of: ["read"], admin_satisfies: true },
  },
  privacyRecall: {
    method: "POST",
    path: "/v1/recall/privacy/v1",
    pathParams: {},
    queryParams: [],
    requestBody: "PrivacyRecallEnvelope",
    responses: { "200": "PrivacyRecallResponse" },
    scopePolicy: { all_of: ["read"], admin_satisfies: true },
  },
  search: {
    method: "POST",
    path: "/v1/search",
    pathParams: {},
    queryParams: [],
    requestBody: "SearchRequest",
    responses: { "200": "SearchResponse", "422": "HTTPValidationError" },
    scopePolicy: { all_of: ["read"], admin_satisfies: true },
  },
  feedback: {
    method: "POST",
    path: "/v1/feedback",
    pathParams: {},
    queryParams: [],
    requestBody: "FeedbackRequest",
    responses: {
      "200": "FeedbackResponse",
      "201": "FeedbackResponse",
      "422": "HTTPValidationError",
      "429": null,
    },
    scopePolicy: { all_of: ["write"], admin_satisfies: true },
  },
  reviewQueue: {
    method: "GET",
    path: "/v1/review/queue",
    pathParams: {},
    queryParams: [
      "kind",
      "workspace",
      "limit",
      "admission_outcome",
      "admission_blocker",
      "admission_next_action",
      "admission_state",
      "admission_due_before",
    ],
    requestBody: null,
    responses: { "200": null, "422": "HTTPValidationError" },
    scopePolicy: { all_of: ["review"], admin_satisfies: true },
  },
  itemReviewChange: {
    method: "POST",
    path: "/v1/items/{item_id}/review",
    pathParams: { item_id: "string" },
    queryParams: [],
    requestBody: "ReviewChangeRequest",
    responses: { "200": null, "422": "HTTPValidationError" },
    scopePolicy: {
      any_of: ["write", "review"],
      admin_satisfies: true,
      conditional: { privileged_review_transitions: "review" },
    },
  },
  itemVerify: {
    method: "POST",
    path: "/v1/items/{item_id}/verify",
    pathParams: { item_id: "string" },
    queryParams: [],
    requestBody: "VerifyRequest",
    responses: { "200": null, "422": "HTTPValidationError" },
    scopePolicy: { all_of: ["review"], admin_satisfies: true },
  },
  itemPatch: {
    method: "PATCH",
    path: "/v1/items/{item_id}",
    pathParams: { item_id: "string" },
    queryParams: [],
    requestBody: "ItemMetadataPatchRequest",
    responses: { "200": null, "422": "HTTPValidationError" },
    scopePolicy: { all_of: ["write"], admin_satisfies: true },
  },
  itemConflictResolve: {
    method: "POST",
    path: "/v1/items/{item_id}/resolve-conflict",
    pathParams: { item_id: "string" },
    queryParams: [],
    requestBody: "ConflictResolution",
    responses: { "200": "ConflictResolutionResponse", "422": "HTTPValidationError" },
    scopePolicy: { all_of: ["review"], admin_satisfies: true },
  },
} as const satisfies Record<string, OperationInfo>;
