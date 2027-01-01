-- Quarantine legacy cleanup requests without granting permission to guess their destination.
CREATE TABLE legacy_memory_history_cleanup (
  "spaceId" TEXT NOT NULL,
  "botId" TEXT NOT NULL,
  "threadId" TEXT NOT NULL,
  generation INTEGER NOT NULL CHECK (generation >= 0),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY ("spaceId", "botId", "threadId", generation)
);
ALTER TABLE legacy_memory_history_cleanup ENABLE ROW LEVEL SECURITY;
CREATE POLICY legacy_memory_history_cleanup_tenant ON legacy_memory_history_cleanup
  USING ("spaceId" = NULLIF(current_setting('app.space_id', true), ''));
CREATE POLICY legacy_memory_history_cleanup_system ON legacy_memory_history_cleanup
  USING (current_setting('app.rls_bypass', true) = 'on');
