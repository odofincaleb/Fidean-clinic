import { describe, expect, it } from 'vitest';
import { MemoryClinicRepository } from '../src/repositories/MemoryClinicRepository.js';
import { buildServer } from '../src/server.js';

async function fixture() {
  const repo = new MemoryClinicRepository();
  const tenant = await repo.createTenant({ name: 'Public Booking Clinic', slug: `public-booking-${Date.now()}` });
  const branch = await repo.createBranch({ tenantId: tenant.id, name: 'Lekki' });
  const doctor = await repo.addMember({ tenantId: tenant.id, email: 'doctor@example.com', role: 'doctor', displayName: 'Dr. Ada', branchIds: [branch.id] });
  const service = await repo.createService({ tenantId: tenant.id, branchId: branch.id, name: 'Consultation', durationMinutes: 30, priceKobo: 250000, currency: 'NGN' });
  const secondService = await repo.createService({ tenantId: tenant.id, branchId: branch.id, name: 'Scaling', durationMinutes: 30, priceKobo: 150000, currency: 'NGN' });
  await repo.createDoctorSchedule({ tenantId: tenant.id, branchId: branch.id, doctorMemberId: doctor.id, weekday: 1, startsAt: '09:00', endsAt: '17:00', slotMinutes: 30 });
  const app = buildServer({ repository: repo });
  return { repo, tenant, branch, doctor, service, secondService, app };
}

describe('public WordPress booking API', () => {
  it('returns tenant-bound public booking configuration and availability', async () => {
    const { app, tenant, branch, doctor, service, secondService } = await fixture();
    const config = await app.inject({ method: 'GET', url: `/api/public/booking/config?tenantSlug=${tenant.slug}` });
    expect(config.statusCode).toBe(200);
    expect(config.json().branches[0].id).toBe(branch.id);
    expect(config.json().services[0].id).toBe(service.id);
    expect(config.json().doctors[0].id).toBe(doctor.id);
    const availability = await app.inject({ method: 'GET', url: `/api/public/booking/availability?tenantSlug=${tenant.slug}&branchId=${branch.id}&doctorMemberId=${doctor.id}&date=2026-09-14&serviceId=${service.id}` });
    expect(availability.statusCode).toBe(200);
    expect(availability.json().slots.length).toBeGreaterThan(0);
    const multiAvailability = await app.inject({ method: 'GET', url: `/api/public/booking/availability?tenantSlug=${tenant.slug}&branchId=${branch.id}&doctorMemberId=${doctor.id}&date=2026-09-14&serviceIds=${service.id},${secondService.id}` });
    expect(multiAvailability.statusCode).toBe(200);
    expect(multiAvailability.json().slotMinutes).toBe(60);
    await app.close();
  });

  it('creates or matches a patient and queues patient plus Doctor notifications', async () => {
    const { app, repo, tenant, branch, doctor, service, secondService } = await fixture();
    const booking = await app.inject({
      method: 'POST',
      url: '/api/public/booking',
      payload: { tenantSlug: tenant.slug, branchId: branch.id, doctorMemberId: doctor.id, serviceIds: [service.id, secondService.id], startsAt: '2026-09-14T10:00:00.000Z', firstName: 'Ada', lastName: 'Okafor', phone: '+234****5678', email: 'ada@example.com' },
    });
    expect(booking.statusCode).toBe(201);
    expect(booking.json().booking.status).toBe('requested');
    expect(booking.json().booking.serviceIds).toEqual([service.id, secondService.id]);
    expect(booking.json().booking.serviceName).toBe('Consultation + Scaling');
    expect((await repo.listAppointments(tenant.id))[0].serviceIds).toEqual([service.id, secondService.id]);
    const jobs = await repo.listNotificationJobs(tenant.id, { type: 'appointment_created' });
    expect(jobs).toHaveLength(2);
    expect((await repo.listQueueEntries(tenant.id))).toHaveLength(0);
    expect(jobs.map((job) => job.recipient)).toEqual(expect.arrayContaining(['ada@example.com', 'doctor@example.com']));
    const repeat = await app.inject({
      method: 'POST',
      url: '/api/public/booking',
      payload: { tenantSlug: tenant.slug, branchId: branch.id, doctorMemberId: doctor.id, serviceId: service.id, startsAt: '2026-09-14T10:30:00.000Z', firstName: 'Ada', lastName: 'Okafor', phone: '+2348012345678', email: 'ada@example.com', website: 'spam' },
    });
    expect(repeat.statusCode).toBe(400);
    await app.close();
  });
});
