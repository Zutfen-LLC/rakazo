ALTER TABLE "bot_memory_connections" ADD COLUMN "principalBinding" TEXT;
CREATE UNIQUE INDEX "bot_memory_connections_principalBinding_key"
  ON "bot_memory_connections"("principalBinding");
