-- 018_clinical_requests.sql
-- Clinical Request workflow: doctors/nurses request procedure consumables,
-- store releases them, requester closes after procedure (records used/returned/
-- wasted), invoice generated from USED quantities. Stock is NOT reduced at
-- release — it is reduced at close (actual use) via usage movements; returned
-- units are restocked via return movements.

CREATE TABLE IF NOT EXISTS clinical_requests (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  branch_id uuid NOT NULL REFERENCES branches(id),
  patient_id uuid NOT NULL REFERENCES patients(id),
  encounter_id uuid REFERENCES encounters(id) ON DELETE SET NULL,
  requester_member_id uuid NOT NULL REFERENCES tenant_memberships(id),
  approved_by_member_id uuid REFERENCES tenant_memberships(id),
  procedure_notes text,
  status text NOT NULL DEFAULT 'approved' CHECK (status IN ('approved','partially_released','released','closed','cancelled')),
  invoice_id uuid REFERENCES invoices(id) ON DELETE SET NULL,
  approved_at timestamptz,
  released_at timestamptz,
  closed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_clinical_requests_tenant ON clinical_requests(tenant_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_clinical_requests_patient ON clinical_requests(tenant_id, patient_id);
CREATE INDEX IF NOT EXISTS idx_clinical_requests_status ON clinical_requests(tenant_id, status);

CREATE TABLE IF NOT EXISTS clinical_request_items (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  clinical_request_id uuid NOT NULL REFERENCES clinical_requests(id) ON DELETE CASCADE,
  inventory_item_id uuid NOT NULL REFERENCES inventory_items(id),
  item_name text NOT NULL,
  unit text,
  unit_price_kobo int NOT NULL DEFAULT 0,
  qty_requested int NOT NULL CHECK (qty_requested > 0),
  qty_approved int NOT NULL DEFAULT 0,
  qty_released int NOT NULL DEFAULT 0,
  qty_used int NOT NULL DEFAULT 0,
  qty_returned int NOT NULL DEFAULT 0,
  qty_wasted int NOT NULL DEFAULT 0,
  batch_id uuid REFERENCES inventory_batches(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_clinical_request_items_request ON clinical_request_items(clinical_request_id);
CREATE INDEX IF NOT EXISTS idx_clinical_request_items_item ON clinical_request_items(inventory_item_id);

-- Link invoices back to the clinical request that produced them (source trace).
ALTER TABLE invoices
  ADD COLUMN IF NOT EXISTS clinical_request_id uuid REFERENCES clinical_requests(id) ON DELETE SET NULL;
CREATE INDEX IF NOT EXISTS idx_invoices_clinical_request ON invoices(clinical_request_id);
