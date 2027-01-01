import { randomUUID } from "node:crypto";
import { EncryptedSecretStore } from "@rakazo/adapters";
import {
  asSystem,
  createDb,
  provisionMessagingIdentity,
  runAsSystem,
  runAsTenant,
} from "@rakazo/db";
import { describe, expect, it } from "vitest";
import {
  disconnectMemoryProvider,
  persistMemoryProviderConfig,
  readMemoryProviderConfig,
} from "./memory-provider-config.js";

const databaseUrl = process.env.DATABASE_URL;
const ownerUrl = process.env.DATABASE_MIGRATION_URL;
const dbTests =
  process.env.VERIFY_DATABASE === "1" && databaseUrl && ownerUrl ? describe : describe.skip;

dbTests("historical memory credential retirement", () => {
  it.each(["space", "account"] as const)(
    "rotates the exact %s record and revokes both generations on disconnect",
    async (scope) => {
      const admin = createDb(ownerUrl!);
      const runtime = createDb(databaseUrl!);
      const email = `${randomUUID()}@example.test`;
      const { spaceId, userId } = await runAsSystem("memory settings fixture", () =>
        provisionMessagingIdentity(admin.prisma, { provider: "email", address: email }),
      );
      const actor = { spaceId, userId, email, isDeploymentOwner: false };
      const system = asSystem(admin.prisma);
      const deps: Parameters<typeof persistMemoryProviderConfig>[0] = {
        prisma: runtime.prisma,
        secrets: new EncryptedSecretStore("synthetic-rotation-fixture"),
        classifySettings: async (_provider, settings) => settings,
        prepareConnection: async ({ provider, settings, credentials }) => ({
          provider,
          settings,
          credentials,
        }),
      };
      const kind = scope === "space" ? "memory-provider" : "memory-provider-account";
      try {
        const save = (apiKey: string) =>
          runAsTenant(actor, () =>
            persistMemoryProviderConfig(deps, actor, {
              scope,
              provider: "supermemory",
              settings: { mode: "cloud", baseUrl: "https://api.supermemory.ai" },
              credentials: { apiKey },
              defaultMemoryScope: "isolated",
            }),
          );
        const first = await save("synthetic-original-key");
        const old = await system.secret.findFirstOrThrow({ where: { userId, kind } });
        expect(old.memoryCleanupUntil).toBeNull();
        const second = await save("synthetic-rotated-key");
        expect(second.connectionVersion).not.toBe(first.connectionVersion);
        const rows = await system.secret.findMany({ where: { userId, kind } });
        expect(rows).toHaveLength(2);
        const active = rows.find((row) => row.memoryCleanupUntil === null)!;
        const retired = rows.find((row) => row.id === old.id)!;
        expect(active.id).not.toBe(old.id);
        expect(retired.ciphertext).toBe(old.ciphertext);
        expect(retired.memoryCleanupUntil?.getTime()).toBe(active.createdAt.getTime() + 86_400_000);
        await expect(
          runAsTenant(actor, () => readMemoryProviderConfig(deps, actor, scope)),
        ).resolves.toMatchObject({ connectionVersion: second.connectionVersion });
        await expect(
          runAsTenant(actor, () =>
            disconnectMemoryProvider(deps, actor, scope, second.connectionVersion),
          ),
        ).resolves.toEqual({ ok: true });
        expect(await system.secret.findMany({ where: { userId, kind } })).toEqual([]);
      } finally {
        await system.organization.deleteMany({ where: { spaces: { some: { id: spaceId } } } });
        await system.user.deleteMany({ where: { id: userId } });
        for (const db of [runtime, admin]) {
          await db.prisma.$disconnect();
          await db.pool.end();
        }
      }
    },
  );
});
