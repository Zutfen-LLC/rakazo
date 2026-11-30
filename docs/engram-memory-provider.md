# Configure a per-bot Engram connection

Supported integration contract: [Engram `docs/private-semantic-recall.md` at
`667ea9ec50802009e29c242d0b15d1112e8f18c9`](https://github.com/Zutfen-LLC/engram/blob/667ea9ec50802009e29c242d0b15d1112e8f18c9/docs/private-semantic-recall.md).
Verify that the deployed Engram server and its compatible receipt readers implement that contract.
This integration does not require a particular embedding provider, local inference, Unix socket,
sidecar, or hosting topology. Private recall means Engram-controlled query non-retention, not
local-only processing. Engram may send the query to its operator-configured embedding provider,
with no silent fallback. Do not assume that an external provider deletes the query or never discloses it.
Zutfen-hosted Engram must disclose hosted processing through the applicable signup agreement and
data handling terms.

## Capabilities

| Operation                                                       | Behavior                                                                                                                     |
| --------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| Automatic semantic recall                                       | Fresh authenticated sealed capability discovery and a single sealed request. Bot owner's direct Rakazo chat only.            |
| Deliberate durable save                                         | One-time approval of the content and destination. Persistence does not imply review, truth, or later eligibility.            |
| Collaboration                                                   | Explicit provider settings plus current Engram workspace and team grants. No Space-derived grants or tenant-wide visibility. |
| Automatic retention, extraction, compaction-summary save        | Unsupported. No remote conversation-history origin is created.                                                               |
| Reflection, conversation purge, forget, correction, publication | Unsupported. No substitute mutations.                                                                                        |
| Context Ledger                                                  | Correlate the exact receipt if enabled. An audit parent remains even when Ledger is off.                                     |

## Operator steps

1. Verify that the deployed Engram service implements the private sealed-recall contract and that
   its receipt readers are compatible. Engram operators control inference and hosting configuration;
   qualify the controls and obligations applicable to that environment. Rakazo does not require a
   local model, UDS, sidecar, or particular embedding provider.
2. Verify the effective settings on a live PostgreSQL connection using the actual serving role: that
   role's `current_setting('log_parameter_max_length')`,
   `current_setting('log_parameter_max_length_on_error')`, and
   `current_setting('temp_file_limit')` must each be `0`. Configuration-file values alone do not
   establish effective settings. Verify sealed capability discovery and sealed execution are issued
   by the same worker; reaching a merely compatible replica is not sufficient. Review diagnostics,
   ingress capture, process dumps and swap with the Engram operator. Prohibit request-body, header,
   and exception-local logging where operationally controlled. A key rotation or worker mismatch can
   refuse a request safely.
3. Set `SEMANTIC_MEMORY_TRUSTED_ORIGINS` on the Rakazo API and workers to the comma-separated exact
   verified origins (for example, `https://memory.example.test`). Require HTTPS except for explicit
   loopback development fixtures. Private endpoints also need the existing private-egress opt-in.
   Maintain ordinary TLS verification. No path, query, credentials, or fragment belongs in an origin.
4. Use the existing per-bot memory activation fence before configuring the new capability. Provision
   one ordinary Engram agent principal and a least-privilege READ/WRITE key per bot. Do not use an
   administrator, service client, delegated credential or shared key. Provision any required Agent
   domain through Engram's normal operator workflow, never through Rakazo recall. Configure narrowly
   scoped workspace membership and team grants in Engram before enabling any collaboration here.
5. Configure the individual bot through the usual **Custom** connection form. Connection setup
   checks what the offered key actually authenticates as and checks sealed recall discovery. Reading
   the saved configuration does not assert live readiness. Every attempted recall rechecks capability
   using the current bound credential. Rotate to a separate key for the same principal and revoke
   the old key in Engram when the cutover is complete.

No lookup failure triggers a plaintext request, another provider, a redirect, or a transparent retry.
A lost response can leave an Engram audit or durable memory even when Rakazo could not confirm it.
Use authorized Engram inspection, not an automatic replay, to investigate these outcomes.

## Auditing and clearing chat

Authorized Rakazo audit viewers can identify the audit parent and, when enabled, the exact receipt
for the sealed recall. Inspect and verify that receipt in Engram using an appropriately scoped
credential, never a credential exposed by Rakazo. Verification attests Engram's stored receipt
integrity and its parent binding. It does not prove query identity, ranking correctness, model use,
response delivery, factual truth, deletion, or what an infrastructure component retained. Rakazo can
select a narrower context than Engram's served packet; do not equate the receipt with model input.

A history clear is local. No automatic external history or summary is written under this profile,
so it has nothing to purge. Deliberate saves and authorized audit metadata remain governed by Engram.
R01 historical origins, including pending or ambiguous writes, remain assigned to their original
cleanup authority regardless of the current bot connection.

## Rakazo client concurrency

Each Rakazo process admits at most eight outstanding sealed recalls across all Engram provider
instances. Excess calls fail immediately; there is no waiting queue. Rakazo stops waiting at the
caller's earlier cancellation or deadline, or after eight seconds at most. The operation keeps its
slot until local work settles, including any outstanding DNS lookup or sealing work, response-body
cleanup, and dispatcher closure. Non-cancellable local work can therefore hold a slot after the
caller has already received a failure.

Cancellation before possible submission is unavailable. Once the HTTP client may have submitted the
sealed POST, a cancelled or timed-out outcome is uncertain; a late result is discarded. Rakazo does
not resend the query. Closing the client connection does not prove that Engram or its inference
provider stopped processing it. This limit is per Rakazo process, not an Engram worker, remote
inference provider, or fleet-wide execution limit.
