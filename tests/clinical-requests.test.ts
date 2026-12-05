import { describe, expect, it } from 'vitest';
import { MemoryClinicRepository } from '../src/repositories/MemoryClinicRepository.js';

async function clinic() {
  const repo = new MemoryClinicRepository();
  const tenant = await repo.createTenant({ name: 'Clinic', slug: `cr-${Date.now()}${Math.random()}` });
  const lekki = await repo.createBranch({ tenantId: tenant.id, name: 'Lekki' });
  const owner = await repo.addMember({ tenantId: tenant.id, email: 'owner@x.com', role: 'owner' });
  const doctor = await repo.addMember({ tenantId: tenant.id, email: 'doc@x.com', role: 'doctor', branchIds: [lekki.id] });
  const nurse = await repo.addMember({ tenantId: tenant.id, email: 'nurse@x.com', role: 'nurse', branchIds: [lekki.id] });
  const store = await repo.addMember({ tenantId: tenant.id, email: 'store@x.com', role: 'store_manager', branchIds: [lekki.id] });
  const otherDoc = await repo.addMember({ tenantId: tenant.id, email: 'other@x.com', role: 'doctor', branchIds: [lekki.id] });
  const patient = await repo.createPatient({ tenantId: tenant.id, firstName: 'Ada', phone: '+2347000000002' });
  const suture = await repo.createInventoryItem({
    tenantId: tenant.id,
    name: 'Suture 3-0',
    category: 'Consumable',
    unit: 'pack',
    currentStock: 20,
    sellingPriceKobo: 1500,
  });
  const gloves = await repo.createInventoryItem({
    tenantId: tenant.id,
    name: 'Surgical gloves',
    category: 'Consumable',
    unit: 'pair',
    currentStock: 40,
    sellingPriceKobo: 500,
  });
  return { repo, tenant, lekki, owner, doctor, nurse, store, otherDoc, patient, suture, gloves };
}

describe('Clinical Requests (procedure consumables)', () => {
  it('create → auto-approved with requester audit trail, selling price snapshotted', async () => {
    const { repo, tenant, lekki, doctor, patient, suture } = await clinic();
    const cr = await repo.createClinicalRequest({
      tenantId: tenant.id,
      branchId: lekki.id,
      patientId: patient.id,
      requesterMemberId: doctor.id,
      procedureNotes: 'Minor surgical excision',
      items: [{ inventoryItemId: suture.id, qtyRequested: 3 }],
    });
    expect(cr.status).toBe('approved');
    expect(cr.requesterMemberId).toBe(doctor.id);
    expect(cr.approvedByMemberId).toBe(doctor.id);
    expect(cr.approvedAt).toBeTruthy();
    expect(cr.items[0].qtyApproved).toBe(3);
    expect(cr.items[0].qtyReleased).toBe(0);
    expect(cr.items[0].unitPriceKobo).toBe(1500);
    // Stock untouched at creation
    const item = (await repo.listInventoryItems(tenant.id)).find((i) => i.id === suture.id);
    expect(item?.currentStock).toBe(20);
  });

  it('nurse (write_encounter) can create', async () => {
    const { repo, tenant, lekki, nurse, patient, gloves } = await clinic();
    const cr = await repo.createClinicalRequest({
      tenantId: tenant.id,
      branchId: lekki.id,
      patientId: patient.id,
      requesterMemberId: nurse.id,
      items: [{ inventoryItemId: gloves.id, qtyRequested: 2 }],
    });
    expect(cr.requesterMemberId).toBe(nurse.id);
    expect(cr.status).toBe('approved');
  });

  it('release by store marks released without moving stock', async () => {
    const { repo, tenant, lekki, doctor, store, patient, suture } = await clinic();
    let cr = await repo.createClinicalRequest({
      tenantId: tenant.id,
      branchId: lekki.id,
      patientId: patient.id,
      requesterMemberId: doctor.id,
      items: [{ inventoryItemId: suture.id, qtyRequested: 5 }],
    });
    cr = await repo.releaseClinicalRequest(cr.id, [{ inventoryItemId: suture.id, qtyReleased: 2 }]);
    expect(cr.status).toBe('partially_released');
    expect(cr.items[0].qtyReleased).toBe(2);
    // no stock movement yet
    const item = (await repo.listInventoryItems(tenant.id)).find((i) => i.id === suture.id);
    expect(item?.currentStock).toBe(20);
    cr = await repo.releaseClinicalRequest(cr.id, [{ inventoryItemId: suture.id, qtyReleased: 3 }]);
    expect(cr.status).toBe('released');
    expect(cr.items[0].qtyReleased).toBe(5);
  });

  it('cannot release more than approved', async () => {
    const { repo, tenant, lekki, doctor, patient, suture } = await clinic();
    const cr = await repo.createClinicalRequest({
      tenantId: tenant.id,
      branchId: lekki.id,
      patientId: patient.id,
      requesterMemberId: doctor.id,
      items: [{ inventoryItemId: suture.id, qtyRequested: 2 }],
    });
    await expect(
      repo.releaseClinicalRequest(cr.id, [{ inventoryItemId: suture.id, qtyReleased: 3 }]),
    ).rejects.toThrow(/RELEASE_QUANTITY_INVALID/);
  });

  it('close reduces stock for used, restocks returned, invoices used only, deduction pre-applied', async () => {
    const { repo, tenant, lekki, doctor, patient, suture } = await clinic();
    let cr = await repo.createClinicalRequest({
      tenantId: tenant.id,
      branchId: lekki.id,
      patientId: patient.id,
      requesterMemberId: doctor.id,
      items: [{ inventoryItemId: suture.id, qtyRequested: 10 }],
    });
    cr = await repo.releaseClinicalRequest(cr.id, [{ inventoryItemId: suture.id, qtyReleased: 10 }]);
    // Used 4, returned 5, wasted 1 → stock: 20 - 4 - 1 + 5 = 20? No: 20-4=16, -1=15, +5=20
    const { request, invoice } = await repo.closeClinicalRequest(
      cr.id,
      [{ inventoryItemId: suture.id, qtyUsed: 4, qtyReturned: 5, qtyWasted: 1 }],
      doctor.id,
    );
    expect(request.status).toBe('closed');
    expect(request.invoiceId).toBe(invoice.id);
    expect(request.items[0].qtyUsed).toBe(4);
    expect(request.items[0].qtyReturned).toBe(5);
    expect(request.items[0].qtyWasted).toBe(1);
    const item = (await repo.listInventoryItems(tenant.id)).find((i) => i.id === suture.id);
    expect(item?.currentStock).toBe(20);
    // Invoice only bills USED qty (4 × 1500 = 6000)
    expect(invoice.lines).toHaveLength(1);
    expect(invoice.lines[0].quantity).toBe(4);
    expect(invoice.totalKobo).toBe(6000);
    expect(invoice.clinicalRequestId).toBe(cr.id);
    // Deductions already flagged so payment will not deduct again
    expect(invoice.inventoryDeductions?.[0]?.deducted).toBe(true);
    // Movement ledger: usage(4) + usage(1) + return(5)
    const moves = await repo.listInventoryMovements(tenant.id, suture.id);
    const usage = moves.filter((m) => m.movementType === 'usage' && m.reference === `CLINICAL-${cr.id}`);
    const ret = moves.filter((m) => m.movementType === 'return' && m.reference === `CLINICAL-${cr.id}`);
    expect(usage.reduce((s, m) => s + m.quantity, 0)).toBe(5);
    expect(ret.reduce((s, m) => s + m.quantity, 0)).toBe(5);
  });

  it('close rejects a quantity mismatch (used+returned+wasted != released)', async () => {
    const { repo, tenant, lekki, doctor, patient, suture } = await clinic();
    let cr = await repo.createClinicalRequest({
      tenantId: tenant.id,
      branchId: lekki.id,
      patientId: patient.id,
      requesterMemberId: doctor.id,
      items: [{ inventoryItemId: suture.id, qtyRequested: 5 }],
    });
    cr = await repo.releaseClinicalRequest(cr.id, [{ inventoryItemId: suture.id, qtyReleased: 5 }]);
    await expect(
      repo.closeClinicalRequest(cr.id, [{ inventoryItemId: suture.id, qtyUsed: 2, qtyReturned: 2, qtyWasted: 0 }], doctor.id),
    ).rejects.toThrow(/CLOSE_QUANTITY_MISMATCH/);
  });

  it('cannot close before release', async () => {
    const { repo, tenant, lekki, doctor, patient, suture } = await clinic();
    const cr = await repo.createClinicalRequest({
      tenantId: tenant.id,
      branchId: lekki.id,
      patientId: patient.id,
      requesterMemberId: doctor.id,
      items: [{ inventoryItemId: suture.id, qtyRequested: 2 }],
    });
    await expect(
      repo.closeClinicalRequest(cr.id, [{ inventoryItemId: suture.id, qtyUsed: 1, qtyReturned: 1, qtyWasted: 0 }], doctor.id),
    ).rejects.toThrow(/CLINICAL_REQUEST_NOT_RELEASED/);
  });

  it('cancel only before close', async () => {
    const { repo, tenant, lekki, doctor, patient, suture } = await clinic();
    const cr = await repo.createClinicalRequest({
      tenantId: tenant.id,
      branchId: lekki.id,
      patientId: patient.id,
      requesterMemberId: doctor.id,
      items: [{ inventoryItemId: suture.id, qtyRequested: 2 }],
    });
    const cancelled = await repo.cancelClinicalRequest(cr.id);
    expect(cancelled.status).toBe('cancelled');
  });

  it('list filters by patient and status', async () => {
    const { repo, tenant, lekki, doctor, nurse, patient, suture, gloves } = await clinic();
    const p2 = await repo.createPatient({ tenantId: tenant.id, firstName: 'Bisi', phone: '+2347000000003' });
    await repo.createClinicalRequest({
      tenantId: tenant.id,
      branchId: lekki.id,
      patientId: patient.id,
      requesterMemberId: doctor.id,
      items: [{ inventoryItemId: suture.id, qtyRequested: 1 }],
    });
    await repo.createClinicalRequest({
      tenantId: tenant.id,
      branchId: lekki.id,
      patientId: p2.id,
      requesterMemberId: nurse.id,
      items: [{ inventoryItemId: gloves.id, qtyRequested: 1 }],
    });
    const all = await repo.listClinicalRequests(tenant.id);
    expect(all).toHaveLength(2);
    const byPatient = await repo.listClinicalRequests(tenant.id, { patientId: p2.id });
    expect(byPatient).toHaveLength(1);
    const byStatus = await repo.listClinicalRequests(tenant.id, { status: 'approved' });
    expect(byStatus).toHaveLength(2);
  });
});
