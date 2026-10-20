ALTER TABLE queue_entries ADD COLUMN IF NOT EXISTS service_ids uuid[];
UPDATE queue_entries SET service_ids = ARRAY[service_id]::uuid[] WHERE service_ids IS NULL AND service_id IS NOT NULL;