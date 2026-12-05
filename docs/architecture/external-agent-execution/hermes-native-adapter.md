# Hermes native adapter contract

EA-02 implements the shared external-execution executor port. API routes, ordinary bot tool
dispatch, background handlers and reconciliation use the configured target registry. Native
admission is disabled unless an operator registers an approved target; the deterministic fixture
remains the default and `FixtureExecutor` remains a compatibility alias. See
[native integration](native-integration.md) for configuration and qualification hooks.

## Admission lookup and durable authority

Before the admission transaction commits, `NativeIsolation.lookup` performs side-effect-free
inspection of an already provisioned, externally enforced target. It returns an existing workspace,
restricted identity and expiry. It must not allocate resources, reserve a workspace, establish an
attempt claim or write authority. Provisioning belongs to a separately owned lifecycle; disposable
qualification capsules are prepared before admission begins.

`prepare` uses that lookup to build the exact native body and immutable binding. It never invokes
`check`. The existing encrypted request column freezes attempt/execution/Space, target version,
workspace/host identity, grant generation, expiry, principal/profile/endpoint fingerprint, serialized
body/digest and stable idempotency key. Admission rollback or serialization retry can therefore
abandon candidate UUIDs without leaving a host claim. No new persistence bridge or migration is
needed. Public status exposes the public request and authorized evidence, not this internal binding.

At dispatch, the adapter loads the persisted attempt and execution and validates the frozen scope,
body, target, deadline, live grant and lease fence before calling `check(binding, "submit")`.
Only that post-admission operation may idempotently establish an exclusive host claim for the
already committed attempt. The lease is checked again after the host check and before native I/O.
If the later receipt transaction rolls back, the claim still has its durable attempt owner.
`replay`, `reconcile` and `stop` checks are read-only and require pre-existing ownership. Narrow
reconcile/stop authority may survive revocation; result disclosure still uses Space/routing rules.
A host claim does not prove native admission or completion.

Credentials resolve internally. They never enter the native task context, persisted binding or
receipt. The native bearer is transport authentication, not per-attempt authority. A label, profile
name or caller assertion cannot establish an isolation boundary. A model-only native target is a
legitimate bounded capability only when the actual target/profile/tool configuration enforces it.
Unrestricted file/shell execution fails closed until a separate tool executor and credential-custody
boundary exists. General target administration and engineering-tool sandbox enforcement remain
EA-03 work. Read-only effects require independent evidence of the actual empty native/provider tool
schema and absence of provider-side search/plugins; this adapter conservatively reports unknown
effects for admitted native terminal states.

## Native lifecycle and recovery

The adapter is pinned to `hermes-native-runs/v1` and the recorded native source revision. It uses
asynchronous native POST `/v1/runs`, GET by authenticated run ID, bounded events snapshots, and POST
scoped stop. The attempt ID is the stable admission key. Returned IDs must match the native syntax,
and inspection/stop responses must match the persisted ID. The receipt is committed before the
dispatcher's later running-state update. A crash before receipt commit can still leave admission
unknown, even when the host claim exists.

Ordinary inspect/stop/recovery never POST admission. There is no native GET-by-key or negative-lookup
proof of absence. Explicit qualified recovery may resend only the frozen key/body under the original
principal, target and workspace, live authority and a finite qualified horizon measured from the
first send marker. Replay defaults to disabled and must stay below native retention. No automatic
resend, target switch or universal exactly-once effect claim is made.

Supported lifecycle capabilities are submit, status, bounded events and stop. Events are a terminal
cursor/name snapshot with explicit truncation or unavailable history, not a complete durable event
stream. Required hard deadlines, tool rollback and durable by-key lookup are unsupported and refused.
Queued/running/approval-waiting/stopping stays pending without terminal evidence or review debt.
Terminal evidence preserves served provider/model separately from the requested route, bounded
redacted output and independent effect certainty. Native completion, interruption or cancellation
never proves rollback. Unknown effects can be explicitly blocked/reviewed but cannot be accepted or
retried. Stop acknowledgement is not termination proof. Transport and complete response bodies are
bounded, redirects are refused, and diagnostics exclude raw credentials and response bodies.

## Qualification status

Focused unit tests exercise the adapter contract. PostgreSQL regressions cover durable lifecycle,
rollback and serialization retry with synthetic HTTP. The gated actual-native worker suite covers
real worker failure/recovery through controller-supplied capsule hooks. Authored tests and bounded
positive evidence do not complete the per-row native qualification matrix, independent reviews or
release gates. The architecture remains accepted; no pilot or deployment authorization follows.
