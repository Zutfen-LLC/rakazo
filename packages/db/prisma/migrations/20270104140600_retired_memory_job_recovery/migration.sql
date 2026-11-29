ALTER TABLE memory_history_writes DROP CONSTRAINT "memory_history_writes_cleanupState_check";
ALTER TABLE memory_history_writes ADD CONSTRAINT "memory_history_writes_cleanupState_check"
CHECK ("cleanupState" IN ('live', 'pending', 'removed', 'credential_unavailable', 'ambiguous', 'retry_exhausted'));
CREATE INDEX memory_history_writes_pending ON memory_history_writes (id) WHERE "cleanupState" = 'pending';
