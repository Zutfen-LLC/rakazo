-- These system policies were introduced after the keyed bypass helper shipped.
-- Keep the helper contract used by old binaries; only route these policies
-- through it so setting app.rls_bypass alone cannot cross tenant boundaries.
ALTER POLICY bot_memory_connections_system ON bot_memory_connections
  USING ((SELECT app_rls_bypass()));

ALTER POLICY memory_history_writes_system ON memory_history_writes
  USING ((SELECT app_rls_bypass()));

ALTER POLICY legacy_memory_history_cleanup_system ON legacy_memory_history_cleanup
  USING ((SELECT app_rls_bypass()));
