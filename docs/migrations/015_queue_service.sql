ALTER TABLE queue_entries ADD COLUMN IF NOT EXISTS service_id uuid REFERENCES services(id);
