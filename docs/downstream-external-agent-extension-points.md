# External-agent extension points

This synchronization does not add an external executor or change Rakazo’s Pi inference or normal ticket assignment. Treat Hermes and OpenCode as separate provider integrations.

Space-owner memory inheritance authorizes only memory-provider operations in the bound Space and bot context. It is not a grant to an external executor. An executor needs its own explicitly authorized connection and workspace; do not pass inherited account memory credentials or reuse memory cleanup records as execution authority.

## Shared Rakazo seam

- Implement `CloudAgentProvider` in a provider directory under `packages/adapters/src/providers/cloud-agent/`. Its current contract (`packages/adapter-kit/src/interfaces.ts`) is launch, read, reply, and cancel. Use Cursor for a service-authenticated transport example and T3 Code for actor-bound connections and workspace scoping. Keep credentials and endpoint policy in the provider/connection layer; register supported options in the cloud-agent factory and connection discovery rather than branching on vendor names throughout the tools.
- Reuse `packages/adapters/src/cloud-agents/cloud-agent-service.ts` for transactional intent/card creation and `cloud-agent-poll.ts` for reconciliation, status, results and wakeup. Persist a stable local operation key and an authenticated provider handle. A timed-out submission is not proof that nothing happened; inspect the original operation before retrying. Persist interrupted and unknown separately from completed. Keep wakeup delivery and authorization tied to the local owner and generation.
- Start with provider conformance and PostgreSQL orchestration fixtures beside `cloud-agent-conformance.test.ts` and `cloud-agent.postgres.test.ts`. Then use a disposable endpoint and synthetic workspace. Cover lost launch acknowledgment, restart and replay, foreign-handle denial, busy reply, cancelled versus stopping, and completion deduplication. Do not default either provider on.

## Hermes

Use the native asynchronous Runs API on a dedicated execution service/profile, not the internal `delegate_task` tool and not the retained gateway. Associate each local operation with the exact remote run and session. Persist the request bytes and stable idempotency key needed for replay; check guarantees and retention on the pinned server before treating retries as safe. Poll authoritative run status, optionally use events for progress, and do not treat an accepted stop as terminal. Give each authorized workspace and credential a bounded scope; distinct run IDs are not independent filesystem or tool grants.

Reply means a new turn in the same authorized session after the prior turn is terminal. In-run steering, clarification and tool approval are not reply; any future exposure should use separately specified optional controls with their own authorization and generation checks. Reference: Hermes Agent official API Server and Programmatic Integration docs, plus the installed-version assessment annex. Do not assume newer documentation covers an older deployed server.

## OpenCode

Use a separately authenticated OpenCode server and bind every remote session to a fresh authorized location/worktree. Map launch to session creation and prompt acceptance; record them as separate durable milestones. Inspect session status and messages to recover an accepted prompt whose response was lost. Use events for progress, not as the sole durable signal. Map reply to a new prompt in the same session, and reconcile interrupt against terminal readback. Treat branch/PR metadata as optional, and avoid guessing it from agent text. Confirm authentication, location binding, version, and failure/restart semantics against the pinned server and SDK; the API reference labels parts of the surface experimental. Reference: OpenCode official API documentation.
