import type {
  AdapterContext,
  SemanticMemoryProvider,
  SemanticMemoryRecallRequest,
  SemanticMemoryResponse,
  SemanticMemoryResult,
  SemanticMemorySaveRequest,
} from "@rakazo/adapter-kit";
import { byteLength, deadlineSignal, withAbort } from "@rakazo/core";
import { z } from "zod";
import type { LocalServiceTrust } from "../../../network/local-service-endpoint.js";
import { mcpPrivateEndpointAllowed } from "../../../network/local-service-endpoint.js";
import type { ResolveHostname } from "../../../network/network-address.js";
import { estimateTextTokens } from "../../../runtime/context/context-selection.js";
import {
  formatRecalledMemory,
  MAX_RECALLED_MEMORIES,
} from "../../../runtime/context/history-compaction.prompt.js";
import type { SealedRecallDeadline } from "./engram-client.js";
import {
  EngramFailure,
  engramSession,
  pinEngramOrigin,
  sealedRecallDeadline,
} from "./engram-client.js";

type EngramConfig = {
  resolveHostname?: ResolveHostname;
  baseUrl: string;
  apiKey: string;
  workspace?: string;
  teamId?: string;
  bindingTenant: string;
  bindingPrincipal: string;
  trust: LocalServiceTrust;
};
const MAX_BYTES = 8192;
const MAX_TOKENS = 2048;
const MAX_QUERY_BYTES = 16_384;
// Provider objects are recreated at resolution; admit across all of them in this process.
// No waiting query queue and no capacity reserved for a request that was refused.
const MAX_ACTIVE_SEALED_RECALLS = 8;
let activeSealedRecalls = 0;
const itemSchema = z.object({
  id: z.uuid(),
  content: z.string(),
  visibility: z.string(),
  workspace_id: z.uuid().nullish(),
  distance: z.number().nullish(),
  domain: z
    .object({ id: z.uuid(), type: z.enum(["agent", "team", "tenant"]), owner_ref: z.uuid() })
    .nullish(),
});
const writeResult = z.object({
  id: z.uuid(),
  status: z.enum(["created", "deduped", "superseded"]),
  deduped_existing_id: z.uuid().nullish(),
  superseded_id: z.uuid().nullish(),
});
type EngramResponse<T = void> =
  | (Extract<SemanticMemoryResponse<T>, { ok: true }> & {
      recallAudit?: {
        recallLogId: string;
        receipt: { status: "disabled" } | { status: "recorded"; id: string };
      };
      durableWrite?: {
        itemId: string;
        status: "created" | "deduped" | "superseded";
        supersededId?: string;
      };
    })
  | (Extract<SemanticMemoryResponse<T>, { ok: false }> & { failureKind: EngramFailure["kind"] });

function failed(error: unknown): EngramResponse<never> {
  const refusal = error instanceof EngramFailure ? error : new EngramFailure("unavailable");
  return { ok: false, error: refusal.message, failureKind: refusal.kind };
}

export class EngramMemoryProvider implements SemanticMemoryProvider {
  constructor(private readonly config: EngramConfig) {}

  describe() {
    return {
      id: "engram",
      contractVersion: "1",
      adapterVersion: "0.1.0",
      capabilities: {
        recall: true,
        save: true,
        purgeHistory: true,
        nonRetainingQueries: true,
        recallEachRun: true,
        sharedScope: true,
      },
    } as const;
  }

  private async authorized(context: AdapterContext, recallDeadline?: SealedRecallDeadline) {
    const signal = recallDeadline?.signal ?? deadlineSignal(12_000, context.signal);
    signal.throwIfAborted();
    const config = this.config;
    const pin = await pinEngramOrigin(config.baseUrl, {
      trust: config.trust,
      signal,
      awaitLookup: recallDeadline !== undefined,
      allowPrivateEndpoint: mcpPrivateEndpointAllowed(process.env),
      resolveHostname: config.resolveHostname,
    });
    if (recallDeadline?.expired()) throw recallDeadline.failure();
    const session = engramSession({ ...config, pin, signal, recallDeadline });
    const identity = await session.identity();
    if (
      identity.tenant_id !== config.bindingTenant ||
      identity.principal_id !== config.bindingPrincipal
    )
      throw new EngramFailure("denied");
    return session;
  }

  async recall(
    request: SemanticMemoryRecallRequest,
    context: AdapterContext,
  ): Promise<EngramResponse<SemanticMemoryResult[]>> {
    const query = request.query.trim();
    if (
      !query ||
      byteLength(query) > MAX_QUERY_BYTES ||
      !Number.isSafeInteger(request.limit) ||
      request.limit <= 0
    )
      return failed(new EngramFailure("invalid"));
    const shared = request.scope === "shared";
    if (shared && !this.config.workspace && !this.config.teamId)
      return failed(new EngramFailure("denied"));
    if (context.signal.aborted || activeSealedRecalls >= MAX_ACTIVE_SEALED_RECALLS)
      return failed(new EngramFailure("unavailable"));
    const deadline = sealedRecallDeadline(context.signal);
    activeSealedRecalls += 1;
    // The slot belongs to the operation, not the caller's deadline race. In particular,
    // cancelling the caller cannot stop an outstanding DNS lookup or WebCrypto operation.
    const operation = this.recallWithin(request, context, deadline, query, shared).finally(() => {
      activeSealedRecalls -= 1;
    });
    try {
      const result = await withAbort(operation, deadline.signal);
      return deadline.expired() ? failed(deadline.failure()) : result;
    } catch (error) {
      return failed(deadline.expired() ? deadline.failure() : error);
    } finally {
      deadline.dispose();
    }
  }

  private async recallWithin(
    request: SemanticMemoryRecallRequest,
    context: AdapterContext,
    deadline: SealedRecallDeadline,
    query: string,
    shared: boolean,
  ): Promise<EngramResponse<SemanticMemoryResult[]>> {
    try {
      const limit = Math.min(request.limit, MAX_RECALLED_MEMORIES);
      const session = await this.authorized(context, deadline);
      const packet = await session.recall(query, {
        workspace: shared ? this.config.workspace : undefined,
        byte_budget: MAX_BYTES,
        token_budget: MAX_TOKENS,
        item_budget: limit,
        recall_profile: "legacy",
      });
      if (
        packet.item_count < 0 ||
        packet.item_count > limit ||
        packet.byte_count < 0 ||
        packet.byte_count > MAX_BYTES ||
        byteLength(packet.working_set) > MAX_BYTES ||
        packet.omitted_count < 0 ||
        (packet.items?.length ?? 0) !== packet.item_count
      ) {
        return failed(new EngramFailure("invalid"));
      }
      const items = z.array(itemSchema).safeParse(packet.items);
      if (!items.success) return failed(new EngramFailure("invalid"));
      const results: SemanticMemoryResult[] = [];
      for (const item of items.data) {
        // Engram authorizes and serves the packet. Rakazo narrows that already-authorized view
        // to the configured destination; it never adds effective membership or eligibility.
        const ownMemory = item.domain
          ? item.domain.type === "agent" && item.domain.owner_ref === this.config.bindingPrincipal
          : item.visibility === "private";
        const collaboration =
          shared &&
          (item.domain
            ? item.domain.type === "team" && item.domain.owner_ref === this.config.teamId
            : item.visibility === "workspace" &&
              Boolean(this.config.workspace && item.workspace_id));
        if (!ownMemory && !collaboration) continue;
        const candidate = {
          id: item.id,
          memory: item.content,
          score: item.distance == null ? 0 : 1 - item.distance,
          provenance: "Engram",
          entity: item.domain?.id ?? item.workspace_id ?? undefined,
        };
        const rendered = formatRecalledMemory([...results, candidate]);
        if (byteLength(rendered) > MAX_BYTES || estimateTextTokens(rendered) > MAX_TOKENS) break;
        results.push(candidate);
      }
      const receipt =
        packet.receipt_status === "recorded" && packet.receipt_id
          ? { status: "recorded" as const, id: packet.receipt_id }
          : { status: "disabled" as const };
      return {
        ok: true,
        value: results,
        recallAudit: { recallLogId: packet.recall_log_id, receipt },
      };
    } catch (error) {
      return failed(error);
    }
  }

  async save(request: SemanticMemorySaveRequest, context: AdapterContext): Promise<EngramResponse> {
    if (request.source.kind !== "durable")
      return {
        ok: false,
        failureKind: "unsupported",
        error: "Automatic memory retention is not supported.",
      };
    if (!request.content.trim() || byteLength(request.content) > MAX_QUERY_BYTES)
      return failed(new EngramFailure("invalid"));
    if (request.scope === "shared" && !this.config.workspace)
      return failed(new EngramFailure("denied"));
    try {
      const session = await this.authorized(context);
      const shared = request.scope === "shared";
      const response = writeResult.safeParse(
        await session.remember(request.content, {
          source_type: "manual",
          visibility: shared ? "workspace" : "private",
          workspace: shared ? this.config.workspace : undefined,
        }),
      );
      if (!response.success) return failed(new EngramFailure("uncertain"));
      const { id, status, superseded_id, deduped_existing_id } = response.data;
      if (
        (status === "superseded" && !superseded_id) ||
        (status === "deduped" && deduped_existing_id && deduped_existing_id !== id)
      )
        return failed(new EngramFailure("uncertain"));
      return {
        ok: true,
        value: undefined,
        durableWrite: {
          itemId: id,
          status,
          ...(superseded_id ? { supersededId: superseded_id } : {}),
        },
      };
    } catch (error) {
      return failed(error);
    }
  }

  async purgeHistory(): Promise<EngramResponse> {
    return {
      ok: false,
      failureKind: "unsupported",
      error: "Conversation history purge is not supported.",
    };
  }
}
