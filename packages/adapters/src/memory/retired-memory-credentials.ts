import type { PrismaClient } from "@rakazo/db";
import { runAsSystem } from "@rakazo/db";
import { ACCOUNT_MEMORY_PROVIDER_KIND } from "./account-memory-provider.js";

export function memoryCredentialCleanupUntil(now: Date): Date {
  return new Date(now.getTime() + 24 * 60 * 60_000);
}

/** Use the ordinary Prisma secret deletion path, including write-ahead disposal of remote entries. */
export async function expireRetiredBotMemoryCredentials(prisma: Pick<PrismaClient, "secret">) {
  return runAsSystem("expire retired memory credentials", async () => {
    const where = {
      kind: { in: ["bot-memory-provider", "memory-provider", ACCOUNT_MEMORY_PROVIDER_KIND] },
      memoryCleanupUntil: { lte: new Date() },
    };
    const expired = await prisma.secret.findMany({
      where,
      select: { id: true },
      take: 100,
      orderBy: { memoryCleanupUntil: "asc" },
    });
    if (!expired.length) return;
    await prisma.secret.deleteMany({
      where: { ...where, id: { in: expired.map(({ id }) => id) } },
    });
  });
}
