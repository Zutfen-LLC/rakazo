import type { PrismaClient } from "@rakazo/db";
import { runAsSystem } from "@rakazo/db";

/** Use the ordinary Prisma secret deletion path, including write-ahead disposal of remote entries. */
export async function expireRetiredBotMemoryCredentials(prisma: Pick<PrismaClient, "secret">) {
  return runAsSystem("expire deleted bots' memory credentials", async () => {
    const where = { kind: "bot-memory-provider", memoryCleanupUntil: { lte: new Date() } };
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
