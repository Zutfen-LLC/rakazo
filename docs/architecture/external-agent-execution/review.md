# Review disposition

An independent design reviewer inspected the pinned Rakazo source, proposed decision/backlog and both harness evidence sets. Verdict on the original draft: conditional support for a subordinate execution, not approval to implement. The following changes were adopted before publication; there was no second reviewer verdict and no deployment sign-off.

- Tool replay: dispatcher-owned persisted operation ID; a new model call is not proof of replay. Explicit repeat and unknown-state rules.
- Authority: require a non-transparent, attempt-bound adapter boundary and separate sandbox; native HTTP keys are not scoped grants. Cross-attempt denial and read confidentiality are release tests, not existing guarantees.
- Ingress/continuation: mandatory persisted intents; idempotent authenticated evidence, result and obligation atomically; claim with task/run creation on routing; post-commit nudges only. Ticketless ownership has a routing generation and restricted fallback.
- Cancellation: separate harness terminal state from business effect certainty. No retry on unknown effects, no host-wide kill.
- Evidence: distinguish early provider-resolution failure from configured native success, stop-state observation from stopping an actual tool effect, re-reading a session from replaying a lost submit. Supplemental OpenCode hard-kill observation is a bounded immediate read, not an eventual-recovery claim.
- Delivery: narrow first slice to one fixture target; keep OpenCode off the Hermes pilot critical path. Capacity, measured reserves, enforced quotas, workspace TTL/cleanup, credential isolation and compatible receipt readers are pre-admission gates; unset thresholds deny dispatch. Raw receipts and private host inventory are not part of this public packet.

Subsequent maintainer direction (2026-12-04): accept the architecture with configurable organizational policy, autonomous in-grant work, durable successor ownership, qualified rather than universal exactly-once claims, and OpenCode independence from the Hermes pilot. Authorize the backlog under #23 and EA-01 (#25) after documentation merge. This is maintainer direction, not a new independent reviewer verdict. No runtime change, new model policy, production feature enablement or pilot is authorized.
