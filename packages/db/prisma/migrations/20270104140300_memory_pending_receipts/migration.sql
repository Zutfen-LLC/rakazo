-- Application-generated provider operation reference, not a credential or queue payload.
ALTER TABLE memory_history_writes ADD COLUMN "pendingReceipt" TEXT;
DO $rights$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'rakazo_app') THEN
    GRANT UPDATE ("pendingReceipt") ON memory_history_writes TO rakazo_app;
  END IF;
END;
$rights$;
