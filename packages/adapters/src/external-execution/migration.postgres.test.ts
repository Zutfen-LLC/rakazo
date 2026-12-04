import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { afterEach, describe, expect, it } from "vitest";
import { decideExternalExecution } from "./decisions.js";
import { externalDatabaseFixture, postgresAvailable } from "./postgres.test-support.js";

const describePostgres = postgresAvailable ? describe : describe.skip;
const tables = [
  "external_execution_obligations",
  "external_execution_actions",
  "external_execution_intents",
  "external_execution_decisions",
  "bots",
];
const quote = (name: string) => `"${name.replaceAll('"', '""')}"`;

describePostgres("external review backfill migration ownership (PostgreSQL)", () => {
  let f: Awaited<ReturnType<typeof externalDatabaseFixture>>;
  afterEach(async () => {
    await f?.close();
  });

  it("repairs delegated and blocked legacy subjects as a non-bypass owner and restores forced RLS", async () => {
    f = await externalDatabaseFixture();
    await f.enable();
    const expected: Array<{
      executionId: string;
      obligationId: string;
      actionId: string;
      state: string;
    }> = [];
    for (const kind of ["block", "redirect"] as const) {
      const receipt = await f.admit({ objective: `Legacy ${kind} work` });
      await f.dispatch(receipt.executionId);
      const review = (await f.review(receipt.executionId))!;
      const decision = await f.tenant(review.actor, () =>
        decideExternalExecution(f.deps, review.actor, `legacy-${kind}`, {
          ...review.input,
          kind,
          ...(kind === "redirect" ? { targetBotId: f.alternateBotId } : {}),
        }),
      );
      expect(decision.actionId).toBeTruthy();
      const action = await f.db.externalExecutionAction.findUniqueOrThrow({
        where: { id: decision.actionId },
      });
      expected.push({
        executionId: receipt.executionId,
        obligationId: review.input.obligationId,
        actionId: action.id,
        state: action.state,
      });
      await f.db.run.update({ where: { id: review.actor.runId }, data: { status: "completed" } });
    }
    await f.db.externalExecutionObligation.updateMany({ data: { activeSubjectKey: "primary" } });
    const role = `ea01_backfill_${process.pid}_${randomUUID().replaceAll("-", "")}`;
    const conn = await f.owner.pool.connect();
    const ownership = await conn.query<{ relname: string; owner: string }>(
      "SELECT c.relname, pg_get_userbyid(c.relowner) AS owner FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = 'public' AND c.relname = ANY($1)",
      [tables],
    );
    let roleCreated = false;
    try {
      await conn.query(`CREATE ROLE ${quote(role)} NOLOGIN NOSUPERUSER NOBYPASSRLS`);
      roleCreated = true;
      await conn.query(`GRANT SELECT ON ALL TABLES IN SCHEMA public TO ${quote(role)}`);
      for (const table of tables)
        await conn.query(`ALTER TABLE ${quote(table)} OWNER TO ${quote(role)}`);
      await conn.query(`SET ROLE ${quote(role)}`);
      const identity = await conn.query<{
        current_user: string;
        rolsuper: boolean;
        rolbypassrls: boolean;
      }>("SELECT current_user, rolsuper, rolbypassrls FROM pg_roles WHERE rolname = current_user");
      expect(identity.rows[0]).toEqual({
        current_user: role,
        rolsuper: false,
        rolbypassrls: false,
      });
      expect(
        (await conn.query("SELECT count(*)::int AS count FROM external_execution_obligations"))
          .rows[0].count,
      ).toBe(0);
      const sql = await readFile(
        new URL(
          "../../../db/prisma/migrations/20270110030000_external_execution_review_backfill/migration.sql",
          import.meta.url,
        ),
        "utf8",
      );
      const broken = sql.replace("COMMIT;", "SELECT 1 / 0; COMMIT;");
      await expect(conn.query(broken)).rejects.toMatchObject({ code: "22012" });
      await conn.query("ROLLBACK");
      const rolledBack = await conn.query<{ relname: string; relforcerowsecurity: boolean }>(
        "SELECT relname, relforcerowsecurity FROM pg_class WHERE relname = ANY($1)",
        [tables],
      );
      expect(rolledBack.rows).toHaveLength(tables.length);
      for (const table of rolledBack.rows)
        expect(table.relforcerowsecurity).toBe(table.relname !== "bots");
      await conn.query(sql);
      await conn.query("RESET ROLE");
      for (const item of expected) {
        expect(
          (
            await f.db.externalExecutionObligation.findUniqueOrThrow({
              where: { id: item.obligationId },
            })
          ).activeSubjectKey,
        ).toBe(item.actionId);
        expect(
          (await f.db.externalExecutionAction.findUniqueOrThrow({ where: { id: item.actionId } }))
            .state,
        ).toBe(item.state);
      }
      await conn.query(`SET ROLE ${quote(role)}`);
      await conn.query(sql);
      const policies = await conn.query<{
        relname: string;
        relrowsecurity: boolean;
        relforcerowsecurity: boolean;
      }>(
        "SELECT relname, relrowsecurity, relforcerowsecurity FROM pg_class WHERE relname = ANY($1)",
        [tables],
      );
      expect(policies.rows).toHaveLength(tables.length);
      for (const policy of policies.rows)
        expect(policy).toMatchObject({
          relrowsecurity: true,
          relforcerowsecurity: policy.relname !== "bots",
        });
      expect(
        (await conn.query("SELECT count(*)::int AS count FROM external_execution_obligations"))
          .rows[0].count,
      ).toBe(0);
      expect(
        (
          await f.app.pool.query(
            "SELECT count(*)::int AS count FROM external_execution_obligations",
          )
        ).rows[0].count,
      ).toBe(0);
      await conn.query("RESET ROLE");
      for (const item of expected) {
        expect(
          (
            await f.db.externalExecutionObligation.findUniqueOrThrow({
              where: { id: item.obligationId },
            })
          ).activeSubjectKey,
        ).toBe(item.actionId);
        if (item.state === "pending")
          expect((await f.review(item.executionId, item.actionId))?.actor.botId).toBe(
            f.alternateBotId,
          );
        else expect(await f.review(item.executionId)).toBeNull();
      }
    } finally {
      await conn.query("ROLLBACK");
      await conn.query("RESET ROLE");
      for (const table of ownership.rows)
        await conn.query(`ALTER TABLE ${quote(table.relname)} OWNER TO ${quote(table.owner)}`);
      if (roleCreated) {
        await conn.query(`REVOKE SELECT ON ALL TABLES IN SCHEMA public FROM ${quote(role)}`);
        await conn.query(`DROP ROLE ${quote(role)}`);
      }
      conn.release();
    }
  });
});
