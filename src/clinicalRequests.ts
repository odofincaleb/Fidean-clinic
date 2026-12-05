import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { requireAuth } from '../auth/context.js';
import { assertCan, memberCan } from '../auth/rbac.js';
import { httpError } from '../http/errors.js';
import { audit, staffAudit } from '../domain/clinicEvents.js';
import type { ClinicRepository } from '../repositories/ClinicRepository.js';

const optStr = z.preprocess((v) => (v === '' || v == null ? undefined : v), z.string().optional());

export function registerClinicalRequestRoutes(app: FastifyInstance, repo: ClinicRepository): void {
  // List clinical requests. Requester roles (doctor/nurse/branch_manager/owner/admin via
  // write_encounter) and store/pharmacist (manage_inventory) may view.
  app.get('/api/clinical-requests', async (request) => {
    const auth = await requireAuth(request, repo);
    if (!memberCan(auth.member, 'write_encounter') && !memberCan(auth.member, 'manage_inventory')) {
      throw httpError('FORBIDDEN', 403);
    }
    const query = z.object({ patientId: optStr, status: optStr }).parse(request.query);
    return { ok: true, clinicalRequests: await repo.listClinicalRequests(auth.tenantId, { patientId: query.patientId, status: query.status as any }) };
  });

  // Create + AUTO-APPROVE. The requester self-approves (approved_by_member_id = requester);
  // the audit log records who created it. Auto-approval keeps small procedure items moving.
  app.post('/api/clinical-requests', async (request, reply) => {
    const auth = await requireAuth(request, repo);
    assertCan(auth.member, 'write_encounter');
    const input = z.object({
      tenantId: z.string(),
      branchId: z.string(),
      patientId: z.string(),
      encounterId: optStr,
      procedureNotes: optStr,
      requesterMemberId: optStr,
      items: z.array(z.object({ inventoryItemId: z.string(), qtyRequested: z.number().int().positive() })).min(1),
    }).parse(request.body);
    if (input.tenantId !== auth.tenantId) throw httpError('FORBIDDEN', 403);
    const result = await repo.createClinicalRequest({
      tenantId: input.tenantId,
      branchId: input.branchId,
      patientId: input.patientId,
      encounterId: input.encounterId,
      procedureNotes: input.procedureNotes,
      requesterMemberId: input.requesterMemberId || auth.member.id,
      items: input.items,
    });
    await audit(repo, { tenantId: auth.tenantId, ...staffAudit(auth.member.id), action: 'clinical_request_create', objectType: 'clinical_request', objectId: result.id, details: { autoApproved: true, items: input.items.length } });
    await audit(repo, { tenantId: auth.tenantId, ...staffAudit(auth.member.id), action: 'clinical_request_auto_approved', objectType: 'clinical_request', objectId: result.id, details: { role: auth.member.role } });
    return reply.code(201).send({ ok: true, clinicalRequest: result });
  });

  // Store releases approved quantities. Stock is NOT reduced here — it reduces at close.
  app.post('/api/clinical-requests/:id/release', async (request, reply) => {
    const auth = await requireAuth(request, repo);
    assertCan(auth.member, 'manage_inventory');
    const params = z.object({ id: z.string() }).parse(request.params);
    const body = z.object({ items: z.array(z.object({ inventoryItemId: z.string(), qtyReleased: z.number().int() })).min(1) }).parse(request.body);
    if (body.items.some((i) => i.qtyReleased < 0)) throw httpError('RELEASE_QUANTITY_INVALID', 400);
    const result = await repo.releaseClinicalRequest(params.id, body.items);
    await audit(repo, { tenantId: auth.tenantId, ...staffAudit(auth.member.id), action: 'clinical_request_release', objectType: 'clinical_request', objectId: result.id, details: { status: result.status } });
    return reply.code(201).send({ ok: true, clinicalRequest: result });
  });

  // Close: recorded by the requester (or owner/admin override). Stock moves NOW (usage for
  // used, usage for wasted, return for unused) and the invoice is generated from USED qty.
  app.post('/api/clinical-requests/:id/close', async (request, reply) => {
    const auth = await requireAuth(request, repo);
    const params = z.object({ id: z.string() }).parse(request.params);
    const existing = await repo.getClinicalRequest(params.id);
    if (!existing) throw httpError('CLINICAL_REQUEST_NOT_FOUND', 404);
    const isRequester = existing.requesterMemberId === auth.member.id;
    const isManager = ['owner', 'admin'].includes(auth.member.role);
    if (!isRequester && !isManager) {
      throw httpError('FORBIDDEN', 403);
    }
    const body = z.object({ items: z.array(z.object({ inventoryItemId: z.string(), qtyUsed: z.number().int().nonnegative(), qtyReturned: z.number().int().nonnegative(), qtyWasted: z.number().int().nonnegative() })).min(1) }).parse(request.body);
    const result = await repo.closeClinicalRequest(params.id, body.items, auth.member.id);
    await audit(repo, { tenantId: auth.tenantId, ...staffAudit(auth.member.id), action: 'clinical_request_close', objectType: 'clinical_request', objectId: result.request.id, details: { invoiceId: result.invoice.id } });
    await audit(repo, { tenantId: auth.tenantId, ...staffAudit(auth.member.id), action: 'invoice_create', objectType: 'invoice', objectId: result.invoice.id, details: { source: 'clinical_request', clinicalRequestId: result.request.id } });
    return reply.code(201).send({ ok: true, clinicalRequest: result.request, invoice: result.invoice });
  });

  // Cancel: requester (or owner/admin override). Only before close.
  app.post('/api/clinical-requests/:id/cancel', async (request, reply) => {
    const auth = await requireAuth(request, repo);
    const params = z.object({ id: z.string() }).parse(request.params);
    const existing = await repo.getClinicalRequest(params.id);
    if (!existing) throw httpError('CLINICAL_REQUEST_NOT_FOUND', 404);
    const isRequester = existing.requesterMemberId === auth.member.id;
    const isManager = ['owner', 'admin'].includes(auth.member.role);
    if (!isRequester && !isManager) {
      throw httpError('FORBIDDEN', 403);
    }
    const result = await repo.cancelClinicalRequest(params.id);
    await audit(repo, { tenantId: auth.tenantId, ...staffAudit(auth.member.id), action: 'clinical_request_cancel', objectType: 'clinical_request', objectId: result.id });
    return reply.code(201).send({ ok: true, clinicalRequest: result });
  });
}