BEGIN;
-- The migration owner is trusted but need not be a superuser or BYPASSRLS role.
-- NO FORCE changes only owner access, not runtime tenant policies. DDL locks and this
-- transaction keep the owner-only maintenance window invisible to other sessions.
ALTER TABLE external_execution_obligations NO FORCE ROW LEVEL SECURITY;
ALTER TABLE external_execution_actions NO FORCE ROW LEVEL SECURITY;
ALTER TABLE external_execution_intents NO FORCE ROW LEVEL SECURITY;
ALTER TABLE external_execution_decisions NO FORCE ROW LEVEL SECURITY;
-- Repair review authority left by the initial correction backfill.
UPDATE external_execution_obligations b SET "activeSubjectKey" = CASE
  WHEN b.state IN ('decided', 'superseded') THEN NULL
  WHEN b."activeSubjectKey" <> 'primary' AND EXISTS (
    SELECT 1 FROM external_execution_actions a WHERE a.id = b."activeSubjectKey" AND a."obligationId" = b.id AND a.state IN ('pending', 'blocked')
  ) THEN b."activeSubjectKey"
  WHEN EXISTS (SELECT 1 FROM external_execution_actions a WHERE a."obligationId" = b.id AND a.state IN ('pending', 'blocked'))
    THEN (SELECT a.id FROM external_execution_actions a WHERE a."obligationId" = b.id AND a.state IN ('pending', 'blocked') ORDER BY a."createdAt" DESC, a.id DESC LIMIT 1)
  WHEN EXISTS (SELECT 1 FROM external_execution_decisions d WHERE d."obligationId" = b.id AND d.kind = 'retry') THEN NULL
  ELSE 'primary' END;
UPDATE external_execution_actions a SET state = 'advanced'
FROM external_execution_obligations b WHERE a."obligationId" = b.id AND a.state IN ('pending', 'blocked') AND a.id IS DISTINCT FROM b."activeSubjectKey";
UPDATE external_execution_intents i SET state = 'completed'
FROM external_execution_obligations b WHERE i."executionId" = b."executionId" AND i.state = 'pending'
AND ((i.correlation = 'review:' || b.id AND b."activeSubjectKey" IS DISTINCT FROM 'primary')
  OR (EXISTS (SELECT 1 FROM external_execution_actions a WHERE a."obligationId" = b.id AND i.correlation = 'action:' || a.id AND a.id IS DISTINCT FROM b."activeSubjectKey")));
ALTER TABLE external_execution_obligations FORCE ROW LEVEL SECURITY;
ALTER TABLE external_execution_actions FORCE ROW LEVEL SECURITY;
ALTER TABLE external_execution_intents FORCE ROW LEVEL SECURITY;
ALTER TABLE external_execution_decisions FORCE ROW LEVEL SECURITY;
COMMIT;
