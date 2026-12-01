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

### New Compose database

Start with a new, dedicated PostgreSQL volume, a compatible Rakazo release, and
`POSTGRES_APP_USER=rakazo_runtime`. Postgres runs the Compose SQL only during `initdb`,
before it accepts network connections. It creates `rakazo_app` as NOLOGIN and stores
`rakazo.bot_memory_fresh_runtime_role=rakazo_runtime` as a database-wide default writable only by the database owner.
The migration job requires that catalog record (or a completed existing-install cutover),
then provisions the runtime, queue grants and password-derived system-scope key. The API
requires the designated session login, effective grants and a non-login grants role with
no sessions. It does not accept settings made on an individual connection. The absence
of sessions or tables does not establish first-install provenance.

Do not set or copy the fresh marker by hand or use this flow for an existing cluster,
a dump import, or a database previously available to an old Rakazo fleet. Keep the
runtime selection, volume and credentials on restart and update. A backup of a fresh
installation that needs to preserve activation must retain PostgreSQL role attributes
and database-specific role settings as well as data (for example a physical backup).
A plain database dump does not carry that provenance. See also
[Database roles](./self-host-configuration.md#database-roles).

### Existing database

Leave `POSTGRES_APP_USER` unset on a legacy Compose installation until a planned maintenance
window. The default stays `rakazo_app`. Upgrading with that setting does not retire its login
or activate per-bot writes. On a cut-over installation, keep the runtime selection that is
already in use. Run the [API diagnostics command](./self-host.md#reporting-a-problem) for the reason
activation is blocked; it does not print database URLs or passwords.

1. Back up data and credentials. Inventory **every** binary, replica, scheduled task,
   old container, and restart or rollback controller that could use legacy credentials or
   issue provider work. Stage compatible API, worker and migration binaries without giving
   the new credentials to any old process. The database cannot verify this inventory.
2. Drain old provider work. Stop the old fleet, disable its restart and rollback paths,
   and verify it cannot return. As the database owner, set `NOLOGIN` on each actual legacy
   login and verify all its sessions have drained. Do not retire the separate migration owner
   or drop `rakazo_app`: it remains the grants role. If a legacy binary used the owner
   credential, move migrations to an independently controlled owner credential and fence
   the old credential before continuing. No session count proves the fleet is retired.
3. Only after these checks, set the database-owner defaults
   `rakazo.bot_memory_runtime_role` to the new login and `rakazo.bot_memory_legacy_roles`
   to the full comma-separated list of existing retired logins. Use `ALTER DATABASE … SET …`,
   not `SET` on a session. In Compose persist `POSTGRES_APP_USER` and its new
   `POSTGRES_APP_PASSWORD` in the deployment's secret configuration; if using an explicit
   `REALTIME_DATABASE_URL`, update it too. Run the supported migration job, then start the
   compatible fleet and verify diagnostics and an authenticated bot configuration write.
   Changing the Compose login alone does not perform this cutover.

Before feature activation, code rollback can use the old binary and login with the additive schema intact. After activation, do not restore an older API or worker or re-enable its login. Its memory resolver would inherit Space credentials regardless of the bot setting. Retain the schema, settings, job queue and historical records; recover by starting a compatible API and worker with the designated new login. If a compatible binary is unavailable, keep the memory-serving fleet stopped and its credentials fenced until one is restored. Dropping the new tables or relaxing the role fence does not constitute rollback.

## Required lifecycle coverage

Exercise durable intent and recovery for bot/thread deletion and cascades, thread clearing and generation changes, history compaction, rotation and revocation (including preloaded clients), explicit disablement, initial retention, wake/retry/abandon paths, delayed/ambiguous provider outcomes, group membership changes, and legacy jobs with unknown origin. Include outbound and non-outbound assertions: forbidden cases must leave the recording provider untouched and report unresolved/blocked truthfully. This contract is lifecycle and worker-routing scope; it does not qualify a provider client implementation or authorize real-provider calls.
