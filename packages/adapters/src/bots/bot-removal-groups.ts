import { GROUP_MEMBER_MIN } from "@rakazo/contracts";
import type { PrismaClient } from "@rakazo/db";

type DissolvableGroup = {
  members: ReadonlyArray<{ botId: string; bot: { archivedAt: Date | null } }>;
};

/** Keep removal and its preview on the same rule. */
export function groupsDissolvedByRemovingBot<T extends DissolvableGroup>(
  groups: readonly T[],
  botId: string,
): T[] {
  return groups.filter((group) => {
    const activeMembersAfterDeletion = group.members.filter(
      (member) => member.botId !== botId && member.bot.archivedAt === null,
    ).length;
    return activeMembersAfterDeletion < GROUP_MEMBER_MIN;
  });
}

/** The groups `destroyBot` dissolves for this bot, as `{ id, name }`. Read-only. */
export async function groupsRemovedByDeletingBot(prisma: PrismaClient, botId: string) {
  const groups = await prisma.chatGroup.findMany({
    where: { members: { some: { botId } } },
    orderBy: [{ name: "asc" }, { id: "asc" }],
    select: {
      id: true,
      name: true,
      members: { select: { botId: true, bot: { select: { archivedAt: true } } } },
    },
  });
  return groupsDissolvedByRemovingBot(groups, botId).map((group) => ({
    id: group.id,
    name: group.name,
  }));
}
