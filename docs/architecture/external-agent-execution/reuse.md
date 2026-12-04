# Decision matrix (normative)

Candidate | Disposition | Why at the audited SHA
---|---|---
Rakazo runs/tasks for responsible bot review | REUSE_UNCHANGED | Native queued identities and fenced execution; create a new keyed continuation, do not reopen parent (`tasks/background-helpers.ts:374–397`).
Native helper as remote execution identity | UNSUITABLE | Conversational trigger restrictions, Pi provider/parent pin, implicit attachment copy and hidden chat lifetime (`background-helpers.ts:54–96,120–129,175–238`).
Native tool effect key, replay and resource admission | EXTEND | Use stable `effectKey`, parent lease check and locked per-bot cap (`background-helpers.ts:129–160`); add target budget and conflicting-payload detection.
Graphile Worker/job runner | REUSE_UNCHANGED | `apps/worker/src/index.ts`, `runs/wakeups/job-reconciler.ts`; register short jobs using existing worker, not a scheduler daemon.
External execution, attempt, transport identity, native receipt and capability/version mapping | NEW_COMPONENT_REQUIRED | Existing run lease identifies local writer rather than remote acceptance; `run-effects.ts:334–336` prohibits guessing uncertain results. Store native handle and durable uncertainty separately.
Run fence and computer lease as proof of remote stop | UNSUITABLE | `run-attempt.ts`, `computer-lifecycle.ts` fence local ownership, not remote effects.
Transactional card/events, progress and UI | EXTEND | `background-helpers.ts:161–174,345–355,398–430`; add scoped execution/result versions, authoritative readback, reconnect gaps and access control.
Outcome claim, continuation and bounded reconciliation | EXTEND | Reuse helper return transaction and sweep, not bot-message post-delivery marker as exclusive claim. Preserve obligations even on no-wake branches; `job-reconciler.ts:264–384`.
Ticket ownership and normal bot-to-bot communication | REUSE_UNCHANGED | `tasks/ticket-wake.ts`, `messaging/bot-messages.ts`; result delivery must not require retroactive ticket reassignment or impersonate a sender bot.
Worker supervision / scheduling wake | REUSE_UNCHANGED | `runs/wakeups/run-wakeup.ts`, `wake-run.ts`, worker health. Recovered durable row is the backstop for lost nudge.
Retry classification / deadline / cancellation | EXTEND | Native `run-fail.ts`, `run-effects.ts`, `job-reconciler.ts` have different local semantics; add known-unsent vs uncertain transport, cancellation acknowledgement and late evidence.
Computer/container provisioning | UNRESOLVED | `infra/sandboxes/supervisor`, computer lifecycle; optional isolation substrate, not qualified for external adapter binaries, mounts or egress. No changes needed for first fixture.
Artifact custody | EXTEND | Native file/image blocks already project results (`background-helpers.ts:398–425`); validate and import immutable scoped artifact manifests before linking.
Access, grants and credentials | EXTEND | `apps/api/src/auth`, `bots/agent-secrets.ts`, bot memory config and transfer restrictions; introduce target-scoped grant and short-lived reference semantics; no naked vault material in prompts.
Engram bot principal, sealed recall and transfer exclusions | REUSE_UNCHANGED | `engram-memory.ts`, `bot-memory-generation.ts`, `transfer-export.ts`. No new memory provider or delegated credentials; context export is separate and default-denied.
Rakazo model connection as mandatory external inference selector | UNSUITABLE | `background-helpers.ts:70–96,120–128`; harness may choose own approved provider and cannot inherit Rakazo credentials by default.
Administrative flags, concurrency and diagnostics | EXTEND | Labs resolution, worker health and helper concurrency exist; add deployment deny/Space grant intersection, quotas, oldest unknown and undelivered obligation metrics. A user Labs toggle must never grant execution authority.
Host-side durable admission bridge | UNRESOLVED | Needed only if pinned native interface does not provide adequate admission binding, isolation or recovery. Cannot remove the native-call/receipt crash window by itself.