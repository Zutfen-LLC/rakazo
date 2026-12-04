import { readFile } from "node:fs/promises";
import { afterEach, describe, expect, it } from "vitest";
import { externalDatabaseFixture, postgresAvailable } from "./postgres.test-support.js";

const describePostgres = postgresAvailable ? describe : describe.skip;
describePostgres("external history predecessor access path (PostgreSQL)", () => {
  let f: Awaited<ReturnType<typeof externalDatabaseFixture>>;
  afterEach(async () => {
    await f?.close();
  });

  it("indexes descendant lookup among unrelated durable receipt history without changing tenant policy", async () => {
    f = await externalDatabaseFixture();
    await f.enable();
    const first = await f.admit();
    await f.dispatch(first.executionId);
    await f.admit({
      repeat: {
        executionId: first.executionId,
        outcomeVersion: 1,
        effectCertainty: "confirmed",
        reason: "Intentional occurrence",
      },
    });
    for (let n = 0; n < 128; n++) await f.admit({ objective: `Unrelated historical receipt ${n}` });
    const conn = await f.owner.pool.connect();
    try {
      // This file owns its disposable database copy. Remove only this candidate index for RED.
      await conn.query("DROP INDEX IF EXISTS external_execution_predecessor_lookup");
      await conn.query("ANALYZE external_executions");
      const explain = () =>
        conn.query(
          'EXPLAIN (FORMAT JSON) SELECT id FROM external_executions WHERE "spaceId" = $1 AND "predecessorId" = $2',
          [f.a.spaceId, first.executionId],
        );
      const before = JSON.stringify((await explain()).rows);
      expect(before).not.toContain("external_execution_predecessor_lookup");
      const sql = await readFile(
        new URL(
          "../../../db/prisma/migrations/20270110040000_external_execution_predecessor_lookup/migration.sql",
          import.meta.url,
        ),
        "utf8",
      );
      await conn.query(sql);
      await conn.query(sql);
      await conn.query("ANALYZE external_executions");
      const after = JSON.stringify((await explain()).rows);
      expect(after).toContain("external_execution_predecessor_lookup");
      const policy = await conn.query(
        "SELECT relrowsecurity, relforcerowsecurity FROM pg_class WHERE oid = 'external_executions'::regclass",
      );
      expect(policy.rows[0]).toEqual({ relrowsecurity: true, relforcerowsecurity: true });
    } finally {
      conn.release();
    }
  });
});
