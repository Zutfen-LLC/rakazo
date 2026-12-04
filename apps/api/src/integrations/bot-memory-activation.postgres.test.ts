import { randomBytes } from "node:crypto";
import {
  botMemoryActivationStatus,
  checkBotMemoryRuntimeBeforeMigration,
  createDb,
  createPool,
  provisionRuntimeRole,
} from "@rakazo/db";
import { describe, expect, it } from "vitest";
import { databaseActivationReady } from "./bot-memory-provider-config.js";

const disposableUrl = process.env.R01_ACTIVATION_DISPOSABLE_DATABASE_URL;
const describeDisposable = disposableUrl ? describe : describe.skip;

describeDisposable("bot memory database cutover", () => {
  it("requires database-owner approval, retired login, and no remaining legacy session", async () => {
    const original = new URL(disposableUrl!);
    if (original.hostname !== "127.0.0.1" || original.pathname !== "/r01_activation_fixture") {
      throw new Error("The cutover test requires its own explicitly named loopback database");
    }
    const suffix = randomBytes(6).toString("hex");
    const next = `r01_new_${suffix}`;
    const legacy = `r01_legacy_${suffix}`;
    const password = randomBytes(18).toString("hex");
    const admin = createPool(disposableUrl!);
    const url = (login: string) => {
      const target = new URL(original);
      target.username = login;
      target.password = password;
      return target.toString();
    };
    const newer = createDb(url(next), { encryptContent: false });
    const older = createPool(url(legacy));
    let olderClosed = false;
    try {
      await admin.query(`CREATE ROLE ${next} LOGIN PASSWORD '${password}' NOINHERIT`);
      await admin.query(`CREATE ROLE ${legacy} LOGIN PASSWORD '${password}' NOINHERIT`);
      // Historical login defaults are writable by that login, not provenance.
      await admin.query(
        "ALTER ROLE rakazo_app IN DATABASE r01_activation_fixture " +
          "SET rakazo.bot_memory_fresh_runtime_role TO 'rakazo_runtime'",
      );
      await expect(botMemoryActivationStatus(newer.prisma)).resolves.toBe("cutover-required");
      await admin.query(
        "ALTER ROLE rakazo_app IN DATABASE r01_activation_fixture " +
          "RESET rakazo.bot_memory_fresh_runtime_role",
      );
      await expect(databaseActivationReady(newer.prisma)).resolves.toBe(false);
      await older.query("SELECT 1");
      await admin.query(
        `ALTER DATABASE r01_activation_fixture SET rakazo.bot_memory_runtime_role TO '${next}'`,
      );
      await admin.query(
        `ALTER DATABASE r01_activation_fixture SET rakazo.bot_memory_legacy_roles TO '${legacy}'`,
      );
      await expect(databaseActivationReady(newer.prisma)).resolves.toBe(false);
      await expect(botMemoryActivationStatus(newer.prisma)).resolves.toBe("legacy-not-retired");
      await expect(
        checkBotMemoryRuntimeBeforeMigration(disposableUrl!, url(next), next),
      ).rejects.toThrow("still has LOGIN, or has open sessions");
      await admin.query(`ALTER ROLE ${legacy} NOLOGIN`);
      await expect(databaseActivationReady(newer.prisma)).resolves.toBe(false);
      await expect(
        checkBotMemoryRuntimeBeforeMigration(disposableUrl!, url(next), next),
      ).rejects.toThrow("still has LOGIN, or has open sessions");
      await older.end();
      olderClosed = true;
      await expect(databaseActivationReady(newer.prisma)).resolves.toBe(true);
      const queryPasswordUrl = new URL(url(next));
      queryPasswordUrl.searchParams.set("password", queryPasswordUrl.password);
      queryPasswordUrl.password = "";
      await expect(
        checkBotMemoryRuntimeBeforeMigration(disposableUrl!, queryPasswordUrl.href, next),
      ).resolves.toBeUndefined();
      // Older cutovers may select their role in a DATABASE_URL override rather than the new setting.
      await expect(
        checkBotMemoryRuntimeBeforeMigration(disposableUrl!, queryPasswordUrl.href, "rakazo_app"),
      ).resolves.toBeUndefined();
      await expect(provisionRuntimeRole(disposableUrl!, url(legacy))).rejects.toThrow(
        "differs from the database's designated runtime",
      );
      const restart = createPool(url(legacy));
      try {
        await expect(restart.query("SELECT 1")).rejects.toMatchObject({ code: "28000" });
      } finally {
        await restart.end();
      }
    } finally {
      if (!olderClosed) await older.end();
      await newer.pool.end();
      await admin.query(
        "ALTER DATABASE r01_activation_fixture RESET rakazo.bot_memory_runtime_role",
      );
      await admin.query(
        "ALTER DATABASE r01_activation_fixture RESET rakazo.bot_memory_legacy_roles",
      );
      await admin.query(`DROP ROLE IF EXISTS ${legacy}, ${next}`);
      await admin.end();
    }
  });
});
