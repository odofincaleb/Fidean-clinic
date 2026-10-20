import { describe, expect, it } from 'vitest';
import { MemoryClinicRepository } from '../src/repositories/MemoryClinicRepository.js';
import { buildServer } from '../src/server.js';

async function setup() {
  const repo = new MemoryClinicRepository();
  const tenant = await repo.createTenant({ name: 'Queue Clinic', slug: `queue-${Date.now()}-${Math.random()}` });
  const branch = await repo.createBranch({ tenantId: tenant.id, name: 'Main' });
  const otherBranch = await repo.createBranch({ tenantId: tenant.id, name: 'Other' });
  const doctorA = await repo.addMember({ tenantId: tenant.id, email: 'a@example.com', role: 'doctor', branchIds: [branch.id] });
  const doctorB = await repo.addMember({ tenantId: tenant.id, email: 'b@example.com', role: 'doctor', branchIds: [branch.id] });
  const patient = await repo.createPatient({ tenantId: tenant.id, firstName: 'Ada', phone: '+234****0000' });
  const service = await repo.createService({ tenantId: tenant.id, branchId: branch.id, name: 'General consultation', durationMinutes: 30, priceKobo: 100000 });
  const secondService = await repo.createService({ tenantId: tenant.id, branchId: branch.id, name: 'Scaling', durationMinutes: 30, priceKobo: 150000 });
  return { repo, tenant, branch, otherBranch, doctorA, doctorB, patient, service, secondService };
}

describe('walk-in waiting queue', () => {
  it('queues patients without a doctor and lets any branch doctor claim FIFO entries', async () => {
    const { repo, tenant, branch, doctorA, doctorB, patient, service } = await setup();
    const secondPatient = await repo.createPatient({ tenantId: tenant.id, firstName: 'Bola', phone: '+2348000000001' });
    const first = await repo.createQueueEntry({ tenantId: tenant.id, branchId: branch.id, patientId: patient.id, serviceId: service.id, priority: 1 });
    const second = await repo.createQueueEntry({ tenantId: tenant.id, branchId: branch.id, patientId: secondPatient.id, serviceId: service.id });
    expect(first.status).toBe('waiting');
    expect(first.assignedDoctorMemberId).toBeUndefined();
    expect((await repo.listQueueEntries(tenant.id, { branchId: branch.id, status: 'waiting' })).map((x) => x.id)).toEqual([first.id, second.id]);
    expect((await repo.claimQueueEntry(first.id, doctorA.id)).assignedDoctorMemberId).toBe(doctorA.id);
    expect((await repo.claimQueueEntry(second.id, doctorB.id)).assignedDoctorMemberId).toBe(doctorB.id);
  });

  it('routes queue operations with tenant and branch authorization and transitions status', async () => {
    const { repo, tenant, branch, otherBranch, doctorA, patient, service } = await setup();
    const app = buildServer({ repository: repo });
    const headers = { 'x-tenant-id': tenant.id, 'x-member-id': doctorA.id };
    const created = await app.inject({ method: 'POST', url: '/api/queue', headers, payload: { tenantId: tenant.id, branchId: branch.id, patientId: patient.id, serviceId: service.id } });
    expect(created.statusCode).toBe(201);
    const entryId = created.json().queueEntry.id;
    expect((await app.inject({ method: 'POST', url: `/api/queue/${entryId}/claim`, headers })).statusCode).toBe(200);
    const transitioned = await app.inject({ method: 'PATCH', url: `/api/queue/${entryId}/status`, headers, payload: { status: 'in_progress' } });
    expect(transitioned.statusCode).toBe(200);
    expect(transitioned.json().queueEntry.status).toBe('in_progress');
    const wrongBranch = await app.inject({ method: 'POST', url: '/api/queue', headers, payload: { tenantId: tenant.id, branchId: otherBranch.id, patientId: patient.id, serviceId: service.id } });
    expect(wrongBranch.statusCode).toBe(403);
    await app.close();
  });

  it('prevents a doctor from claiming an entry from another tenant', async () => {
    const { repo, tenant, branch, patient, service } = await setup();
    const otherTenant = await repo.createTenant({ name: 'Other', slug: `other-${Date.now()}-${Math.random()}` });
    const otherBranch = await repo.createBranch({ tenantId: otherTenant.id, name: 'Main' });
    const otherDoctor = await repo.addMember({ tenantId: otherTenant.id, email: 'other@example.com', role: 'doctor' });
    const entry = await repo.createQueueEntry({ tenantId: tenant.id, branchId: branch.id, patientId: patient.id, serviceId: service.id });
    const app = buildServer({ repository: repo });
    const response = await app.inject({ method: 'POST', url: `/api/queue/${entry.id}/claim`, headers: { 'x-tenant-id': otherTenant.id, 'x-member-id': otherDoctor.id } });
    expect(response.statusCode).toBe(403);
    expect(otherBranch.id).not.toBe(branch.id);
    await app.close();
  });

  it('persists multiple requested services while retaining the first as the primary service', async () => {
    const { repo, tenant, branch, patient, service, secondService } = await setup();
    const entry = await repo.createQueueEntry({ tenantId: tenant.id, branchId: branch.id, patientId: patient.id, serviceId: service.id, serviceIds: [service.id, secondService.id] });
    expect(entry.serviceId).toBe(service.id);
    expect(entry.serviceIds).toEqual([service.id, secondService.id]);
  });
});
