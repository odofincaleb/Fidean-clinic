-- 021_queue_attending_role.sql
-- Walk-in queue: let the receptionist state which role should attend the patient
-- (Doctor, Therapist, Nurse, Pharmacist, etc.). Free-text, non-permission-bearing.

ALTER TABLE queue_entries ADD COLUMN IF NOT EXISTS attending_role text;