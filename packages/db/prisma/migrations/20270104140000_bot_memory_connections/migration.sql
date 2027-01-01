CREATE UNIQUE INDEX "bots_id_spaceId_key" ON "bots"("id", "spaceId");

CREATE TABLE "bot_memory_connections" (
    "botId" TEXT NOT NULL,
    "spaceId" TEXT NOT NULL,
    "mode" TEXT NOT NULL DEFAULT 'INHERIT',
    "revision" TEXT NOT NULL,
    "defaultMemoryScope" TEXT NOT NULL DEFAULT 'isolated',
    "provider" TEXT,
    "settings" JSONB,
    "secretId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "bot_memory_connections_pkey" PRIMARY KEY ("botId", "spaceId"),
    CONSTRAINT "bot_memory_connections_mode_check" CHECK ("mode" IN ('INHERIT', 'CUSTOM', 'DISABLED')),
    CONSTRAINT "bot_memory_connections_scope_check" CHECK ("defaultMemoryScope" IN ('isolated', 'shared'))
);

CREATE UNIQUE INDEX "bot_memory_connections_secretId_key" ON "bot_memory_connections"("secretId");

ALTER TABLE "bot_memory_connections" ADD CONSTRAINT "bot_memory_connections_botId_spaceId_fkey" FOREIGN KEY ("botId", "spaceId") REFERENCES "bots"("id", "spaceId") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "bot_memory_connections" ADD CONSTRAINT "bot_memory_connections_secretId_fkey" FOREIGN KEY ("secretId") REFERENCES "secrets"("id") ON DELETE SET NULL ON UPDATE CASCADE;

ALTER TABLE "bot_memory_connections" ENABLE ROW LEVEL SECURITY;
CREATE POLICY bot_memory_connections_tenant ON "bot_memory_connections"
  USING ("spaceId" = NULLIF(current_setting('app.space_id', true), ''));
CREATE POLICY bot_memory_connections_system ON "bot_memory_connections"
  USING (current_setting('app.rls_bypass', true) = 'on');
