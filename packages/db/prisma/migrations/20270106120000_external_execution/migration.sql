-- Additive fixture-only execution authority. Existing runs and jobs retain their lifecycle.
CREATE TABLE "external_execution_policies" (
  "spaceId" TEXT NOT NULL PRIMARY KEY,
  "enabled" BOOLEAN NOT NULL DEFAULT false,
  "supervisorBotId" TEXT,
  "maxReviewRuns" INTEGER NOT NULL DEFAULT 3,
  "reviewTimeoutMs" INTEGER NOT NULL DEFAULT 900000,
  "updatedAt" TIMESTAMP(3) NOT NULL
);

CREATE TABLE "external_execution_grants" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "spaceId" TEXT NOT NULL,
  "botId" TEXT NOT NULL,
  "enabled" BOOLEAN NOT NULL DEFAULT false,
  "generation" INTEGER NOT NULL DEFAULT 1,
  "maxDurationMs" INTEGER NOT NULL DEFAULT 60000
);

CREATE UNIQUE INDEX "external_execution_grants_spaceId_botId_key" ON "external_execution_grants" ("spaceId", "botId");

CREATE TABLE "external_executions" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "spaceId" TEXT NOT NULL,
  "organizationId" TEXT NOT NULL,
  "userId" TEXT NOT NULL,
  "initiatingBotId" TEXT NOT NULL,
  "originatingRunId" TEXT NOT NULL,
  "originatingThreadId" TEXT NOT NULL,
  "originatingTaskId" TEXT NOT NULL,
  "ticketId" TEXT,
  "operationKey" TEXT NOT NULL,
  "request" JSONB NOT NULL,
  "requestDigest" TEXT NOT NULL,
  "grantGeneration" INTEGER NOT NULL,
  "deadline" TIMESTAMP(3) NOT NULL,
  "predecessorId" TEXT,
  "state" TEXT NOT NULL DEFAULT 'requested',
  "outcomeVersion" INTEGER NOT NULL DEFAULT 0,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL
);

CREATE UNIQUE INDEX "external_executions_operationKey_key" ON "external_executions" ("operationKey");

CREATE UNIQUE INDEX "external_executions_id_spaceId_key" ON "external_executions" ("id", "spaceId");

CREATE INDEX "external_executions_spaceId_ticketId_createdAt_idx" ON "external_executions" ("spaceId", "ticketId", "createdAt");

CREATE INDEX "external_executions_spaceId_initiatingBotId_requestDigest_idx" ON "external_executions" ("spaceId", "initiatingBotId", "requestDigest");

CREATE TABLE "external_execution_invocations" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "spaceId" TEXT NOT NULL,
  "runId" TEXT NOT NULL,
  "toolCallId" TEXT NOT NULL,
  "requestDigest" TEXT NOT NULL,
  "executionId" TEXT NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE UNIQUE INDEX "external_execution_invocations_runId_toolCallId_key" ON "external_execution_invocations" ("runId", "toolCallId");

CREATE TABLE "external_execution_routing" (
  "executionId" TEXT NOT NULL PRIMARY KEY,
  "spaceId" TEXT NOT NULL,
  "accountableBotId" TEXT,
  "generation" INTEGER NOT NULL DEFAULT 1,
  "updatedAt" TIMESTAMP(3) NOT NULL
);

CREATE TABLE "external_execution_attempts" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "spaceId" TEXT NOT NULL,
  "executionId" TEXT NOT NULL,
  "generation" BIGINT NOT NULL DEFAULT 0,
  "sendStartedAt" TIMESTAMP(3),
  "nativeId" TEXT,
  "state" TEXT NOT NULL DEFAULT 'ready',
  "effectCertainty" TEXT NOT NULL DEFAULT 'none_verified',
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL
);

CREATE UNIQUE INDEX "external_execution_attempts_executionId_key" ON "external_execution_attempts" ("executionId");

CREATE UNIQUE INDEX "external_execution_attempts_id_spaceId_key" ON "external_execution_attempts" ("id", "spaceId");

CREATE UNIQUE INDEX "external_execution_attempts_id_executionId_spaceId_key" ON "external_execution_attempts" ("id", "executionId", "spaceId");

CREATE TABLE "external_execution_intents" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "spaceId" TEXT NOT NULL,
  "executionId" TEXT NOT NULL,
  "kind" TEXT NOT NULL,
  "correlation" TEXT NOT NULL,
  "state" TEXT NOT NULL DEFAULT 'pending',
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL
);

CREATE UNIQUE INDEX "external_execution_intents_correlation_key" ON "external_execution_intents" ("correlation");

CREATE INDEX "external_execution_intents_state_updatedAt_id_idx" ON "external_execution_intents" ("state", "updatedAt", "id");

CREATE TABLE "external_execution_outcomes" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "spaceId" TEXT NOT NULL,
  "executionId" TEXT NOT NULL,
  "submissionId" TEXT NOT NULL,
  "version" INTEGER NOT NULL,
  "sourceVersion" TEXT NOT NULL,
  "digest" TEXT NOT NULL,
  "outcome" TEXT NOT NULL,
  "effectCertainty" TEXT NOT NULL,
  "evidence" JSONB NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE UNIQUE INDEX "external_execution_outcomes_executionId_version_key" ON "external_execution_outcomes" ("executionId", "version");

CREATE UNIQUE INDEX "external_execution_outcomes_submissionId_sourceVersion_key" ON "external_execution_outcomes" ("submissionId", "sourceVersion");

CREATE UNIQUE INDEX "external_execution_outcomes_id_executionId_spaceId_key" ON "external_execution_outcomes" ("id", "executionId", "spaceId");

CREATE TABLE "external_execution_obligations" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "spaceId" TEXT NOT NULL,
  "executionId" TEXT NOT NULL,
  "outcomeId" TEXT NOT NULL,
  "version" INTEGER NOT NULL,
  "routingGeneration" INTEGER NOT NULL,
  "state" TEXT NOT NULL DEFAULT 'open',
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL
);

CREATE UNIQUE INDEX "external_execution_obligations_outcomeId_key" ON "external_execution_obligations" ("outcomeId");

CREATE UNIQUE INDEX "external_execution_obligations_executionId_version_key" ON "external_execution_obligations" ("executionId", "version");

CREATE UNIQUE INDEX "external_execution_obligations_id_executionId_spaceId_key" ON "external_execution_obligations" ("id", "executionId", "spaceId");

CREATE INDEX "external_execution_obligations_state_updatedAt_id_idx" ON "external_execution_obligations" ("state", "updatedAt", "id");

CREATE TABLE "external_execution_review_runs" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "spaceId" TEXT NOT NULL,
  "executionId" TEXT NOT NULL,
  "obligationId" TEXT NOT NULL,
  "runId" TEXT NOT NULL,
  "routingGeneration" INTEGER NOT NULL,
  "subjectKey" TEXT NOT NULL DEFAULT 'primary',
  "ordinal" INTEGER NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE UNIQUE INDEX "external_execution_review_runs_runId_key" ON "external_execution_review_runs" ("runId");

CREATE UNIQUE INDEX "external_review_correlation_key" ON "external_execution_review_runs" ("obligationId", "subjectKey", "routingGeneration", "ordinal");

CREATE TABLE "external_execution_decisions" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "spaceId" TEXT NOT NULL,
  "executionId" TEXT NOT NULL,
  "obligationId" TEXT NOT NULL,
  "subjectKey" TEXT NOT NULL DEFAULT 'primary',
  "outcomeVersion" INTEGER NOT NULL,
  "routingGeneration" INTEGER NOT NULL,
  "runId" TEXT NOT NULL,
  "botId" TEXT NOT NULL,
  "toolCallId" TEXT NOT NULL,
  "digest" TEXT NOT NULL,
  "kind" TEXT NOT NULL,
  "reason" TEXT NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE UNIQUE INDEX "external_execution_decisions_runId_toolCallId_key" ON "external_execution_decisions" ("runId", "toolCallId");

CREATE UNIQUE INDEX "external_execution_decisions_obligationId_subjectKey_key" ON "external_execution_decisions" ("obligationId", "subjectKey");

CREATE UNIQUE INDEX "external_execution_decisions_id_executionId_spaceId_key" ON "external_execution_decisions" ("id", "executionId", "spaceId");

CREATE TABLE "external_execution_actions" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "spaceId" TEXT NOT NULL,
  "executionId" TEXT NOT NULL,
  "obligationId" TEXT NOT NULL,
  "decisionId" TEXT,
  "correlation" TEXT NOT NULL,
  "routingGeneration" INTEGER NOT NULL,
  "kind" TEXT NOT NULL,
  "state" TEXT NOT NULL DEFAULT 'pending',
  "ownerBotId" TEXT,
  "ownerUserId" TEXT,
  "restricted" BOOLEAN NOT NULL DEFAULT false,
  "reason" TEXT NOT NULL,
  "successorExecutionId" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL
);

CREATE UNIQUE INDEX "external_execution_actions_decisionId_key" ON "external_execution_actions" ("decisionId");

CREATE UNIQUE INDEX "external_execution_actions_correlation_key" ON "external_execution_actions" ("correlation");

CREATE UNIQUE INDEX "external_execution_actions_successorExecutionId_key" ON "external_execution_actions" ("successorExecutionId");

CREATE INDEX "external_execution_actions_obligationId_state_idx" ON "external_execution_actions" ("obligationId", "state");

CREATE TABLE "external_execution_fixture_receipts" (
  "submissionId" TEXT NOT NULL PRIMARY KEY,
  "spaceId" TEXT NOT NULL,
  "executionId" TEXT NOT NULL,
  "requestDigest" TEXT NOT NULL,
  "observation" JSONB NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);

ALTER TABLE external_execution_policies ADD CONSTRAINT external_policy_space_fk FOREIGN KEY ("spaceId") REFERENCES spaces(id) ON DELETE CASCADE;
ALTER TABLE external_execution_grants ADD CONSTRAINT external_grant_bot_fk FOREIGN KEY ("botId", "spaceId") REFERENCES bots(id, "spaceId") ON DELETE CASCADE;
ALTER TABLE external_executions ADD CONSTRAINT external_execution_space_fk FOREIGN KEY ("spaceId", "organizationId") REFERENCES spaces(id, "organizationId") ON DELETE RESTRICT;
ALTER TABLE external_executions ADD CONSTRAINT external_execution_predecessor_fk FOREIGN KEY ("predecessorId", "spaceId") REFERENCES external_executions(id, "spaceId") ON DELETE RESTRICT;
ALTER TABLE external_execution_invocations ADD CONSTRAINT external_invocation_execution_fk FOREIGN KEY ("executionId", "spaceId") REFERENCES external_executions(id, "spaceId") ON DELETE CASCADE;
ALTER TABLE external_execution_routing ADD CONSTRAINT external_routing_execution_fk FOREIGN KEY ("executionId", "spaceId") REFERENCES external_executions(id, "spaceId") ON DELETE CASCADE;
ALTER TABLE external_execution_attempts ADD CONSTRAINT external_attempt_execution_fk FOREIGN KEY ("executionId", "spaceId") REFERENCES external_executions(id, "spaceId") ON DELETE CASCADE;
ALTER TABLE external_execution_intents ADD CONSTRAINT external_intent_execution_fk FOREIGN KEY ("executionId", "spaceId") REFERENCES external_executions(id, "spaceId") ON DELETE CASCADE;
ALTER TABLE external_execution_outcomes ADD CONSTRAINT external_outcome_execution_fk FOREIGN KEY ("executionId", "spaceId") REFERENCES external_executions(id, "spaceId") ON DELETE CASCADE;
ALTER TABLE external_execution_obligations ADD CONSTRAINT external_obligation_execution_fk FOREIGN KEY ("executionId", "spaceId") REFERENCES external_executions(id, "spaceId") ON DELETE CASCADE;
ALTER TABLE external_execution_review_runs ADD CONSTRAINT external_review_execution_fk FOREIGN KEY ("executionId", "spaceId") REFERENCES external_executions(id, "spaceId") ON DELETE CASCADE;
ALTER TABLE external_execution_decisions ADD CONSTRAINT external_decision_execution_fk FOREIGN KEY ("executionId", "spaceId") REFERENCES external_executions(id, "spaceId") ON DELETE CASCADE;
ALTER TABLE external_execution_actions ADD CONSTRAINT external_action_execution_fk FOREIGN KEY ("executionId", "spaceId") REFERENCES external_executions(id, "spaceId") ON DELETE CASCADE;
ALTER TABLE external_execution_fixture_receipts ADD CONSTRAINT external_fixture_execution_fk FOREIGN KEY ("executionId", "spaceId") REFERENCES external_executions(id, "spaceId") ON DELETE CASCADE;

ALTER TABLE external_execution_outcomes ADD CONSTRAINT external_outcome_attempt_fk FOREIGN KEY ("submissionId", "executionId", "spaceId") REFERENCES external_execution_attempts(id, "executionId", "spaceId");
ALTER TABLE external_execution_obligations ADD CONSTRAINT external_obligation_outcome_fk FOREIGN KEY ("outcomeId", "executionId", "spaceId") REFERENCES external_execution_outcomes(id, "executionId", "spaceId");
ALTER TABLE external_execution_review_runs ADD CONSTRAINT external_review_obligation_fk FOREIGN KEY ("obligationId", "executionId", "spaceId") REFERENCES external_execution_obligations(id, "executionId", "spaceId");
ALTER TABLE external_execution_decisions ADD CONSTRAINT external_decision_obligation_fk FOREIGN KEY ("obligationId", "executionId", "spaceId") REFERENCES external_execution_obligations(id, "executionId", "spaceId");
ALTER TABLE external_execution_actions ADD CONSTRAINT external_action_obligation_fk FOREIGN KEY ("obligationId", "executionId", "spaceId") REFERENCES external_execution_obligations(id, "executionId", "spaceId");
ALTER TABLE external_execution_actions ADD CONSTRAINT external_action_decision_fk FOREIGN KEY ("decisionId", "executionId", "spaceId") REFERENCES external_execution_decisions(id, "executionId", "spaceId");
ALTER TABLE external_execution_actions ADD CONSTRAINT external_action_successor_fk FOREIGN KEY ("successorExecutionId", "spaceId") REFERENCES external_executions(id, "spaceId");
ALTER TABLE external_execution_fixture_receipts ADD CONSTRAINT external_fixture_attempt_fk FOREIGN KEY ("submissionId", "executionId", "spaceId") REFERENCES external_execution_attempts(id, "executionId", "spaceId");
ALTER TABLE external_executions ADD CHECK (octet_length(request::text) <= 16384), ADD CHECK (length("requestDigest") = 64), ADD CHECK ("outcomeVersion" >= 0);
ALTER TABLE external_execution_policies ADD CHECK ("maxReviewRuns" BETWEEN 1 AND 5), ADD CHECK ("reviewTimeoutMs" BETWEEN 1000 AND 86400000);
ALTER TABLE external_execution_grants ADD CHECK ("maxDurationMs" BETWEEN 1000 AND 60000), ADD CHECK (generation > 0);
ALTER TABLE external_execution_attempts ADD CHECK ("effectCertainty" IN ('none_verified','confirmed','partial','unknown'));
ALTER TABLE external_execution_outcomes ADD CHECK (outcome IN ('success','failure','cancel','unknown')), ADD CHECK ("effectCertainty" IN ('none_verified','confirmed','partial','unknown')), ADD CHECK (octet_length(evidence::text) <= 4096), ADD CHECK (length("sourceVersion") BETWEEN 1 AND 128);
ALTER TABLE external_execution_decisions ADD CHECK (length(reason) BETWEEN 1 AND 1000), ADD CHECK (kind IN ('accept','retry','redirect','request_review','block'));
ALTER TABLE external_execution_actions ADD CHECK (length(reason) BETWEEN 1 AND 1000), ADD CHECK (state IN ('pending','advanced','blocked'));
ALTER TABLE external_execution_fixture_receipts ADD CHECK (octet_length(observation::text) <= 4096);

-- Audit references survive deletion of the original run/bot/thread. Validate their scope on insert.
CREATE FUNCTION external_execution_scope_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_TABLE_NAME = 'external_executions' THEN
    IF NOT EXISTS (SELECT 1 FROM runs r WHERE r.id = NEW."originatingRunId" AND r."spaceId" = NEW."spaceId" AND r."botId" = NEW."initiatingBotId" AND r."threadId" = NEW."originatingThreadId" AND r."taskId" = NEW."originatingTaskId" AND r."userId" = NEW."userId")
       OR NOT EXISTS (SELECT 1 FROM bots WHERE id = NEW."initiatingBotId" AND "spaceId" = NEW."spaceId")
       OR NOT EXISTS (SELECT 1 FROM threads WHERE id = NEW."originatingThreadId" AND "spaceId" = NEW."spaceId")
       OR NOT EXISTS (SELECT 1 FROM tasks WHERE id = NEW."originatingTaskId" AND "spaceId" = NEW."spaceId" AND "botId" = NEW."initiatingBotId" AND "threadId" = NEW."originatingThreadId")
       OR (NEW."ticketId" IS NOT NULL AND NOT EXISTS (SELECT 1 FROM tickets WHERE id = NEW."ticketId" AND "spaceId" = NEW."spaceId")) THEN
      RAISE EXCEPTION 'External execution origin is outside its scope' USING ERRCODE = '23514';
    END IF;
  ELSIF TG_TABLE_NAME IN ('external_execution_invocations','external_execution_review_runs','external_execution_decisions') THEN
    IF NOT EXISTS (SELECT 1 FROM runs r WHERE r.id = NEW."runId" AND r."spaceId" = NEW."spaceId") THEN
      RAISE EXCEPTION 'External execution run is outside its scope' USING ERRCODE = '23514';
    END IF;
  ELSIF TG_TABLE_NAME = 'external_execution_routing' THEN
    IF NEW."accountableBotId" IS NOT NULL AND NOT EXISTS (SELECT 1 FROM bots WHERE id = NEW."accountableBotId" AND "spaceId" = NEW."spaceId") THEN
      RAISE EXCEPTION 'External execution owner is outside its scope' USING ERRCODE = '23514';
    END IF;
  ELSIF TG_TABLE_NAME = 'external_execution_actions' THEN
    IF NEW."ownerBotId" IS NOT NULL AND NOT EXISTS (SELECT 1 FROM bots WHERE id = NEW."ownerBotId" AND "spaceId" = NEW."spaceId") THEN
      RAISE EXCEPTION 'External successor owner is outside its scope' USING ERRCODE = '23514';
    END IF;
  ELSIF TG_TABLE_NAME = 'external_execution_policies' THEN
    IF NEW."supervisorBotId" IS NOT NULL AND NOT EXISTS (SELECT 1 FROM bots WHERE id = NEW."supervisorBotId" AND "spaceId" = NEW."spaceId") THEN
      RAISE EXCEPTION 'External supervisor is outside its scope' USING ERRCODE = '23514';
    END IF;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER external_scope BEFORE INSERT ON external_executions FOR EACH ROW EXECUTE FUNCTION external_execution_scope_guard();
CREATE TRIGGER external_scope BEFORE INSERT ON external_execution_invocations FOR EACH ROW EXECUTE FUNCTION external_execution_scope_guard();
CREATE TRIGGER external_scope BEFORE INSERT ON external_execution_review_runs FOR EACH ROW EXECUTE FUNCTION external_execution_scope_guard();
CREATE TRIGGER external_scope BEFORE INSERT ON external_execution_decisions FOR EACH ROW EXECUTE FUNCTION external_execution_scope_guard();
CREATE TRIGGER external_scope BEFORE INSERT ON external_execution_routing FOR EACH ROW EXECUTE FUNCTION external_execution_scope_guard();
CREATE TRIGGER external_scope BEFORE INSERT ON external_execution_actions FOR EACH ROW EXECUTE FUNCTION external_execution_scope_guard();
CREATE TRIGGER external_scope BEFORE INSERT ON external_execution_policies FOR EACH ROW EXECUTE FUNCTION external_execution_scope_guard();

CREATE FUNCTION external_execution_immutable() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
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
CREATE TRIGGER external_request_immutable BEFORE UPDATE ON external_executions FOR EACH ROW EXECUTE FUNCTION external_execution_immutable();
CREATE TRIGGER external_route_immutable BEFORE UPDATE ON external_execution_routing FOR EACH ROW EXECUTE FUNCTION external_execution_immutable();
CREATE TRIGGER external_append_only BEFORE UPDATE ON external_execution_invocations FOR EACH ROW EXECUTE FUNCTION external_execution_immutable();
CREATE TRIGGER external_append_only BEFORE UPDATE ON external_execution_outcomes FOR EACH ROW EXECUTE FUNCTION external_execution_immutable();
CREATE TRIGGER external_append_only BEFORE UPDATE ON external_execution_decisions FOR EACH ROW EXECUTE FUNCTION external_execution_immutable();
CREATE TRIGGER external_append_only BEFORE UPDATE ON external_execution_fixture_receipts FOR EACH ROW EXECUTE FUNCTION external_execution_immutable();
CREATE TRIGGER external_append_only BEFORE UPDATE ON external_execution_review_runs FOR EACH ROW EXECUTE FUNCTION external_execution_immutable();

-- Ticket mutation already locks the ticket. It never takes a thread lock after this trigger.
CREATE FUNCTION external_execution_ticket_reassigned() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW."assigneeBotId" IS DISTINCT FROM OLD."assigneeBotId" THEN
    UPDATE external_execution_routing r SET "accountableBotId" = NEW."assigneeBotId", generation = generation + 1, "updatedAt" = now()
    FROM external_executions e WHERE r."executionId" = e.id AND e."ticketId" = NEW.id;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER external_ticket_reassigned AFTER UPDATE OF "assigneeBotId" ON tickets FOR EACH ROW EXECUTE FUNCTION external_execution_ticket_reassigned();

CREATE FUNCTION external_execution_custody_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW."organizationId" IS DISTINCT FROM OLD."organizationId" AND EXISTS (SELECT 1 FROM external_executions WHERE "spaceId" = OLD.id) THEN
    RAISE EXCEPTION 'External execution custody prevents Space transfer' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER external_custody BEFORE UPDATE OF "organizationId" ON spaces FOR EACH ROW EXECUTE FUNCTION external_execution_custody_guard();
ALTER TABLE external_execution_policies ENABLE ROW LEVEL SECURITY;
ALTER TABLE external_execution_policies FORCE ROW LEVEL SECURITY;
CREATE POLICY external_execution_policies_tenant ON external_execution_policies USING ("spaceId" = NULLIF(current_setting('app.space_id', true), '') AND EXISTS (SELECT 1 FROM space_members m WHERE m."spaceId" = external_execution_policies."spaceId" AND m."userId" = NULLIF(current_setting('app.user_id', true), '')));
CREATE POLICY external_execution_policies_system ON external_execution_policies USING ((SELECT app_rls_bypass()));
ALTER TABLE external_execution_grants ENABLE ROW LEVEL SECURITY;
ALTER TABLE external_execution_grants FORCE ROW LEVEL SECURITY;
CREATE POLICY external_execution_grants_tenant ON external_execution_grants USING ("spaceId" = NULLIF(current_setting('app.space_id', true), '') AND EXISTS (SELECT 1 FROM space_members m WHERE m."spaceId" = external_execution_grants."spaceId" AND m."userId" = NULLIF(current_setting('app.user_id', true), '')));
CREATE POLICY external_execution_grants_system ON external_execution_grants USING ((SELECT app_rls_bypass()));
ALTER TABLE external_executions ENABLE ROW LEVEL SECURITY;
ALTER TABLE external_executions FORCE ROW LEVEL SECURITY;
CREATE POLICY external_executions_tenant ON external_executions USING ("spaceId" = NULLIF(current_setting('app.space_id', true), '') AND EXISTS (SELECT 1 FROM space_members m WHERE m."spaceId" = external_executions."spaceId" AND m."userId" = NULLIF(current_setting('app.user_id', true), '')));
CREATE POLICY external_executions_system ON external_executions USING ((SELECT app_rls_bypass()));
ALTER TABLE external_execution_invocations ENABLE ROW LEVEL SECURITY;
ALTER TABLE external_execution_invocations FORCE ROW LEVEL SECURITY;
CREATE POLICY external_execution_invocations_tenant ON external_execution_invocations USING ("spaceId" = NULLIF(current_setting('app.space_id', true), '') AND EXISTS (SELECT 1 FROM space_members m WHERE m."spaceId" = external_execution_invocations."spaceId" AND m."userId" = NULLIF(current_setting('app.user_id', true), '')));
CREATE POLICY external_execution_invocations_system ON external_execution_invocations USING ((SELECT app_rls_bypass()));
ALTER TABLE external_execution_routing ENABLE ROW LEVEL SECURITY;
ALTER TABLE external_execution_routing FORCE ROW LEVEL SECURITY;
CREATE POLICY external_execution_routing_tenant ON external_execution_routing USING ("spaceId" = NULLIF(current_setting('app.space_id', true), '') AND EXISTS (SELECT 1 FROM space_members m WHERE m."spaceId" = external_execution_routing."spaceId" AND m."userId" = NULLIF(current_setting('app.user_id', true), '')));
CREATE POLICY external_execution_routing_system ON external_execution_routing USING ((SELECT app_rls_bypass()));
ALTER TABLE external_execution_attempts ENABLE ROW LEVEL SECURITY;
ALTER TABLE external_execution_attempts FORCE ROW LEVEL SECURITY;
CREATE POLICY external_execution_attempts_tenant ON external_execution_attempts USING ("spaceId" = NULLIF(current_setting('app.space_id', true), '') AND EXISTS (SELECT 1 FROM space_members m WHERE m."spaceId" = external_execution_attempts."spaceId" AND m."userId" = NULLIF(current_setting('app.user_id', true), '')));
CREATE POLICY external_execution_attempts_system ON external_execution_attempts USING ((SELECT app_rls_bypass()));
ALTER TABLE external_execution_intents ENABLE ROW LEVEL SECURITY;
ALTER TABLE external_execution_intents FORCE ROW LEVEL SECURITY;
CREATE POLICY external_execution_intents_tenant ON external_execution_intents USING ("spaceId" = NULLIF(current_setting('app.space_id', true), '') AND EXISTS (SELECT 1 FROM space_members m WHERE m."spaceId" = external_execution_intents."spaceId" AND m."userId" = NULLIF(current_setting('app.user_id', true), '')));
CREATE POLICY external_execution_intents_system ON external_execution_intents USING ((SELECT app_rls_bypass()));
ALTER TABLE external_execution_outcomes ENABLE ROW LEVEL SECURITY;
ALTER TABLE external_execution_outcomes FORCE ROW LEVEL SECURITY;
CREATE POLICY external_execution_outcomes_tenant ON external_execution_outcomes USING ("spaceId" = NULLIF(current_setting('app.space_id', true), '') AND EXISTS (SELECT 1 FROM space_members m WHERE m."spaceId" = external_execution_outcomes."spaceId" AND m."userId" = NULLIF(current_setting('app.user_id', true), '')));
CREATE POLICY external_execution_outcomes_system ON external_execution_outcomes USING ((SELECT app_rls_bypass()));
ALTER TABLE external_execution_obligations ENABLE ROW LEVEL SECURITY;
ALTER TABLE external_execution_obligations FORCE ROW LEVEL SECURITY;
CREATE POLICY external_execution_obligations_tenant ON external_execution_obligations USING ("spaceId" = NULLIF(current_setting('app.space_id', true), '') AND EXISTS (SELECT 1 FROM space_members m WHERE m."spaceId" = external_execution_obligations."spaceId" AND m."userId" = NULLIF(current_setting('app.user_id', true), '')));
CREATE POLICY external_execution_obligations_system ON external_execution_obligations USING ((SELECT app_rls_bypass()));
ALTER TABLE external_execution_review_runs ENABLE ROW LEVEL SECURITY;
ALTER TABLE external_execution_review_runs FORCE ROW LEVEL SECURITY;
CREATE POLICY external_execution_review_runs_tenant ON external_execution_review_runs USING ("spaceId" = NULLIF(current_setting('app.space_id', true), '') AND EXISTS (SELECT 1 FROM space_members m WHERE m."spaceId" = external_execution_review_runs."spaceId" AND m."userId" = NULLIF(current_setting('app.user_id', true), '')));
CREATE POLICY external_execution_review_runs_system ON external_execution_review_runs USING ((SELECT app_rls_bypass()));
ALTER TABLE external_execution_decisions ENABLE ROW LEVEL SECURITY;
ALTER TABLE external_execution_decisions FORCE ROW LEVEL SECURITY;
CREATE POLICY external_execution_decisions_tenant ON external_execution_decisions USING ("spaceId" = NULLIF(current_setting('app.space_id', true), '') AND EXISTS (SELECT 1 FROM space_members m WHERE m."spaceId" = external_execution_decisions."spaceId" AND m."userId" = NULLIF(current_setting('app.user_id', true), '')));
CREATE POLICY external_execution_decisions_system ON external_execution_decisions USING ((SELECT app_rls_bypass()));
ALTER TABLE external_execution_actions ENABLE ROW LEVEL SECURITY;
ALTER TABLE external_execution_actions FORCE ROW LEVEL SECURITY;
CREATE POLICY external_execution_actions_tenant ON external_execution_actions USING ("spaceId" = NULLIF(current_setting('app.space_id', true), '') AND EXISTS (SELECT 1 FROM space_members m WHERE m."spaceId" = external_execution_actions."spaceId" AND m."userId" = NULLIF(current_setting('app.user_id', true), '')));
CREATE POLICY external_execution_actions_system ON external_execution_actions USING ((SELECT app_rls_bypass()));
ALTER TABLE external_execution_fixture_receipts ENABLE ROW LEVEL SECURITY;
ALTER TABLE external_execution_fixture_receipts FORCE ROW LEVEL SECURITY;
CREATE POLICY external_execution_fixture_receipts_tenant ON external_execution_fixture_receipts USING ("spaceId" = NULLIF(current_setting('app.space_id', true), '') AND EXISTS (SELECT 1 FROM space_members m WHERE m."spaceId" = external_execution_fixture_receipts."spaceId" AND m."userId" = NULLIF(current_setting('app.user_id', true), '')));
CREATE POLICY external_execution_fixture_receipts_system ON external_execution_fixture_receipts USING ((SELECT app_rls_bypass()));

ALTER TABLE external_executions ADD CONSTRAINT external_invocation_binding FOREIGN KEY ("operationKey") REFERENCES external_execution_invocations(id) DEFERRABLE INITIALLY DEFERRED;
CREATE TRIGGER external_scope_update BEFORE UPDATE ON external_execution_routing FOR EACH ROW EXECUTE FUNCTION external_execution_scope_guard();
CREATE TRIGGER external_policy_scope_update BEFORE UPDATE ON external_execution_policies FOR EACH ROW EXECUTE FUNCTION external_execution_scope_guard();
ALTER TABLE external_execution_invocations ADD CHECK (length("toolCallId") BETWEEN 1 AND 512), ADD CHECK (length("requestDigest") = 64);
ALTER TABLE external_execution_intents ADD CHECK (kind IN ('dispatch','stop','review','action')), ADD CHECK (state IN ('pending','completed')), ADD CHECK (length(correlation) <= 512);
ALTER TABLE external_execution_outcomes ADD CHECK (length(digest) = 64);

-- Deferred checks keep every committed evidence version attached to its one logical review.
CREATE FUNCTION external_execution_obligation_required() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF EXISTS (SELECT 1 FROM external_execution_outcomes o WHERE o.id = NEW.id)
     AND NOT EXISTS (SELECT 1 FROM external_execution_obligations b WHERE b."outcomeId" = NEW.id AND b.version = NEW.version) THEN
    RAISE EXCEPTION 'External outcome requires its review obligation in the same transaction' USING ERRCODE = '23514';
  END IF;
  RETURN NULL;
END $$;
CREATE CONSTRAINT TRIGGER external_obligation_required AFTER INSERT ON external_execution_outcomes DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION external_execution_obligation_required();

CREATE FUNCTION external_execution_successor_required() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE decision record;
BEGIN
  SELECT * INTO decision FROM external_execution_decisions WHERE id = NEW.id;
  IF NOT FOUND THEN RETURN NULL; END IF;
  IF decision.kind <> 'accept' AND NOT EXISTS (SELECT 1 FROM external_execution_actions a WHERE a."decisionId" = decision.id AND (a.state = 'blocked' OR a."successorExecutionId" IS NOT NULL OR EXISTS (SELECT 1 FROM external_execution_intents i WHERE i.correlation = 'action:' || a.id))) THEN
    RAISE EXCEPTION 'External decision requires executable successor work or an owned blocked disposition' USING ERRCODE = '23514';
  END IF;
  RETURN NULL;
END $$;
CREATE CONSTRAINT TRIGGER external_successor_required AFTER INSERT ON external_execution_decisions DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION external_execution_successor_required();

CREATE FUNCTION external_execution_child_immutable() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_TABLE_NAME = 'external_execution_grants' THEN
    IF NEW."spaceId" <> OLD."spaceId" OR NEW."botId" <> OLD."botId" OR NEW.id <> OLD.id OR NEW.generation < OLD.generation
       OR ((NEW.enabled, NEW."maxDurationMs") IS DISTINCT FROM (OLD.enabled, OLD."maxDurationMs") AND NEW.generation <= OLD.generation) THEN
      RAISE EXCEPTION 'External grants keep scope and advance their generation' USING ERRCODE = '23514';
    END IF;
  ELSIF TG_TABLE_NAME = 'external_execution_policies' THEN
    IF NEW."spaceId" <> OLD."spaceId" THEN RAISE EXCEPTION 'External policy scope is immutable' USING ERRCODE = '23514'; END IF;
  ELSE
    IF NEW."spaceId" <> OLD."spaceId" OR NEW."executionId" <> OLD."executionId" OR NEW.id <> OLD.id THEN
      RAISE EXCEPTION 'External child identity and scope are immutable' USING ERRCODE = '23514';
    END IF;
    IF TG_TABLE_NAME = 'external_execution_intents' THEN
      IF NEW.kind <> OLD.kind OR NEW.correlation <> OLD.correlation THEN
        RAISE EXCEPTION 'External intent identity is immutable' USING ERRCODE = '23514';
      END IF;
    ELSIF TG_TABLE_NAME = 'external_execution_attempts' THEN
      IF (OLD."nativeId" IS NOT NULL AND NEW."nativeId" IS DISTINCT FROM OLD."nativeId") OR NEW.generation < OLD.generation OR (OLD."sendStartedAt" IS NOT NULL AND NEW."sendStartedAt" IS DISTINCT FROM OLD."sendStartedAt") THEN
        RAISE EXCEPTION 'External send markers cannot be reset' USING ERRCODE = '23514';
      END IF;
    ELSIF TG_TABLE_NAME = 'external_execution_obligations' THEN
      IF NEW."outcomeId" <> OLD."outcomeId" OR NEW.version <> OLD.version THEN
        RAISE EXCEPTION 'External obligation evidence is immutable' USING ERRCODE = '23514';
      END IF;
    ELSIF TG_TABLE_NAME = 'external_execution_actions' THEN
      IF NEW."obligationId" <> OLD."obligationId" OR NEW."decisionId" IS DISTINCT FROM OLD."decisionId" OR NEW.correlation <> OLD.correlation OR (OLD."successorExecutionId" IS NOT NULL AND NEW."successorExecutionId" IS DISTINCT FROM OLD."successorExecutionId") THEN
        RAISE EXCEPTION 'External successor correlation is immutable' USING ERRCODE = '23514';
      END IF;
    END IF;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER external_child_immutable BEFORE UPDATE ON external_execution_grants FOR EACH ROW EXECUTE FUNCTION external_execution_child_immutable();
CREATE TRIGGER external_child_immutable BEFORE UPDATE ON external_execution_policies FOR EACH ROW EXECUTE FUNCTION external_execution_child_immutable();
CREATE TRIGGER external_child_immutable BEFORE UPDATE ON external_execution_attempts FOR EACH ROW EXECUTE FUNCTION external_execution_child_immutable();
CREATE TRIGGER external_child_immutable BEFORE UPDATE ON external_execution_intents FOR EACH ROW EXECUTE FUNCTION external_execution_child_immutable();
CREATE TRIGGER external_child_immutable BEFORE UPDATE ON external_execution_obligations FOR EACH ROW EXECUTE FUNCTION external_execution_child_immutable();
CREATE TRIGGER external_child_immutable BEFORE UPDATE ON external_execution_actions FOR EACH ROW EXECUTE FUNCTION external_execution_child_immutable();
CREATE TRIGGER external_action_scope_update BEFORE UPDATE ON external_execution_actions FOR EACH ROW EXECUTE FUNCTION external_execution_scope_guard();
