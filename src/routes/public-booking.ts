import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { buildAvailabilitySlots, resolveDurationForServices } from '../domain/availability.js';
import { queueDoctorNotification, queuePatientNotification } from '../domain/clinicEvents.js';
import { httpError } from '../http/errors.js';
import type { ClinicRepository } from '../repositories/ClinicRepository.js';
import { hasRole, isBookableDoctor, specialistTagOf } from '../domain/types.js';

const configQuery = z.object({
  tenantSlug: z.string().min(2).max(80).regex(/^[a-z0-9-]+$/),
});

const availabilityQuery = configQuery.extend({
  branchId: z.string().min(1),
  doctorMemberId: z.string().min(1),
  date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  serviceId: z.string().optional(),
  serviceIds: z.string().optional(),
});

const bookingInput = z.object({
  tenantSlug: z.string().min(2).max(80).regex(/^[a-z0-9-]+$/),
  branchId: z.string().min(1),
  doctorMemberId: z.string().optional(),
  serviceId: z.string().optional(),
  serviceIds: z.array(z.string().min(1)).min(1).max(12).optional(),
  startsAt: z.string().datetime(),
  firstName: z.string().trim().min(1).max(80),
  lastName: z.string().trim().max(80).optional(),
  phone: z.string().trim().min(5).max(40),
  email: z.string().trim().email().max(160),
  notes: z.string().trim().max(1000).optional(),
  website: z.string().max(0).optional(),
});

type PublicTenant = NonNullable<Awaited<ReturnType<ClinicRepository['getTenant']>>>;

function publicTenant(tenants: PublicTenant[], slug: string): PublicTenant {
  const tenant = tenants.find((item) => item.slug === slug && item.status !== 'suspended');
  if (!tenant) throw httpError('BOOKING_TENANT_NOT_FOUND', 404);
  return tenant;
}

function assertActiveBranch(branch: { tenantId: string; status: string } | undefined, tenantId: string): asserts branch is { tenantId: string; status: 'active' } {
  if (!branch || branch.tenantId !== tenantId || branch.status !== 'active') throw httpError('BOOKING_BRANCH_NOT_FOUND', 404);
}

export function registerPublicBookingRoutes(app: FastifyInstance, repo: ClinicRepository): void {
  const requestCounts = new Map<string, { count: number; resetAt: number }>();

  function rateLimit(request: { ip: string }): void {
    const now = Date.now();
    const current = requestCounts.get(request.ip);
    if (!current || current.resetAt <= now) {
      requestCounts.set(request.ip, { count: 1, resetAt: now + 60_000 });
      return;
    }
    current.count += 1;
    if (current.count > 30) throw httpError('BOOKING_RATE_LIMITED', 429);
  }

  app.get('/api/public/booking/config', async (request) => {
    const query = configQuery.parse(request.query);
    const tenant = publicTenant(await repo.listTenants(), query.tenantSlug);
    const branches = (await repo.listBranches(tenant.id)).filter((branch) => branch.status === 'active');
    const services = (await repo.listServices(tenant.id)).filter((service) => service.active);
    const members = (await repo.listMembers(tenant.id)).filter((member) => member.status === 'active' && isBookableDoctor(member));
    return {
      ok: true,
      tenant: { name: tenant.name, slug: tenant.slug },
      branches: branches.map(({ id, name, address, phone }) => ({ id, name, address, phone })),
      services: services.map(({ id, name, durationMinutes, priceKobo, currency, branchId }) => ({ id, name, durationMinutes, priceKobo, currency, branchId })),
      doctors: members.map(({ id, displayName, specialization, specialistTag, branchIds }) => ({ id, name: displayName || specialistTagOf(members.find((item) => item.id === id)!), specialization, branchIds })),
    };
  });

  app.get('/api/public/booking/availability', async (request) => {
    const query = availabilityQuery.parse(request.query);
    const tenant = publicTenant(await repo.listTenants(), query.tenantSlug);
    const branch = await repo.getBranch(query.branchId);
    assertActiveBranch(branch, tenant.id);
    const doctor = await repo.getMember(query.doctorMemberId);
    if (!doctor || doctor.tenantId !== tenant.id || doctor.status !== 'active' || !isBookableDoctor(doctor)) throw httpError('BOOKING_DOCTOR_NOT_FOUND', 404);
    if (doctor.branchIds.length > 0 && !doctor.branchIds.includes(branch.id)) throw httpError('BOOKING_DOCTOR_NOT_AVAILABLE', 409);
    const schedules = (await repo.listDoctorSchedules(tenant.id, { branchId: branch.id, doctorMemberId: doctor.id })).filter((item) => item.active);
    const appointments = await repo.listAppointments(tenant.id, { branchId: branch.id, doctorMemberId: doctor.id });
    const services = await repo.listServices(tenant.id);
    const requestedServiceIds = query.serviceIds?.split(',').map((id) => id.trim()).filter(Boolean) || (query.serviceId ? [query.serviceId] : []);
    const selectedServices = requestedServiceIds.map((id) => services.find((item) => item.id === id && item.active));
    if (requestedServiceIds.length && selectedServices.some((service) => !service)) throw httpError('BOOKING_SERVICE_NOT_FOUND', 404);
    if (selectedServices.some((service) => service?.branchId && service.branchId !== branch.id)) throw httpError('BOOKING_SERVICE_NOT_AVAILABLE', 409);
    const durationMinutes = selectedServices.length ? selectedServices.reduce((sum, service) => sum + (service?.durationMinutes || 0), 0) : undefined;
    const result = buildAvailabilitySlots({
      date: query.date,
      schedules,
      appointments,
      slotMinutes: durationMinutes,
      durationFor: (item) => resolveDurationForServices(item.serviceIds, item.serviceName, services),
    });
    return { ok: true, date: query.date, branchId: branch.id, doctorMemberId: doctor.id, slotMinutes: result.slotMinutes, slots: result.slots.filter((slot) => slot.available) };
  });

  app.post('/api/public/booking', async (request, reply) => {
    rateLimit(request);
    const input = bookingInput.parse(request.body);
    if (input.website) throw httpError('BOOKING_INVALID_REQUEST', 400);
    const tenant = publicTenant(await repo.listTenants(), input.tenantSlug);
    const branch = await repo.getBranch(input.branchId);
    assertActiveBranch(branch, tenant.id);
    const services = await repo.listServices(tenant.id);
    const requestedServiceIds = input.serviceIds?.length ? input.serviceIds : (input.serviceId ? [input.serviceId] : []);
    if (!requestedServiceIds.length) throw httpError('BOOKING_SERVICE_REQUIRED', 400);
    const selectedServices = requestedServiceIds.map((id) => services.find((item) => item.id === id && item.active));
    if (selectedServices.some((service) => !service)) throw httpError('BOOKING_SERVICE_NOT_FOUND', 404);
    if (selectedServices.some((service) => service?.branchId && service.branchId !== branch.id)) throw httpError('BOOKING_SERVICE_NOT_AVAILABLE', 409);
    const doctor = input.doctorMemberId ? await repo.getMember(input.doctorMemberId) : undefined;
    if (input.doctorMemberId && (!doctor || doctor.tenantId !== tenant.id || doctor.status !== 'active' || !isBookableDoctor(doctor))) throw httpError('BOOKING_DOCTOR_NOT_FOUND', 404);
    if (doctor && doctor.branchIds.length > 0 && !doctor.branchIds.includes(branch.id)) throw httpError('BOOKING_DOCTOR_NOT_AVAILABLE', 409);
    const existing = await repo.listPatients(tenant.id);
    const normalizedEmail = input.email.toLowerCase();
    let patient = existing.find((item) => item.email?.toLowerCase() === normalizedEmail || item.phone === input.phone);
    if (!patient) {
      patient = await repo.createPatient({ tenantId: tenant.id, branchId: branch.id, firstName: input.firstName, lastName: input.lastName, phone: input.phone, email: input.email });
    } else if (patient.branchId !== branch.id) {
      patient = await repo.updatePatient(patient.id, { branchId: branch.id });
    }
    const appointment = await repo.createAppointment({
      tenantId: tenant.id,
      branchId: branch.id,
      patientId: patient.id,
      doctorMemberId: doctor?.id,
      serviceId: requestedServiceIds[0],
      serviceIds: requestedServiceIds,
      serviceName: selectedServices.map((service) => service!.name).join(' + '),
      startsAt: input.startsAt,
      notes: input.notes,
    });
    await queuePatientNotification(repo, { tenantId: tenant.id, patientId: patient.id, type: 'appointment_created', subject: 'Appointment request received', body: `Your appointment request for ${appointment.serviceName} on ${appointment.startsAt} has been received.` });
    await queueDoctorNotification(repo, { tenantId: tenant.id, doctorMemberId: appointment.doctorMemberId, type: 'appointment_created', subject: 'New public appointment request', body: `A new public booking request for ${appointment.serviceName} is scheduled for ${appointment.startsAt}.` });
    return reply.code(201).send({ ok: true, booking: { id: appointment.id, status: appointment.status, startsAt: appointment.startsAt, serviceName: appointment.serviceName, serviceIds: appointment.serviceIds, branchName: branch.name, doctorName: doctor ? doctor.displayName || specialistTagOf(doctor) : undefined } });
  });
}
