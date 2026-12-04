# Hermes native adapter contract (EA-02 slice)

The adapter implements the existing external-execution executor port; `FixtureExecutor` remains a compatibility alias and deterministic fixture behavior is unchanged. `createHermesNativeExecutor` is an explicit dependency-injected implementation and is not selected by the application runtime. Existing deployments remain fixture-only/disabled unless a later change wires an approved, isolated target.

## Frozen trusted binding

Before native I/O, `resolveAttempt(attemptId)` must return the durable attempt binding: attempt/execution/Space, workspace, grant generation, target version, exact serialized native request body, stable idempotency key, and any already-bound native run ID. The adapter checks attempt/Space/digest against the dispatch envelope, target version against configured target, and exact body equality against deterministic translation of the immutable Rakazo request. A mismatch refuses before transport. It never stores the API bearer in the request or receipts. The API credential stays in adapter construction/runtime injection; the trusted `authorize` callback is invoked for submit, inspect and stop with the immutable identity and profile-scope identifier.

The initial POST uses the attempt ID as its stable `Idempotency-Key`. Transport loss is classified as `SubmissionReplyLost`, allowing the existing EA01 dispatcher to proceed to read-only inspect; it does not make a second POST. Native run IDs come only from the authenticated admission response and must be durably bound by the existing dispatch transaction. Read-only status resolution uses the durable native ID callback, never by-key lookup. `stopping`, queued/running/approval-waiting and unknown statuses do not produce terminal evidence. Native terminal status carries `effectCertainty: unknown`; interruption/cancellation is not interpreted as rollback. Observed served provider/model are retained when present in native `runtime` data.

## Capability boundary and current gaps

The implementation supports only submit, status and stop. Required event streaming, durable by-key lookup, hard deadlines and tool rollback are rejected before any request. The native stop acknowledgement is not terminal evidence. API responses are bounded, transport deadlines are finite, and diagnostics are closed-category messages without response-body or credential logging.

The adapter has not been wired to app runtime because the current EA01 request schema/table stores fixture requests and has no durable native target/body/workspace binding. A production-grade resolver therefore needs an additive persistence/authority bridge that freezes the native target and exact body before send, rechecks current grant/workspace authority at each effect boundary, and preserves narrow stop/reconcile authority after revocation. The runtime worker/container must enforce filesystem and egress isolation independently; a workspace ID in a callback is not proof of isolation. The default deterministic fixture, request schema, and existing fixture digest/serialization are unchanged in this slice.

The full per-row qualification matrix remains in `/home/zutfen/rakazo-ea02-20261204/ACCEPTANCE.md`; unit tests here are adapter contract tests only, not native runtime qualification.
