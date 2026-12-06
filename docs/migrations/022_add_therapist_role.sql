-- 022_add_therapist_role.sql
-- Promote Therapist to a first-class clinical role (consultancy access like Doctor).
ALTER TYPE clinic_role ADD VALUE IF NOT EXISTS 'therapist';
