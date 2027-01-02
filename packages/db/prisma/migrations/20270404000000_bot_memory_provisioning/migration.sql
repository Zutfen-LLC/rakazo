CREATE TABLE "space_memory_provisioning" (
    "spaceId" TEXT NOT NULL,
    "installationId" TEXT NOT NULL,
    "portalOrigin" TEXT NOT NULL,
    "serviceOrigin" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "connectedByUserId" TEXT NOT NULL,
    "autoProvision" BOOLEAN NOT NULL DEFAULT false,
    "secretId" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "space_memory_provisioning_pkey" PRIMARY KEY ("spaceId")
);
CREATE UNIQUE INDEX "space_memory_provisioning_secretId_key" ON "space_memory_provisioning"("secretId");
ALTER TABLE "space_memory_provisioning" ADD CONSTRAINT "space_memory_provisioning_spaceId_fkey" FOREIGN KEY ("spaceId") REFERENCES "spaces"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "space_memory_provisioning" ADD CONSTRAINT "space_memory_provisioning_secretId_fkey" FOREIGN KEY ("secretId") REFERENCES "secrets"("id") ON DELETE CASCADE ON UPDATE CASCADE;

CREATE TABLE "bot_memory_provisioning" (
    "botId" TEXT NOT NULL,
    "spaceId" TEXT NOT NULL,
    "externalId" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'pending',
    "reason" TEXT,
    "connectionRevision" TEXT NOT NULL,
    "replaceExisting" BOOLEAN NOT NULL DEFAULT false,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "bot_memory_provisioning_pkey" PRIMARY KEY ("botId", "spaceId"),
    CONSTRAINT "bot_memory_provisioning_status_check" CHECK ("status" IN ('pending', 'connected', 'capacity_exhausted', 'denied', 'unavailable'))
);
CREATE UNIQUE INDEX "bot_memory_provisioning_externalId_key" ON "bot_memory_provisioning"("externalId");
ALTER TABLE "bot_memory_provisioning" ADD CONSTRAINT "bot_memory_provisioning_botId_spaceId_fkey" FOREIGN KEY ("botId", "spaceId") REFERENCES "bots"("id", "spaceId") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "space_memory_provisioning" ENABLE ROW LEVEL SECURITY;
CREATE POLICY space_memory_provisioning_tenant ON "space_memory_provisioning"
  USING ("spaceId" = NULLIF(current_setting('app.space_id', true), ''));
CREATE POLICY space_memory_provisioning_system ON "space_memory_provisioning"
  USING ((SELECT app_rls_bypass()));
ALTER TABLE "bot_memory_provisioning" ENABLE ROW LEVEL SECURITY;
CREATE POLICY bot_memory_provisioning_tenant ON "bot_memory_provisioning"
  USING ("spaceId" = NULLIF(current_setting('app.space_id', true), ''));
CREATE POLICY bot_memory_provisioning_system ON "bot_memory_provisioning"
  USING ((SELECT app_rls_bypass()));
