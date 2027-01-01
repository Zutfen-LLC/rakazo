-- Both foreign keys may reference the older index. Switch them together so no
-- transaction can write a mismatched bot/Space pair during the replacement.
BEGIN;
ALTER TABLE "bot_memory_connections" DROP CONSTRAINT "bot_memory_connections_botId_spaceId_fkey";
ALTER TABLE "bot_members" DROP CONSTRAINT "bot_members_botId_spaceId_fkey";
DROP INDEX "bots_id_spaceId_memory_port_key";
ALTER TABLE "bot_memory_connections" ADD CONSTRAINT "bot_memory_connections_botId_spaceId_fkey"
  FOREIGN KEY ("botId", "spaceId") REFERENCES "bots"("id", "spaceId") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "bot_members" ADD CONSTRAINT "bot_members_botId_spaceId_fkey"
  FOREIGN KEY ("botId", "spaceId") REFERENCES "bots"("id", "spaceId") ON DELETE CASCADE ON UPDATE CASCADE;
COMMIT;
