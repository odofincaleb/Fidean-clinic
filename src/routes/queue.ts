import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { requireAuth } from '../auth/context.js';
import { assertBranchAccess, assertCan } from '../auth/rbac.js';
import { hasRole } from '../domain/types.js';
import { httpError } from '../http/errors.js';
import type { ClinicRepository } from '../repositories/ClinicRepository.js';

export function registerQueueRoutes(app: FastifyInstance, repo: ClinicRepository): void {
  app.post('/api/queue', async (request, reply) => {
    const auth = await requireAuth(request, repo);
    assertCan(auth.member, 'create_appointment');
    const parsed = z.object({ tenantId: z.string(), branchId: z.string(), patientId: z.string(), serviceId: z.string().optional(), serviceIds: z.array(z.string()).min(1).optional(), preferredDoctorMemberId: z.string().optional(), attendingRole: z.string().optional(), priority: z.number().int().min(0).max(100).optional(), arrivedAt: z.string().datetime().optional() }).parse(request.body);
    const serviceIds = parsed.serviceIds?.length ? parsed.serviceIds : (parsed.serviceId ? [parsed.serviceId] : []);
    if (!serviceIds.length) throw httpError('SERVICE_REQUIRED', 400);
    const input = { ...parsed, serviceId: parsed.serviceId || serviceIds[0], serviceIds };
    if (input.tenantId !== auth.tenantId) throw httpError('FORBIDDEN', 403);
    assertBranchAccess(auth.member, input.branchId);
    return reply.code(201).send({ ok: true, queueEntry: await repo.createQueueEntry(input) });
  });

  app.get('/api/queue', async (request) => {
    const auth = await requireAuth(request, repo);
    assertCan(auth.member, 'view_patients');
    const query = z.object({ branchId: z.string().optional(), status: z.enum(['waiting', 'called', 'in_progress', 'completed', 'cancelled', 'no_show']).optional(), assignedDoctorMemberId: z.string().optional() }).parse(request.query);
    if (query.branchId) assertBranchAccess(auth.member, query.branchId);
    let entries = await repo.listQueueEntries(auth.tenantId, query);
    if (auth.member.branchIds.length > 0 && !hasRole(auth.member, 'owner') && !hasRole(auth.member, 'admin')) entries = entries.filter((x) => auth.member.branchIds.includes(x.branchId));
    return { ok: true, queueEntries: entries };
  });

  app.post('/api/queue/:queueEntryId/claim', async (request) => {
    const auth = await requireAuth(request, repo);
    if (!hasRole(auth.member, 'doctor') && !hasRole(auth.member, 'therapist')) throw httpError('FORBIDDEN', 403);
    const params = z.object({ queueEntryId: z.string() }).parse(request.params);
    const entry = await repo.getQueueEntry(params.queueEntryId);
    if (!entry) throw httpError('QUEUE_ENTRY_NOT_FOUND', 404);
    if (entry.tenantId !== auth.tenantId) throw httpError('FORBIDDEN', 403);
    assertBranchAccess(auth.member, entry.branchId);
    return { ok: true, queueEntry: await repo.claimQueueEntry(entry.id, auth.member.id) };
  });

  app.patch('/api/queue/:queueEntryId', async (request) => {
    const auth = await requireAuth(request, repo);
    assertCan(auth.member, 'create_appointment');
    const params = z.object({ queueEntryId: z.string() }).parse(request.params);
    const body = z.object({ patientId: z.string().optional(), serviceIds: z.array(z.string()).min(1).optional(), preferredDoctorMemberId: z.string().optional(), attendingRole: z.string().optional(), priority: z.number().int().min(0).max(100).optional() }).parse(request.body);
    const entry = await repo.getQueueEntry(params.queueEntryId);
    if (!entry) throw httpError('QUEUE_ENTRY_NOT_FOUND', 404);
    if (entry.tenantId !== auth.tenantId) throw httpError('FORBIDDEN', 403);
    assertBranchAccess(auth.member, entry.branchId);
    return { ok: true, queueEntry: await repo.updateQueueEntry(params.queueEntryId, body) };
  });

  app.patch('/api/queue/:queueEntryId/status', async (request) => {
    const auth = await requireAuth(request, repo);
    assertCan(auth.member, 'write_encounter');
    const params = z.object({ queueEntryId: z.string() }).parse(request.params);
    const body = z.object({ status: z.enum(['waiting', 'called', 'in_progress', 'completed', 'cancelled', 'no_show']), consultationId: z.string().optional() }).parse(request.body);
    const entry = await repo.getQueueEntry(params.queueEntryId);
    if (!entry) throw httpError('QUEUE_ENTRY_NOT_FOUND', 404);
    if (entry.tenantId !== auth.tenantId) throw httpError('FORBIDDEN', 403);
    assertBranchAccess(auth.member, entry.branchId);
    if ((hasRole(auth.member, 'doctor') || hasRole(auth.member, 'therapist')) && entry.assignedDoctorMemberId && entry.assignedDoctorMemberId !== auth.member.id) throw httpError('FORBIDDEN', 403);
    return { ok: true, queueEntry: await repo.transitionQueueEntry(entry.id, body.status, body.consultationId) };
  });
}
