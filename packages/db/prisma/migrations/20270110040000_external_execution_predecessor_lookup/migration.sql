-- Keep descendant history checks indexed while admission holds its scope locks.
CREATE INDEX IF NOT EXISTS external_execution_predecessor_lookup
  ON external_executions ("spaceId", "predecessorId");
