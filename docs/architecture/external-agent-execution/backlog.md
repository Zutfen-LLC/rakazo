# Implementation backlog — accepted direction

Parent: #23. Architecture PR: #24. The following issues govern individual implementation and qualification packages. Begin EA-01 after this documentation merges. Subsequent implementation can proceed when the required technical interfaces and capabilities are available; do not impose blanket predecessor-closure gates. No pilot or production activation is authorized by this document.

Common definition of done: exact source pin, scoped PR and independent review of the named boundary, automated positive and negative tests at actual persistence/transport seams, operator-visible behavior, retained receipts, exact-head CI, and default-disabled features for unrelated deployments. No migration can assume active owner credentials (#15). Disable new admissions independently of reconciliation, result access and stop. Rollback must drain or hand back obligations, not delete receipts. Keep #4 and other related issues independently scoped.

| Issue     | Objective                                                    | Technical dependencies and exclusions                                                                                                   |
| --------- | ------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------- |
| EA-01 #25 | Durable execution, dispatch and accountable continuation     | Architecture acceptance; one fixture target, real PostgreSQL and actual worker, no production credentials or generic adapter framework. |
| EA-02 #26 | Native Hermes adapter                                        | EA-01 stable contract; coordinate with EA-03. Disposable development independent of host readiness/pilot.                               |
| EA-03 #27 | Authorization, custody and isolation                         | EA-01 stable contract; coordinate with both adapters, qualify actual enforcement points.                                                |
| EA-04 #28 | Operator controls, artifacts and observability               | EA-01 stable core; coordinate adapter/grant interfaces. Correctness-critical reconciliation belongs in EA-01.                           |
| EA-05 #29 | Native lifecycle and organizational continuity qualification | Relevant Hermes adapter, grant/isolation and operational capabilities (EA-02–04).                                                       |
| EA-06 #30 | Hermes host capacity and execution environment               | EA-03 isolation contract and relevant runtime for qualification; inventory can start independently.                                     |
| EA-07 #31 | Controlled Hermes pilot                                      | EA-05 and EA-06 accepted capabilities; separate maintainer activation approval.                                                         |
| EA-08 #32 | Native OpenCode adapter and qualification                    | EA-01 stable contract; EA-03 enforcement and EA-04 surfaces as applicable; independent of Hermes pilot.                                 |
| EA-09 #33 | Engineering operating-model transition                       | EA-07 and EA-08 qualified for full transition; incremental SOP design earlier, opt-in and configurable.                                 |
| EA-10 #34 | Upstream compatibility and contribution assessment           | Parallel from EA-01 onward; no dependency on upstream acceptance.                                                                       |

## First vertical slice (EA-01)

Implement scoped execution/attempt/intent/obligation persistence, native tool admission, short Graphile jobs, one deterministic executor, ordinary native continuation and minimal scoped ticket status. Freeze invocation UUID, send intent/fencing and effect-certainty semantics first. Defer real harnesses, credentials, streams, generic negotiation, interactive input and multi-target scheduling.

Test same-invocation replay and digest conflict, intentional repetition, stale leases and concurrent workers, actual worker kill/restart around persisted intent/send marker, lost submission reply, terminal commit, continuation creation and pre-wake. Distinguish observer disconnect from ambiguous admission. Do not infer exactly-once effects from local deduplication or blindly retry unknown effects. Every terminal outcome requires one logical review obligation per version, an accountable continuation or a visible authorized blocked action. Verify review failure recovery, stale acknowledgment refusal and durable successor actions for redirect/retry/request review; reject cross-Space access and preserve ordinary chat/helper/ticket behavior. Independent DB/lifecycle reviewer must verify the actual transaction boundaries and retained crash evidence. Done when the end-to-end fixture survives restart, not when the schema compiles.

## Organizational policy and pilot boundaries

Keep role, grant, acceptance/review/approval and escalation policies configurable rather than embedding organization-specific decisions in the product. Normal authorized work must not require repeated human approval. Separate native isolation, tool-effect cancellation and measured host reserves from architecture/core acceptance; apply these as relevant live-use gates. Strata is optional. No fleet instruction or production changes without separate authorization. See each linked issue for detailed acceptance and negative tests.
