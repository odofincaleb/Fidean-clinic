-- Walk-in waiting queue for shared on-call doctor coverage.
CREATE TABLE IF NOT EXISTS queue_entries (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  branch_id uuid NOT NULL REFERENCES branches(id) ON DELETE CASCADE,
  patient_id uuid NOT NULL REFERENCES patients(id) ON DELETE CASCADE,
  preferred_doctor_member_id uuid REFERENCES tenant_memberships(id) ON DELETE SET NULL,
  assigned_doctor_member_id uuid REFERENCES tenant_memberships(id) ON DELETE SET NULL,
  queue_number int NOT NULL,
  priority int NOT NULL DEFAULT 0,
  status text NOT NULL DEFAULT 'waiting' CHECK (status IN ('waiting','called','in_progress','completed','cancelled','no_show')),
  consultation_id uuid REFERENCES encounters(id) ON DELETE SET NULL,
  arrived_at timestamptz NOT NULL DEFAULT now(),
  called_at timestamptz,
  completed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_queue_entries_branch_status ON queue_entries(tenant_id, branch_id, status, priority DESC, queue_number);
CREATE INDEX IF NOT EXISTS idx_queue_entries_assigned_doctor ON queue_entries(tenant_id, assigned_doctor_member_id, status);
