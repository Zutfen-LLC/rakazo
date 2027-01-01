import type { SecretStore } from "@rakazo/adapter-kit";
import type { Prisma, PrismaClient } from "@rakazo/db";
import { isOwnerRole, runAsSystem, runAsSystemInTransaction } from "@rakazo/db";
import { z } from "zod";

/**
 * The account's memory provider is one sealed record of this kind, owned by the user and no
 * Space, so every Space of theirs can read it. A Space's own `SpaceMemoryConfig` overrides it.
 */
export const ACCOUNT_MEMORY_PROVIDER_KIND = "memory-provider-account";

const AccountMemoryProviderSchema = z.object({
  provider: z.string(),
  settings: z.record(z.string(), z.string()),
  credentials: z.record(z.string(), z.string()),
  defaultMemoryScope: z.enum(["isolated", "shared"]),
});
export type AccountMemoryProviderValue = z.infer<typeof AccountMemoryProviderSchema>;

export interface AccountMemoryProvider extends AccountMemoryProviderValue {
  secret: { id: string; ciphertext: string };
  savedAt: Date;
  accountRefusedAt: Date | null;
}

export function accountMemoryProviderWhere(userId: string) {
  return { userId, spaceId: null, organizationId: null, kind: ACCOUNT_MEMORY_PROVIDER_KIND };
}

export function activeAccountMemoryProviderWhere(userId: string) {
  return { ...accountMemoryProviderWhere(userId), memoryCleanupUntil: null };
}

export async function openAccountMemoryProvider(
  secrets: Pick<SecretStore, "load">,
  row: { id: string; ciphertext: string },
): Promise<AccountMemoryProviderValue> {
  return parseAccountMemoryProvider(await secrets.load(row.ciphertext, row.id));
}

function parseAccountMemoryProvider(plaintext: string) {
  return AccountMemoryProviderSchema.parse(JSON.parse(plaintext));
}

/** The record opened but no longer reads as a connection, so connecting again replaces it. */
export class UnreadableAccountMemoryProviderError extends Error {
  constructor(
    readonly secretId: string,
    cause: unknown,
  ) {
    super("Invalid account memory provider data", { cause });
  }
}

export function isUnreadableAccountMemoryProvider(
  error: unknown,
): error is UnreadableAccountMemoryProviderError {
  return error instanceof UnreadableAccountMemoryProviderError;
}

/** The user's account memory provider: the newest record, as a save replaces the older one. */
export async function loadAccountMemoryProvider(
  prisma: Pick<PrismaClient, "secret">,
  secrets: Pick<SecretStore, "load">,
  userId: string,
): Promise<AccountMemoryProvider | null> {
  const row = await prisma.secret.findFirst({
    where: activeAccountMemoryProviderWhere(userId),
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    select: { id: true, ciphertext: true, createdAt: true, accountRefusedAt: true },
  });
  if (!row) return null;
  const plaintext = await secrets.load(row.ciphertext, row.id);
  try {
    const value = parseAccountMemoryProvider(plaintext);
    return {
      ...value,
      secret: { id: row.id, ciphertext: row.ciphertext },
      savedAt: row.createdAt,
      accountRefusedAt: row.accountRefusedAt ?? null,
    };
  } catch (error) {
    if (error instanceof SyntaxError || error instanceof z.ZodError)
      throw new UnreadableAccountMemoryProviderError(row.id, error);
    throw error;
  }
}

export async function findSpaceOwnerAccountMemoryProvider(
  prisma: Pick<PrismaClient, "spaceMember" | "secret">,
  secrets: Pick<SecretStore, "load">,
  spaceId: string,
) {
  const owners = await prisma.spaceMember.findMany({
    where: { spaceId, role: { contains: "owner" } },
    orderBy: [{ createdAt: "asc" }, { userId: "asc" }],
    select: { userId: true, role: true },
  });
  const ownerId = owners.find((member) => isOwnerRole(member.role))?.userId;
  if (!ownerId) return null;
  const account = await runAsSystem(
    "read the selected Space owner's account memory connection",
    () => loadAccountMemoryProvider(prisma, secrets, ownerId),
  ).catch((error: unknown) => {
    if (!isUnreadableAccountMemoryProvider(error)) throw error;
    return null;
  });
  return account ? { ...account, ownerId } : null;
}

/** The tenant transaction retains the row locks after the narrow account-secret lookup. */
export async function admitAccountMemoryProvider(
  tx: Prisma.TransactionClient,
  spaceId: string,
  ownerId: string,
  secretId: string,
  ciphertext: string,
): Promise<boolean> {
  const members = await tx.$queryRaw<Array<{ userId: string; role: string }>>`
    SELECT "userId", role FROM space_members WHERE "spaceId" = ${spaceId}
    ORDER BY "createdAt", "userId" FOR SHARE
  `;
  if (members.find((member) => isOwnerRole(member.role))?.userId !== ownerId) return false;
  return runAsSystemInTransaction(
    tx,
    "fence the exact Space owner's active account memory secret",
    async () => {
      const [secret] = await tx.$queryRaw<Array<{ id: string; ciphertext: string }>>`
      SELECT id, ciphertext FROM secrets WHERE "userId" = ${ownerId}
      AND "spaceId" IS NULL AND "organizationId" IS NULL AND kind = ${ACCOUNT_MEMORY_PROVIDER_KIND}
      AND "memoryCleanupUntil" IS NULL ORDER BY "createdAt" DESC, id DESC LIMIT 1 FOR SHARE
    `;
      return secret?.id === secretId && secret.ciphertext === ciphertext;
    },
  );
}
