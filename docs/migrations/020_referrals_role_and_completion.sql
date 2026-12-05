-- 020_referrals_role_and_completion.sql
-- Referral rebuild: (1) allow internal referrals to ANY role (nurse, therapist,
-- doctor, etc.), tracking the target role; (2) track who completed a referral and
-- a free-text completion note so the outcome is recorded back to the patient.

ALTER TABLE referrals ADD COLUMN IF NOT EXISTS to_role text;
ALTER TABLE referrals ADD COLUMN IF NOT EXISTS completion_note text;
ALTER TABLE referrals ADD COLUMN IF NOT EXISTS completed_by_member_id uuid REFERENCES tenant_memberships(id) ON DELETE SET NULL;
ALTER TABLE referrals ADD COLUMN IF NOT EXISTS completed_at timestamptz;

ALTER TABLE referrals DROP CONSTRAINT IF EXISTS referrals_referral_type_check;
ALTER TABLE referrals ADD CONSTRAINT referrals_referral_type_check
  CHECK (referral_type = ANY (ARRAY['internal'::text, 'inhouse_specialist'::text, 'external_clinic'::text]));

ALTER TABLE referrals ALTER COLUMN encounter_id DROP NOT NULL;