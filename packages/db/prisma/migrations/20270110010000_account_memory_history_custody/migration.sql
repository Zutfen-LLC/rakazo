-- Preserve the original account owner independently from the actor and Space of a write.
-- Do not copy credentials or backfill an owner for previously recorded Space/bot origins.
ALTER TABLE memory_history_writes
  ADD COLUMN "accountSecretOwnerId" TEXT,
  DROP CONSTRAINT "memory_history_writes_secretKind_check",
  ADD CONSTRAINT memory_history_secret_source CHECK (
    ("secretKind" IN ('memory-provider', 'bot-memory-provider') AND "accountSecretOwnerId" IS NULL)
    OR ("secretKind" = 'memory-provider-account' AND "accountSecretOwnerId" IS NOT NULL)
  );

CREATE INDEX secrets_retired_account_memory_expiry ON secrets ("memoryCleanupUntil")
  WHERE kind = 'memory-provider-account' AND "memoryCleanupUntil" IS NOT NULL;