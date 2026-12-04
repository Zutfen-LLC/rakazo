-- One authoritative review subject. Historical runs and decisions remain immutable.
ALTER TABLE external_execution_obligations ADD COLUMN "activeSubjectKey" TEXT DEFAULT 'primary';
UPDATE external_execution_obligations b SET "activeSubjectKey" = CASE
  WHEN b.state IN ('decided', 'superseded') THEN NULL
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

CREATE INDEX external_obligation_outstanding ON external_execution_obligations ("spaceId", "createdAt", id)
  WHERE "activeSubjectKey" IS NOT NULL AND state IN ('open', 'blocked', 'delegated');
CREATE INDEX external_execution_active_ticket ON external_executions ("spaceId", "ticketId") WHERE "outcomeVersion" = 0;

CREATE OR REPLACE FUNCTION external_execution_ticket_reassigned() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW."assigneeBotId" IS DISTINCT FROM OLD."assigneeBotId" THEN
    UPDATE external_execution_routing r SET "accountableBotId" = NEW."assigneeBotId", generation = generation + 1, "updatedAt" = now()
    WHERE r."executionId" IN (
      SELECT e.id FROM external_executions e WHERE e."spaceId" = NEW."spaceId" AND e."ticketId" = NEW.id AND e."outcomeVersion" = 0
      UNION
      SELECT e.id FROM external_execution_obligations b JOIN external_executions e ON e.id = b."executionId"
      WHERE b."spaceId" = NEW."spaceId" AND b."activeSubjectKey" IS NOT NULL AND b.state IN ('open', 'blocked', 'delegated') AND e."ticketId" = NEW.id
    );
  END IF;
  RETURN NEW;
END $$;

-- The encryption registry binds envelopes to a stable row id, including fixture journals.
ALTER TABLE external_execution_fixture_receipts ADD COLUMN id TEXT NOT NULL DEFAULT gen_random_uuid()::text;
CREATE UNIQUE INDEX external_execution_fixture_receipts_id_key ON external_execution_fixture_receipts (id);

-- Content budgets apply to plaintext at admission; sealed envelopes need room for encoding.
ALTER TABLE external_executions DROP CONSTRAINT external_executions_request_check;
ALTER TABLE external_executions ADD CHECK (octet_length(request::text) <= CASE WHEN request ? '$sealed' THEN 32768 ELSE 16384 END);
ALTER TABLE external_execution_outcomes DROP CONSTRAINT external_execution_outcomes_evidence_check;
ALTER TABLE external_execution_outcomes ADD CHECK (octet_length(evidence::text) <= CASE WHEN evidence ? '$sealed' THEN 8192 ELSE 4096 END);
ALTER TABLE external_execution_fixture_receipts DROP CONSTRAINT external_execution_fixture_receipts_observation_check;
ALTER TABLE external_execution_fixture_receipts ADD CHECK (octet_length(observation::text) <= CASE WHEN observation ? '$sealed' THEN 8192 ELSE 4096 END);
ALTER TABLE external_execution_decisions DROP CONSTRAINT external_execution_decisions_reason_check;
ALTER TABLE external_execution_decisions ADD CHECK (length(reason) BETWEEN 1 AND CASE WHEN reason LIKE 'rkz1:%' THEN 8192 ELSE 1000 END);
ALTER TABLE external_execution_actions DROP CONSTRAINT external_execution_actions_reason_check;
ALTER TABLE external_execution_actions ADD CHECK (length(reason) BETWEEN 1 AND CASE WHEN reason LIKE 'rkz1:%' THEN 8192 ELSE 1000 END);

-- Only the existing trusted content migration may reseal content. Digests, scope, identity and
-- every other immutable column remain fixed, including during data-key rotation or rollback.
CREATE OR REPLACE FUNCTION external_execution_immutable() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE content_column TEXT;
BEGIN
  IF app_rls_bypass() AND current_setting('app.content_rewrite', true) = 'on' THEN
    content_column := CASE TG_TABLE_NAME
      WHEN 'external_executions' THEN 'request'
      WHEN 'external_execution_outcomes' THEN 'evidence'
      WHEN 'external_execution_decisions' THEN 'reason'
      WHEN 'external_execution_fixture_receipts' THEN 'observation'
      ELSE NULL END;
    IF content_column IS NOT NULL AND (to_jsonb(NEW) - content_column) IS NOT DISTINCT FROM (to_jsonb(OLD) - content_column) THEN
      RETURN NEW;
    END IF;
  END IF;
  IF TG_TABLE_NAME = 'external_executions' THEN
    IF (to_jsonb(NEW) - ARRAY['state','outcomeVersion','updatedAt']) IS DISTINCT FROM (to_jsonb(OLD) - ARRAY['state','outcomeVersion','updatedAt']) THEN
      RAISE EXCEPTION 'External request and scope are immutable' USING ERRCODE = '23514';
    END IF;
  ELSIF TG_TABLE_NAME = 'external_execution_routing' THEN
    IF NEW."spaceId" <> OLD."spaceId" OR NEW."executionId" <> OLD."executionId" OR NEW.generation < OLD.generation OR (NEW."accountableBotId" IS DISTINCT FROM OLD."accountableBotId" AND NEW.generation <= OLD.generation) THEN
      RAISE EXCEPTION 'External routing must advance within its scope' USING ERRCODE = '23514';
    END IF;
  ELSE
    RAISE EXCEPTION 'External evidence and decisions are append only' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END $$;
