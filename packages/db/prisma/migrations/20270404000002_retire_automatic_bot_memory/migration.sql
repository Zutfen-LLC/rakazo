ALTER TABLE "space_memory_provisioning" ADD COLUMN "applicationKey" TEXT;
ALTER TABLE "bot_memory_provisioning"
  ADD COLUMN "portalOrigin" TEXT,
  ADD COLUMN "tenantId" TEXT,
  ADD COLUMN "applicationKey" TEXT,
  ADD COLUMN "principalId" TEXT;

CREATE TABLE "bot_memory_retirements" (
  "botId" TEXT PRIMARY KEY,
  "spaceId" TEXT NOT NULL,
  "externalId" TEXT NOT NULL,
  "portalOrigin" TEXT,
  "tenantId" TEXT,
  "applicationKey" TEXT,
  "principalId" TEXT,
  "retiredAt" TIMESTAMP(3)
);
ALTER TABLE "bot_memory_retirements" ENABLE ROW LEVEL SECURITY;
CREATE POLICY bot_memory_retirements_tenant ON "bot_memory_retirements"
  USING ("spaceId" = NULLIF(current_setting('app.space_id', true), ''));
CREATE POLICY bot_memory_retirements_system ON "bot_memory_retirements"
  USING (current_setting('app.rls_bypass', true) = 'on');

-- Bot deletion retains only the historical writes made with its managed principal.
-- Manual and shared memory still honor the person's deletion choice.
CREATE OR REPLACE FUNCTION request_removed_bot_memory_history() RETURNS trigger LANGUAGE plpgsql AS $retire$
DECLARE
  origin_id TEXT;
BEGIN
  IF NEW."memoriesPreserved" THEN RETURN NEW; END IF;
  FOR origin_id IN
    UPDATE memory_history_writes AS origin SET "cleanupState" = 'pending'
    WHERE origin."spaceId" = NEW."spaceId" AND origin."botId" = NEW.id AND origin."cleanupState" = 'live'
      AND NOT EXISTS (
        SELECT 1 FROM bot_memory_retirements AS retirement
        WHERE retirement."botId" = origin."botId" AND retirement."spaceId" = origin."spaceId"
          AND origin.provider = 'engram'
          AND origin.settings->>'bindingTenant' = retirement."tenantId"
          AND origin.settings->>'bindingPrincipal' = retirement."principalId"
      )
    RETURNING origin.id
  LOOP
    IF to_regnamespace('graphile_worker') IS NOT NULL THEN
      PERFORM graphile_worker.add_job(
        'memory.remove-retired-history', json_build_object('originId', origin_id),
        job_key => 'memory.remove-retired-history:' || origin_id,
        run_at => now() + interval '50 seconds', max_attempts => 12
      );
    END IF;
  END LOOP;
  RETURN NEW;
END;
$retire$;

CREATE OR REPLACE FUNCTION request_retired_memory_history() RETURNS trigger LANGUAGE plpgsql AS $retire$
DECLARE
  origin_id TEXT;
BEGIN
  IF TG_OP = 'DELETE' AND OLD."botId" IS NOT NULL AND EXISTS (
    SELECT 1 FROM bot_deletions
    WHERE id = OLD."botId" AND "spaceId" = OLD."spaceId" AND "memoriesPreserved"
  ) THEN
    RETURN OLD;
  END IF;
  FOR origin_id IN
    UPDATE memory_history_writes AS origin SET "cleanupState" = 'pending'
    WHERE origin."spaceId" = OLD."spaceId" AND origin."threadId" = OLD.id AND origin."cleanupState" = 'live'
      AND (TG_OP = 'DELETE' OR origin.generation < NEW."historyCompactionGeneration")
      AND (TG_OP <> 'DELETE' OR NOT EXISTS (
        SELECT 1 FROM bot_memory_retirements AS retirement
        WHERE retirement."botId" = origin."botId" AND retirement."spaceId" = origin."spaceId"
          AND origin.provider = 'engram'
          AND origin.settings->>'bindingTenant' = retirement."tenantId"
          AND origin.settings->>'bindingPrincipal' = retirement."principalId"
      ))
    RETURNING origin.id
  LOOP
    IF to_regnamespace('graphile_worker') IS NOT NULL THEN
      PERFORM graphile_worker.add_job(
        'memory.remove-retired-history', json_build_object('originId', origin_id),
        job_key => 'memory.remove-retired-history:' || origin_id,
        run_at => now() + interval '50 seconds', max_attempts => 12
      );
    END IF;
  END LOOP;
  IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
  RETURN NEW;
END;
$retire$;
