# Native execution integration

The fixture remains the default. Native requests use `target: "native-runs"` and an approved
`targetId`. The delegation tool advertises only configured native target IDs, and omits native
selection when none is configured. They contain an objective, checks, explicit bounded context and output/duration limits.
They cannot choose a URL, credential, workspace, provider, model, session, native body or replay key.
`requiredCapabilities` concerns the lifecycle protocol, not permission to use agent tools. The host
boundary owns tool, filesystem and network policy. Duration is an observation/stop deadline, not a
claim of enforced tool termination.

Both API and standalone worker load an optional operator-owned composition module from
`EXTERNAL_EXECUTION_TARGETS_MODULE` (an absolute local path). With no module, native admission is
disabled. The module exports `async createTargets({ prisma })` and returns target descriptors.
The API also accepts a trusted `createApp({ externalExecutionTargets })` factory, and the shared
run-runtime builder accepts `externalExecutionTargets`. Reconciliation uses that same service.
These hooks are server composition, never RPC or model input. An operator must install the same
configuration in every process that can admit or reconcile work.

A target can be built with `createHermesNativeTarget` from `@rakazo/adapters`. Configuration includes
`id`, `targetVersion`, `baseUrl`, `profileScopeId`, `provider`, `model`, `resolveCredential`, and
`isolation`. Model selection is independent of Rakazo inference. The credential resolver reads
internal runtime custody or a secret file; credentials never enter persisted requests or receipts.
The implementation is pinned to the protocol/source constants exported by this adapter. Changing
the source/runtime or host policy requires requalification and a new target version.

`isolation.lookup({ attemptId, executionId, spaceId, targetId, deadline })` inspects a
preprovisioned externally enforced target read-only and returns its existing `workspaceId`,
`isolationId` and `expiresAt`. It cannot provision, reserve, claim or write authority: admission is a
retryable transaction, and candidate attempt IDs may roll back. `prepare` builds the immutable
binding without calling `check`. Target modules using the former `bind` callback must migrate to
`lookup`; there is no compatibility fallback that could perform precommit writes. Qualification
capsules are preallocated outside admission by the trusted `prepareQualificationCase` hook.

After admission commits, dispatch loads and validates the persisted attempt/execution, frozen
binding, live grant and lease fence, then calls `isolation.check(binding, "submit")`. That operation
may idempotently establish an exclusive host claim for the already durable attempt. The lease is
checked again before native I/O. Receipt rollback leaves the claim owned by that durable attempt.
`replay`, `reconcile` and `stop` only check pre-existing ownership; they never allocate or claim.
A label, shared bearer or caller-supplied boolean is not enforcement. A missing boundary, scope
change, expired admission authority or failed host check refuses dispatch. The deployment supplies
its concrete boundary with no permissive default. Unrestricted file/shell execution remains denied
until separate tool execution and credential custody exist. A model-only profile must enforce its
bounded toolset at the actual target, independently of request instructions; provider-side tools,
search/plugins and the actual native tool schema need their own verification. Generalized target
administration and provisioning remain separate work.

Before network I/O, the existing encrypted, immutable request column stores the exact native body,
body digest, stable key, attempt/execution/Space, target version, workspace/host identity, original
grant generation, authority expiry and credential/profile/endpoint scope fingerprint. Public status
projects only the public request, never this internal binding. No schema change is needed. Native
submission rechecks live membership, owner, policy, grant generation, deadline and lease under the
existing locks. A returned ID must match the pinned `run_<32 lowercase hex>` syntax. Its binding is
committed before the dispatcher updates running state; later reads must return that exact ID.

A worker death before the native receipt transaction commits can still lose the ID. It remains
explicit admission ambiguity. There is no native GET-by-key, no negative-lookup proof of absence,
and no automatic resend or failover. Inspection and stop never POST admission. An internal operator
may call `service.recoverAdmission(dispatchIntentId)` only when `replayWindowMs` was explicitly
qualified for the target. The default is zero (disabled), and the configured window must be below
24 hours. Recovery resends the frozen key/body only under the original principal/profile, target,
workspace, unexpired authority, live grant and lease. The window starts at the immutable first-send
marker, including when a crash happened before network I/O. A receipt lost before its commit is
recoverable only through this qualified native operation; the adapter does not claim an independent
host journal or certainty it cannot establish.

Queued/running/waiting/stopping snapshots stay pending and create no outcome or review debt. A
bounded terminal SSE snapshot retains only a cursor and protocol event names, never tool arguments,
reasoning or raw diagnostics. It is a bounded summary, not a complete durable event log. Native
terminal evidence includes requested and served provider/model, bounded redacted output and separate
effect certainty. Stream truncation and unavailable event history are explicit. Response byte limits
and deadlines cover response bodies and stop acknowledgements; redirects are refused.

Native completion never proves tool effects or rollback. Completed, failed, cancelled and interrupted
runs therefore keep unknown effect certainty unless a separate disposition is established. The
ordinary accountable bot can explicitly block or request review; it cannot accept/retry unresolved
effects. A stop acknowledgement is pending until status confirms a terminal result. Deadline expiry
with termination unverified records unknown effects. Revoked admission preserves only the host's
narrow `reconcile` and `stop` checks. Result disclosure still uses existing Space/routing authority.
Duplicate terminal observations keep one logical review obligation even if their bounded event
snapshot differs.

## Qualification hooks

The actual-worker fixture accepts `targetsModule`, whose `createTargets({ prisma, seam })` provides
trusted native targets, and `delegationRequest`. Existing fixture behavior is unchanged without
these fields. Native crash barriers are `native_accepted` (before receipt commit) and
`native_receipt_committed` (after it); existing intent/send/outcome/continuation barriers remain.
The fixture's `recover_admission` command accepts a dispatch intent ID and calls explicit recovery.
Its default native review blocks unresolved effects rather than inventing proof to accept them.

`native/native.postgres.test.ts` exercises actual encrypted persistence, leases, outcomes and explicit
bot decisions with synthetic HTTP. It is not proof of a real native runtime. The opt-in
`packages/testkit/src/external-execution/native-worker.postgres.test.ts` uses a controller-supplied
real target module through `createApp`, ordinary model tool dispatch and Graphile workers. Set
`EXTERNAL_EXECUTION_TEST_TARGETS_MODULE` and `EXTERNAL_EXECUTION_TEST_TARGET_ID` for that test. The
isolated deterministic provider must delay completion long enough to observe the originating turn
finish first. All runtime processes, credentials and host enforcement belong to that isolated
qualification environment. The test neither starts nor modifies a resident gateway.
