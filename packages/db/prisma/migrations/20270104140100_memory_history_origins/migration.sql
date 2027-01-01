-- Keep origins when source rows and credentials are removed. No secret material is copied.
CREATE TABLE memory_history_writes (
  id TEXT PRIMARY KEY,
  "spaceId" TEXT NOT NULL,
  "userId" TEXT NOT NULL,
  "botId" TEXT NOT NULL,
  "threadId" TEXT NOT NULL,
  generation INTEGER NOT NULL CHECK (generation >= 0),
  provider TEXT NOT NULL,
  settings JSONB NOT NULL,
  "secretId" TEXT NOT NULL,
  "secretKind" TEXT NOT NULL CHECK ("secretKind" IN ('memory-provider', 'bot-memory-provider')),
  "secretVersion" TEXT NOT NULL,
  "writeState" TEXT NOT NULL DEFAULT 'unconfirmed' CHECK ("writeState" IN ('unconfirmed', 'accepted')),
  "cleanupState" TEXT NOT NULL DEFAULT 'live' CHECK ("cleanupState" IN ('live', 'pending', 'removed', 'credential_unavailable', 'ambiguous')),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX memory_history_writes_target ON memory_history_writes ("spaceId", "threadId", "botId", generation);
ALTER TABLE memory_history_writes ENABLE ROW LEVEL SECURITY;
CREATE POLICY memory_history_writes_tenant ON memory_history_writes
  USING ("spaceId" = NULLIF(current_setting('app.space_id', true), ''));
CREATE POLICY memory_history_writes_system ON memory_history_writes
  USING (current_setting('app.rls_bypass', true) = 'on');

DO $rights$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'rakazo_app') THEN
    REVOKE UPDATE, DELETE ON memory_history_writes FROM rakazo_app;
    GRANT UPDATE ("writeState", "cleanupState") ON memory_history_writes TO rakazo_app;
  END IF;
END;
$rights$;

-- Preserve the cleanup request in the same transaction as a clear or source-row deletion.
CREATE FUNCTION request_retired_memory_history() RETURNS trigger LANGUAGE plpgsql AS $retire$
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
    UPDATE memory_history_writes SET "cleanupState" = 'pending'
    WHERE "spaceId" = OLD."spaceId" AND "threadId" = OLD.id AND "cleanupState" = 'live'
      AND (TG_OP = 'DELETE' OR generation < NEW."historyCompactionGeneration")
    RETURNING id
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
CREATE TRIGGER memory_history_thread_delete AFTER DELETE ON threads
FOR EACH ROW EXECUTE FUNCTION request_retired_memory_history();
CREATE TRIGGER memory_history_thread_clear AFTER UPDATE OF "historyCompactionGeneration" ON threads
FOR EACH ROW WHEN (OLD."historyCompactionGeneration" < NEW."historyCompactionGeneration")
EXECUTE FUNCTION request_retired_memory_history();
