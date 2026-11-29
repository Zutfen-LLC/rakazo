ALTER TABLE secrets ADD COLUMN "memoryCleanupUntil" TIMESTAMP(3);
CREATE INDEX secrets_retired_memory_expiry ON secrets ("memoryCleanupUntil")
  WHERE kind = 'bot-memory-provider' AND "memoryCleanupUntil" IS NOT NULL;

-- Do not copy secrets into history or jobs. The original row's cleanup-only authority expires
-- even if the worker is down. The ordinary secret cleanup path destroys the row and store entry.
CREATE FUNCTION expire_removed_bot_memory_credential() RETURNS trigger LANGUAGE plpgsql AS $expire$
BEGIN
  UPDATE secrets s SET "memoryCleanupUntil" = LEAST(
    s."memoryCleanupUntil",
    COALESCE((SELECT d."deletedAt" FROM bot_deletions d WHERE d.id = OLD.id AND d."spaceId" = OLD."spaceId"), CURRENT_TIMESTAMP) + interval '24 hours'
  )
  FROM bot_memory_connections c
  WHERE c."botId" = OLD.id AND c."spaceId" = OLD."spaceId"
    AND s.id = c."secretId" AND s."spaceId" = OLD."spaceId" AND s.kind = 'bot-memory-provider';
  RETURN OLD;
END;
$expire$;
CREATE TRIGGER bot_memory_credential_expiry BEFORE DELETE ON bots
FOR EACH ROW EXECUTE FUNCTION expire_removed_bot_memory_credential();
