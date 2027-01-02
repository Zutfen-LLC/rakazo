import type { JobPublisher, SecretStore } from "@rakazo/adapter-kit";
import { memoryRetireBotJob, memoryRetireBotJobKey, RetryJobLaterError } from "@rakazo/adapter-kit";
import type { Prisma, PrismaClient } from "@rakazo/db";
import { runAsSystem } from "@rakazo/db";
import { getLogger } from "@rakazo/logging";
import {
  EngramProvisioningRefusal,
  engramProvisioningClient,
} from "../providers/memory/engram/engram-provisioning-client.js";
import { toStringRecord } from "./memory-provider-factory.js";

const BACKUP_MS = 60_000;
const PENDING_MS = 15_000;
const UNAVAILABLE_MS = 60_000;

type RetirementDeps = { prisma: PrismaClient; secretStore: Pick<SecretStore, "load"> };

/** With the bot locked, capture only the managed identity. The tombstone precedes both cascades. */
export async function recordBotMemoryRetirement(
  tx: Prisma.TransactionClient,
  jobs: JobPublisher,
  target: { spaceId: string; botId: string },
): Promise<boolean> {
  const where = { botId_spaceId: target };
  const setup = await tx.botMemoryProvisioning.findUnique({ where });
  if (!setup) return false;
  const current = await tx.botMemoryConnection.findUnique({ where });
  const original =
    !setup.replaceExisting &&
    current?.revision === setup.connectionRevision &&
    current.provider === "engram"
      ? toStringRecord(current.settings)
      : {};
  await tx.botMemoryRetirement.create({
    data: {
      ...target,
      externalId: setup.externalId,
      portalOrigin: setup.portalOrigin,
      tenantId: setup.tenantId ?? original.bindingTenant,
      applicationKey: setup.applicationKey,
      principalId: setup.principalId ?? original.bindingPrincipal,
    },
  });
  await jobs.enqueueIn(tx, memoryRetireBotJob(target.botId, new Date(Date.now() + BACKUP_MS)));
  return true;
}

export function startBotMemoryRetirement(
  deps: RetirementDeps & { jobs: JobPublisher },
  botId: string,
) {
  void retryBotMemoryRetirement(deps, botId)
    .then(() => deps.jobs.cancel(memoryRetireBotJobKey(botId)))
    .catch(async (error: unknown) => {
      if (error instanceof RetryJobLaterError) {
        await deps.jobs.enqueue(memoryRetireBotJob(botId, new Date(Date.now() + error.delayMs)));
      } else {
        getLogger().error("bot memory retirement failed; its backup job will retry", error);
      }
    })
    .catch((error: unknown) =>
      getLogger().error("could not reschedule bot memory retirement", error),
    );
}

export async function retryBotMemoryRetirement(deps: RetirementDeps, botId: string): Promise<void> {
  await runAsSystem("retire the managed identity of a permanently removed bot", async () => {
    const retirement = await deps.prisma.botMemoryRetirement.findUnique({ where: { botId } });
    if (!retirement || retirement.retiredAt) return;
    const connection = await deps.prisma.spaceMemoryProvisioning.findUnique({
      where: { spaceId: retirement.spaceId },
      include: { secret: true },
    });
    // Disconnect still removes the grant. A fresh grant for the same application can resume this.
    if (
      !connection ||
      !retirement.tenantId ||
      connection.tenantId !== retirement.tenantId ||
      (retirement.portalOrigin && connection.portalOrigin !== retirement.portalOrigin)
    ) {
      throw new RetryJobLaterError(UNAVAILABLE_MS, { held: true });
    }
    try {
      const client = engramProvisioningClient({
        portalOrigin: connection.portalOrigin,
        token: await deps.secretStore
          .load(connection.secret.ciphertext, connection.secret.id)
          .catch(() => {
            throw new RetryJobLaterError(UNAVAILABLE_MS, { held: true });
          }),
      });
      const remote = await client.connection();
      if (remote.tenant_id?.toLowerCase() !== retirement.tenantId) {
        throw new EngramProvisioningRefusal("denied");
      }
      if (retirement.applicationKey) {
        if (remote.application_key !== retirement.applicationKey) {
          throw new EngramProvisioningRefusal("denied");
        }
      } else {
        // Old setups did not bind the grant's application. Never mutate an unproven target.
        if (!retirement.principalId) throw new EngramProvisioningRefusal("denied");
        const agent = await client.status(retirement.externalId);
        if (
          !agent.identity ||
          agent.external_id !== retirement.externalId ||
          agent.identity.tenant_id.toLowerCase() !== retirement.tenantId ||
          agent.identity.principal_id.toLowerCase() !== retirement.principalId
        ) {
          throw new EngramProvisioningRefusal("denied");
        }
      }
      // An ordinary 404 is not confirmation: an earlier PUT can still arrive. Only Portal's
      // terminal acknowledgement proves the external ID is fenced and revocation confirmed.
      if (!(await client.retire(retirement.externalId))) {
        throw new RetryJobLaterError(PENDING_MS, { held: true });
      }
    } catch (error) {
      if (error instanceof RetryJobLaterError) throw error;
      if (!(error instanceof EngramProvisioningRefusal)) throw error;
      throw new RetryJobLaterError(UNAVAILABLE_MS, { held: true, cause: error });
    }
    await deps.prisma.botMemoryRetirement.updateMany({
      where: { botId, retiredAt: null },
      data: { retiredAt: new Date() },
    });
  });
}
