-- Bot removal may keep a group and its thread alive. The tombstone is written by the
-- same transaction while holding the bot row; completed writes are before this boundary.
CREATE FUNCTION request_removed_bot_memory_history() RETURNS trigger LANGUAGE plpgsql AS $retire$
DECLARE
  origin_id TEXT;
BEGIN
  IF NEW."memoriesPreserved" THEN RETURN NEW; END IF;
  FOR origin_id IN
    UPDATE memory_history_writes SET "cleanupState" = 'pending'
    WHERE "spaceId" = NEW."spaceId" AND "botId" = NEW.id AND "cleanupState" = 'live'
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
  RETURN NEW;
END;
$retire$;
CREATE INDEX memory_history_writes_live_bot ON memory_history_writes ("spaceId", "botId")
  WHERE "cleanupState" = 'live';
CREATE TRIGGER memory_history_bot_remove AFTER INSERT ON bot_deletions
FOR EACH ROW EXECUTE FUNCTION request_removed_bot_memory_history();
