# External conversation-memory lifecycle

## Authority and immutable origin

Bot settings select providers for **new work**; they do not identify where past writes landed. Every possible external write is tied to an immutable origin containing the Space, bot, thread, history generation, provider and sanitized provider settings, connection/configuration generation, and original secret-version identity. Keep this record independent of bot, thread, membership, and connection rows so cascades cannot erase the cleanup obligation. Store no secret bytes, plaintext, bearer token, or reusable credential in origin or job data. A provider label, matching endpoint, or successful general-purpose credential probe is not proof of account continuity.

## Write admission and dispatch

Persist write intent before network dispatch. Under a suitable lock, re-read and verify authorization, exact live history generation, and the exact live connection/secret version immediately before dispatch. If any authority changed, do not send. A rotation/revocation that wins first prevents use of cached clients; if dispatch wins first, the writer and rotation must serialize so rotation cannot claim completion while an unauthorized send can still begin. Network work must not hold an unbounded database transaction: use a durable dispatch intent plus a bounded lock/fence protocol whose concurrency behavior is tested.

Treat timeout, cancellation, connection loss, and ambiguous provider responses as possibly accepted writes. Do not report them as no-op or settled. Commit intent before the outbound call and record its outcome separately. Initial retention, delayed settlement, abandonment, history compaction, and cleanup must all use the recorded origin, never silently resolve the bot's replacement connection.

## Cleanup and truthful outcomes

Use the existing durable background-job mechanism where available; do not create a competing private queue. A cleanup operation is narrowly authorized for its recorded target and is not ordinary provider access. It must use the originating provider's documented exact-scope deletion operation and the original account authority only while that credential remains valid. Revalidate that authority at dispatch, including for cached clients. `DISABLED` is not a blanket cleanup exception and must never fall back to the Space's current connection.

A deleted bot’s original custom credential has a maximum 24-hour cleanup-only grace period, unless explicitly revoked or otherwise destroyed sooner. It is never copied into the history ledger. A worker pass removes expired credential records through normal credential disposal. Expiry never erases the outstanding target or implies the provider removed it.

Replacement credentials authorize cleanup only when the provider can independently prove continuity over the exact recorded account and target. If rotation destroys or revokes the old credential and continuity cannot be established, block; never send using the replacement merely because its provider or endpoint matches. Lack of provider deletion support, missing/legacy provenance, ambiguous asynchronous writes, unresolved timed-out writes, unavailable credentials, and unsupported upstream purge all remain explicit unresolved outcomes. A retry is complete only when the provider establishes absence of the exact target and no unresolved write can recreate it. Do not claim success for unsupported cleanup or a skipped/no-op operation.

Keep operational status visible without exposing credentials. Preserve the target and reason needed for an administrator to reconcile it. An administrator may use independent account records and the originating provider's documented exact-scope deletion facility; if ownership or scope is uncertain, leave the obligation unresolved. Never reconnect to a guessed account, reuse a revoked credential, or widen deletion to a shared namespace. Installing a replacement integration is not acknowledgment or cleanup of the old origin.

## Operator triage

The database operator can inspect `memory_history_writes` by Space, thread, bot and generation, selecting only those identifiers, `provider`, `writeState` and `cleanupState`. `pending` means removal is not yet acknowledged. `credential_unavailable` means the original credential generation is no longer available. `ambiguous` means an earlier write might have happened and there is no reliable settlement receipt. These states are not proof of deletion. Do not select or export provider settings as part of a status report.

`legacy_memory_history_cleanup` records requests received from an older worker payload. The only retained fields are target identifiers and timestamp; no historical account or provider can be inferred from these rows. Duplicate old requests do not duplicate rows. Treat these as unknown, and reconcile them out of band only with independent ownership evidence.

## Activation and code rollback

Use the supported migration command with a separate database-owner credential. Its additive migrations can run while the old binaries serve. Before activating per-bot overrides, give only the compatible API and worker the new, non-owner database login. Inventory the complete legacy fleet, including periodic maintenance and automatic restarts. Set the database-owner defaults `rakazo.bot_memory_runtime_role` and `rakazo.bot_memory_legacy_roles` to the new login and the full comma-separated list of legacy logins. Drain old provider work, stop all old processes, prevent their restarts, retire their logins with `NOLOGIN`, and verify no legacy database sessions remain. Session counts alone cannot prove old processes or provider work are gone. Never issue the new runtime credential to an old binary.

Before feature activation, code rollback can use the old binary and login with the additive schema intact. After activation, do not restore an older API or worker or re-enable its login. Its memory resolver would inherit Space credentials regardless of the bot setting. Retain the schema, settings, job queue and historical records; recover by starting a compatible API and worker with the designated new login. If a compatible binary is unavailable, keep the memory-serving fleet stopped and its credentials fenced until one is restored. Dropping the new tables or relaxing the role fence does not constitute rollback.

## Required lifecycle coverage

Exercise durable intent and recovery for bot/thread deletion and cascades, thread clearing and generation changes, history compaction, rotation and revocation (including preloaded clients), explicit disablement, initial retention, wake/retry/abandon paths, delayed/ambiguous provider outcomes, group membership changes, and legacy jobs with unknown origin. Include outbound and non-outbound assertions: forbidden cases must leave the recording provider untouched and report unresolved/blocked truthfully. This contract is lifecycle and worker-routing scope; it does not qualify a provider client implementation or authorize real-provider calls.
