-- 019_consultation_treatment_discount.sql
-- Consultation rebuild: add an optional treatment/action plan (list of
-- {description, done}) and a free-text "Discount Note (to Accountant)" to the
-- encounter record. Both are optional and default to NULL so existing rows
-- are unaffected.

ALTER TABLE encounters ADD COLUMN IF NOT EXISTS treatment_plan jsonb;
ALTER TABLE encounters ADD COLUMN IF NOT EXISTS discount_note text;