// @engram/core — TypeScript Core SDK for the Engram memory service.
//
// The typed endpoint contract in contract.gen.ts is GENERATED from the
// authoritative OpenAPI document (docs/openapi.json) — see
// scripts/generate_ts_contract.py. This SDK covers the memory plane only;
// the Portal control plane ships its own separate client.

export type { EngramClientOptions, FetchLike, PrivacyRecallOptions } from "./client.js";
export { EngramClient } from "./client.js";
export type {
  ConflictResolution,
  ConflictResolutionResponse,
  FeedbackRequest,
  FeedbackResponse,
  HTTPValidationError,
  ItemMetadataPatchRequest,
  OperationInfo,
  PrivacyRecallCapability,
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

// Generated contract surface — request/response types and the operations
// table with each endpoint's x-engram-scope-policy.
export { OPERATIONS } from "./contract.gen.js";
export {
  EngramAuthError,
  EngramClientError,
  EngramError,
  EngramHTTPError,
  EngramNotFoundError,
  EngramProtocolError,
  EngramServerError,
  EngramValidationError,
  errorForResponse,
} from "./errors.js";
export type {
  FeedbackRateLimitBody,
  ItemPatchResponse,
  ReviewMutationResponse,
  WhoAmIMemoryProfile,
  WhoAmIResponse,
} from "./types.js";
