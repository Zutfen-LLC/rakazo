import { deadlineSignal, readResponseTextWithin } from "@rakazo/core";
import { z } from "zod";
import {
  fetchLocalService,
  mcpPrivateEndpointAllowed,
} from "../../../network/local-service-endpoint.js";
import { normalizeOrigin, pinEngramOrigin } from "./engram-client.js";

const BASE = "/api/agent-provisioning/v1";
const REQUEST_TIMEOUT_MS = 10_000;
const RESPONSE_LIMIT = 16 * 1024;
const TOKEN = /^engapp_[0-9A-Za-z]{22}_[A-Za-z0-9_-]{43}$/;

const capacitySchema = z.object({
  state: z.enum([
    "active",
    "over_limit",
    "missing",
    "inactive",
    "suspended",
    "expired",
    "not_entitled",
  ]),
  allocated: z.number().int().nonnegative(),
  reserved: z.number().int().nonnegative(),
  available: z.number().int().nonnegative(),
  limit: z.number().int().nonnegative(),
});
const connectionSchema = z.object({
  schema_version: z.literal("1"),
  application_key: z.string().min(2).max(64),
  tenant_id: z.uuid().nullable(),
  core_origin: z.string().nullable(),
  capacity: capacitySchema,
});
const agentSchema = z.object({
  external_id: z.string(),
  status: z.enum(["provisioning", "active", "deactivating", "inactive", "reactivating", "failed"]),
  credential: z.object({
    generation: z.number().int().nonnegative(),
    state: z.enum(["none", "pending", "ready", "claimed", "unavailable"]),
  }),
  operation: z
    .object({ status: z.enum(["pending", "retrying", "needs_attention", "succeeded", "failed"]) })
    .nullish(),
  identity: z.object({ tenant_id: z.uuid(), principal_id: z.uuid() }).nullish(),
});
const credentialSchema = z.object({ key: z.string().min(8).max(512) });
const refusalSchema = z.object({
  code: z.string(),
  capacity: capacitySchema.nullish(),
});

export type ProvisionedAgent = z.infer<typeof agentSchema>;
type RefusalKind = "capacity" | "denied" | "limited" | "busy" | "unavailable";

/** Why setup stopped. It carries fixed codes only, never text from the service. */
export class EngramProvisioningRefusal extends Error {
  constructor(
    readonly kind: RefusalKind,
    readonly reason: string | null = null,
  ) {
    super(`Engram provisioning refused: ${kind}`);
  }
}

function refusal(status: number, body: unknown): EngramProvisioningRefusal {
  const parsed = refusalSchema.safeParse(body);
  const code = parsed.success ? parsed.data.code : "";
  if (code === "AGENT_CAPACITY_EXHAUSTED") {
    return new EngramProvisioningRefusal("capacity", parsed.data?.capacity?.state ?? null);
  }
  if (code === "AGENT_NOT_ENTITLED") return new EngramProvisioningRefusal("denied", "not_entitled");
  if (code === "APPLICATION_AGENT_RETIRED")
    return new EngramProvisioningRefusal("denied", "agent_retired");
  if (code === "AGENT_ROTATION_LIMIT") return new EngramProvisioningRefusal("limited", "limited");
  if (status === 401 || status === 403) {
    return new EngramProvisioningRefusal("denied", "grant_invalid");
  }
  if (status === 409) return new EngramProvisioningRefusal("busy");
  return new EngramProvisioningRefusal("unavailable");
}

export function validProvisioningToken(token: string): boolean {
  return TOKEN.test(token);
}

/** Server-side client for one Space's grant. The token never leaves this module's requests. */
export function engramProvisioningClient(input: {
  portalOrigin: string;
  token: string;
  signal?: AbortSignal;
}) {
  const origin = normalizeOrigin(input.portalOrigin);
  async function call<T>(
    schema: z.ZodType<T> | ((status: number) => T),
    method: "GET" | "PUT" | "POST",
    path: string,
    body?: unknown,
  ): Promise<T> {
    const signal = deadlineSignal(REQUEST_TIMEOUT_MS, input.signal);
    let status: number;
    let answer: unknown;
    try {
      const pin = await pinEngramOrigin(origin, {
        allowPrivateEndpoint: mcpPrivateEndpointAllowed(process.env),
        signal,
      });
      const response = await fetchLocalService(
        { baseUrl: origin, ...pin },
        `${origin}${BASE}/${path}`,
        {
          method,
          headers: {
            authorization: `Bearer ${input.token}`,
            accept: "application/json",
            "cache-control": "no-store",
            ...(body === undefined ? {} : { "content-type": "application/json" }),
          },
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
          redirect: "error",
          credentials: "omit",
          signal,
        },
      );
      status = response.status;
      const text = await readResponseTextWithin(response, {
        maxBytes: RESPONSE_LIMIT,
        signal,
        tooLargeMessage: "The provisioning response is too large.",
      });
      answer = text ? JSON.parse(text) : null;
    } catch {
      input.signal?.throwIfAborted();
      throw new EngramProvisioningRefusal("unavailable");
    }
    if (status < 200 || status >= 300) throw refusal(status, answer);
    if (typeof schema === "function") return schema(status);
    const parsed = schema.safeParse(answer);
    if (!parsed.success) throw new EngramProvisioningRefusal("unavailable");
    return parsed.data;
  }
  const agent = (externalId: string) => `agents/${encodeURIComponent(externalId)}`;
  return {
    connection: () => call(connectionSchema, "GET", "connection"),
    provision: (externalId: string, nickname: string) =>
      call(agentSchema, "PUT", agent(externalId), { nickname }),
    status: (externalId: string) => call(agentSchema, "GET", agent(externalId)),
    retire: (externalId: string) =>
      call((status) => status === 204, "POST", `${agent(externalId)}/retire`),
    change: (externalId: string, action: "rotate" | "reactivate", generation: number) =>
      call(agentSchema, "POST", `${agent(externalId)}/${action}`, {
        expected_generation: generation,
      }),
    claim: async (externalId: string, generation: number) =>
      (await call(credentialSchema, "POST", `${agent(externalId)}/credential`, { generation })).key,
  };
}
