import 'dotenv/config';
import Fastify from 'fastify';
import cors from '@fastify/cors';
import multipart from '@fastify/multipart';
import staticPlugin from '@fastify/static';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { z } from 'zod';
import { requireAuth, signToken } from './auth/context.js';
import { registerAuthRoutes } from './routes/auth.js';
import { registerClinicalRoutes } from './routes/clinical.js';
import { registerQueueRoutes } from './routes/queue.js';
import { registerMessagesRoutes } from './routes/messages.js';
import { registerBroadcastRoutes } from './routes/broadcast.js';
import { registerPaymentsRoutes } from './routes/payments.js';
import { registerWalletRoutes } from './routes/wallet.js';
import { registerPortalRoutes } from './routes/portal.js';
import { registerReportsRoutes } from './routes/reports.js';
import { registerSettingsRoutes } from './routes/settings.js';
import { registerSyncRoutes } from './routes/sync.js';
import { registerReferralsRoutes } from './routes/referrals.js';
import { registerStaffMessagesRoutes } from './routes/staff-messages.js';
import { registerUploadRoutes } from './routes/upload.js';
import { registerInventoryRoutes } from './routes/inventory.js';
import { registerClinicalRequestRoutes } from './routes/clinicalRequests.js';
import { registerHmoRoutes } from './routes/hmo.js';
import { registerPublicBookingRoutes } from './routes/public-booking.js';
import { queuePatientNotification, queueDoctorNotification, staffAudit, audit } from './domain/clinicEvents.js';
import { assertBranchAccess, assertCan, canPerform, memberCan } from './auth/rbac.js';
import { hasRole } from './domain/types.js';
import { httpError } from './http/errors.js';
import type { ClinicRepository } from './repositories/ClinicRepository.js';
import { getClinicRepository } from './repositories/index.js';
import { SERVICE_NAME, SERVICE_VERSION } from './version.js';
import { buildAvailabilitySlots, resolveDurationMinutes } from './domain/availability.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const rootDir = join(__dirname, '..');

const tenantInput = z.object({ name: z.string().min(2), slug: z.string().min(2).regex(/^[a-z0-9-]+$/) });
const tenantPatch = z.object({ name: z.string().min(2).optional(), status: z.enum(['active', 'trial', 'suspended']).optional(), slug: z.string().min(2).optional() });
const branchInput = z.object({ tenantId: z.string().min(1), name: z.string().min(2), address: z.string().optional(), phone: z.string().optional() });
const branchPatch = z.object({ name: z.string().min(2).optional(), address: z.string().optional(), phone: z.string().optional(), status: z.enum(['active', 'inactive']).optional() });
// Platform super-admins reach a tenant through the admin portal and its tenant-access
// token, not through a staff seat — so they are hidden from the tenant's staff list.
// (Their membership row still exists: the audit trail references it by id.)
async function visibleMembers(repo: ClinicRepository, tenantId: string) {
  const members = await repo.listMembers(tenantId);
  const out: typeof members = [];
  for (const m of members) {
    const user = await repo.findUserByEmail(m.email);
    if (user?.isSuperAdmin) continue;
    out.push(m);
  }
  return out;
}

const memberInput = z.object({
  tenantId: z.string().min(1),
  email: z.string().email(),
  role: z.enum(['owner', 'admin', 'branch_manager', 'store_manager', 'pharmacist', 'doctor', 'receptionist', 'nurse', 'accountant', 'viewer']),
  additionalRoles: z.array(z.enum(['owner', 'admin', 'branch_manager', 'store_manager', 'pharmacist', 'doctor', 'receptionist', 'nurse', 'accountant', 'viewer'])).optional(),
  branchIds: z.array(z.string()).optional(),
  displayName: z.string().optional(),
  phone: z.string().optional(),
  specialization: z.string().optional(),
  qualifications: z.string().optional(),
  licenseNumber: z.string().optional(),
  specialistTag: z.string().optional(),
});
const memberPatch = z.object({
  displayName: z.string().optional(),
  role: z.enum(['owner', 'admin', 'branch_manager', 'pharmacist', 'store_manager', 'doctor', 'receptionist', 'nurse', 'accountant', 'viewer']).optional(),
  additionalRoles: z.array(z.enum(['owner', 'admin', 'branch_manager', 'store_manager', 'pharmacist', 'doctor', 'receptionist', 'nurse', 'accountant', 'viewer'])).optional(),
  branchIds: z.array(z.string()).optional(),
  status: z.enum(['invited', 'active', 'revoked']).optional(),
  phone: z.string().optional(),
  specialization: z.string().optional(),
  qualifications: z.string().optional(),
  licenseNumber: z.string().optional(),
  specialistTag: z.string().optional(),
});
const optionalGender = z.preprocess((value) => value === '' ? undefined : value, z.enum(['male', 'female']).optional());
const optionalPhone = z.preprocess((value) => value === '' ? undefined : value, z.string().min(5).optional());
const patientInput = z.object({ tenantId: z.string().min(1), branchId: z.string().optional(), clinicPatientId: z.string().optional(), firstName: z.string().min(1), lastName: z.string().optional(), phone: z.string().optional(), email: z.string().email().optional(), altPhone: z.string().optional(), dob: z.string().optional(), gender: optionalGender, bloodGroup: z.string().optional(), address: z.string().optional(), city: z.string().optional(), state: z.string().optional(), medicalHistory: z.string().optional() });
const patientPatch = z.object({ branchId: z.string().optional(), clinicPatientId: z.string().optional(), firstName: z.string().min(1).optional(), lastName: z.string().optional(), phone: optionalPhone, email: z.string().email().optional(), altPhone: z.string().optional(), dob: z.string().optional(), gender: optionalGender, bloodGroup: z.string().optional(), address: z.string().optional(), city: z.string().optional(), state: z.string().optional(), medicalHistory: z.string().optional() });
const patientImportMapping = z.object({
  clinicPatientId: z.string().optional(),
  firstName: z.string(),
  lastName: z.string().optional(),
  phone: z.string(),
  email: z.string().optional(),
  altPhone: z.string().optional(),
  dob: z.string().optional(),
  gender: z.string().optional(),
  bloodGroup: z.string().optional(),
  address: z.string().optional(),
  city: z.string().optional(),
  state: z.string().optional(),
  medicalHistory: z.string().optional(),
});
const patientBulkImportInput = z.object({
  tenantId: z.string().min(1),
  format: z.enum(['csv', 'excel']).optional(),
  content: z.string().optional(),
  rows: z.array(z.record(z.string(), z.unknown())).optional(),
  mapping: patientImportMapping,
  branchId: z.string().optional(),
});

function parseCsv(content: string): Record<string, string>[] {
  const rows: string[][] = [];
  let cell = '';
  let row: string[] = [];
  let quoted = false;
  for (let i = 0; i < content.length; i += 1) {
    const ch = content[i];
    const next = content[i + 1];
    if (ch === '"') {
      if (quoted && next === '"') { cell += '"'; i += 1; }
      else quoted = !quoted;
    } else if (ch === ',' && !quoted) {
      row.push(cell.trim()); cell = '';
    } else if ((ch === '\n' || ch === '\r') && !quoted) {
      if (ch === '\r' && next === '\n') i += 1;
      row.push(cell.trim()); cell = '';
      if (row.some(Boolean)) rows.push(row);
      row = [];
    } else {
      cell += ch;
    }
  }
  row.push(cell.trim());
  if (row.some(Boolean)) rows.push(row);
  const headers = rows.shift()?.map((header) => header.trim()) ?? [];
  return rows.map((values) => Object.fromEntries(headers.map((header, idx) => [header, values[idx] ?? ''])));
}

function normalizeImportCell(value: unknown): string | undefined {
  const normalized = String(value ?? '').trim().toLowerCase();
  if (!normalized || normalized === 'nil' || normalized === '-' || normalized === 'n/a') return undefined;
  return String(value ?? '').trim();
}
const serviceInput = z.object({
  tenantId: z.string().min(1),
  branchId: z.string().optional(),
  name: z.string().min(2),
  durationMinutes: z.number().int().positive().optional(),
  priceKobo: z.number().int().nonnegative().optional(),
  currency: z.enum(['NGN', 'USD']).optional(),
});
const servicePatch = z.object({
  name: z.string().min(2).optional(),
  durationMinutes: z.number().int().positive().optional(),
  priceKobo: z.number().int().nonnegative().optional(),
  currency: z.enum(['NGN', 'USD']).optional(),
  active: z.boolean().optional(),
  branchId: z.string().optional(),
});
const appointmentInput = z.object({
  tenantId: z.string().min(1),
  branchId: z.string().min(1),
  patientId: z.string().min(1),
  startsAt: z.string().datetime(),
  serviceName: z.string().min(2),
  doctorMemberId: z.string().optional(),
  serviceId: z.string().optional(),
  notes: z.string().optional(),
});
const appointmentPatch = z.object({
  startsAt: z.string().datetime().optional(),
  serviceName: z.string().min(2).optional(),
  doctorMemberId: z.string().optional(),
  notes: z.string().optional(),
});
const transitionInput = z.object({
  status: z.enum(['requested', 'confirmed', 'checked_in', 'completed', 'cancelled', 'no_show']),
});
function assertSameTenant(authTenantId: string, resourceTenantId: string): void {
  if (authTenantId !== resourceTenantId) throw httpError('FORBIDDEN', 403);
}

export function buildServer(options?: { repository?: ClinicRepository }) {
  const repo = options?.repository ?? getClinicRepository();
  const app = Fastify({ logger: false });

  app.register(multipart);
app.register(cors, { origin: true, methods: ['GET', 'HEAD', 'PUT', 'PATCH', 'POST', 'DELETE', 'OPTIONS'] });
  app.register(staticPlugin, {
    root: join(rootDir, 'public'),
    prefix: '/',
    // TASK-039: never let the HTML shell or the service worker script sit stale in
    // any cache. Version-busted app.js/style.css keep normal static caching.
    setHeaders(reply, path) {
      if (path.endsWith('/index.html') || path.endsWith('/sw.js')) {
        reply.header('Cache-Control', 'no-cache, no-store, must-revalidate');
      }
    },
  });

  app.get('/health', async () => ({ ok: true, service: SERVICE_NAME, version: SERVICE_VERSION }));

  registerAuthRoutes(app, repo);
  registerClinicalRoutes(app, repo);
  registerQueueRoutes(app, repo);
  registerSettingsRoutes(app, repo);
  registerReportsRoutes(app, repo);
  registerPaymentsRoutes(app, repo);
  registerWalletRoutes(app, repo);
  registerMessagesRoutes(app, repo);
  registerBroadcastRoutes(app, repo);
  registerPortalRoutes(app, repo);
  registerSyncRoutes(app, repo);
  registerReferralsRoutes(app, repo);
  registerStaffMessagesRoutes(app, repo);
  registerInventoryRoutes(app, repo);
  registerClinicalRequestRoutes(app, repo);
  registerUploadRoutes(app);
  registerHmoRoutes(app, repo);
  registerPublicBookingRoutes(app, repo);

  // Super Admin: list all tenants
  app.get('/api/super-admin/tenants', async (request) => {
    const auth = await requireAuth(request, repo);
    if (!hasRole(auth.member, 'owner') && !hasRole(auth.member, 'admin') && auth.member.role !== 'super_admin') throw httpError('FORBIDDEN', 403);
    const tenants = await repo.listTenants();
    const result = [];
    for (const tenant of tenants) {
      const settings = await repo.getSettings(tenant.id);
      const patients = await repo.listPatients(tenant.id);
      const appointments = await repo.listAppointments(tenant.id);
      const invoices = await repo.listInvoices(tenant.id);
      const members = await repo.listMembers(tenant.id);
      result.push({
        id: tenant.id,
        name: tenant.name,
        slug: tenant.slug,
        status: tenant.status,
        clinicName: settings?.clinicName || tenant.name,
        patientCount: patients.length,
        appointmentCount: appointments.length,
        revenueKobo: invoices.reduce((s, inv) => s + (inv.amountPaidKobo || 0), 0),
        staffCount: members.length,
      });
    }
    return { ok: true, tenants: result };
  });

  // Super Admin: enable or disable a tenant.
  app.patch('/api/super-admin/tenants/:tenantId', async (request) => {
    const auth = await requireAuth(request, repo);
    if (auth.member.role !== 'super_admin') throw httpError('FORBIDDEN', 403);
    const params = z.object({ tenantId: z.string().min(1) }).parse(request.params);
    const body = z.object({ status: z.enum(['active', 'suspended']) }).parse(request.body);
    const tenant = await repo.updateTenant(params.tenantId, { status: body.status });
    return { ok: true, tenant };
  });

  // Super Admin: permanently delete a tenant and its cascade-owned data.
  app.delete('/api/super-admin/tenants/:tenantId', async (request) => {
    const auth = await requireAuth(request, repo);
    if (auth.member.role !== 'super_admin') throw httpError('FORBIDDEN', 403);
    const params = z.object({ tenantId: z.string().min(1) }).parse(request.params);
    const body = z.object({ confirmSlug: z.string().min(2) }).parse(request.body);
    const tenant = await repo.getTenant(params.tenantId);
    if (!tenant) throw httpError('TENANT_NOT_FOUND', 404);
    if (body.confirmSlug !== tenant.slug) throw httpError('TENANT_DELETE_CONFIRMATION_MISMATCH', 400);
    await repo.deleteTenant(tenant.id);
    return { ok: true, deletedTenantId: tenant.id, slug: tenant.slug };
  });

  // Super Admin: get tenant access token
  app.post('/api/super-admin/tenant-access', async (request) => {
    const auth = await requireAuth(request, repo);
    if (auth.member.role !== 'super_admin') throw httpError('FORBIDDEN', 403);
    const body = z.object({ slug: z.string().min(1) }).parse(request.body);
    const tenants = await repo.listTenants();
    const tenant = tenants.find(t => t.slug === body.slug);
    if (!tenant) throw httpError('TENANT_NOT_FOUND', 404);
    if (tenant.status === 'suspended') throw httpError('TENANT_DISABLED', 403);
    const members = await repo.listMembers(tenant.id);
    // Find or create an admin membership for the super admin
    let member = members.find(m => m.email === auth.member.email);
    if (!member) {
      member = await repo.addMember({ tenantId: tenant.id, email: auth.member.email, role: 'admin', displayName: 'Super Admin' });
      const user = await repo.findUserByEmail(auth.member.email);
      if (user) await repo.linkUserToMembership(member.id, user.id);
    }
    const token = signToken({ memberId: member.id, tenantId: tenant.id, role: member.role, email: member.email });
    return { ok: true, token, tenantId: tenant.id, slug: tenant.slug };
  });

  // Data backup: export all clinic data. Owner / Super Admin only (Admin may NOT back up).
  app.get('/api/backup/json', async (request) => {
    const auth = await requireAuth(request, repo);
    if (!hasRole(auth.member, 'owner') && auth.member.role !== 'super_admin') {
      throw httpError('FORBIDDEN', 403);
    }
    const tenantId = auth.tenantId;
    if (!tenantId) {
      // Super admin with no tenant: nothing to export.
      return { ok: true, exportedAt: new Date().toISOString(), tenantId: '', data: {} };
    }
    const [
      patients, appointments, encounters, invoices, services, branches, members, prescriptions,
      hmoInsurances, doctorSchedules, referrals, patientDocuments, patientAccounts,
      inventoryItems, inventoryMovements, inventoryBatches, suppliers, clinicalRequests,
      notificationJobs, auditLogs, settings,
    ] = await Promise.all([
      repo.listPatients(tenantId),
      repo.listAppointments(tenantId),
      repo.listEncounters(tenantId),
      repo.listInvoices(tenantId),
      repo.listServices(tenantId),
      repo.listBranches(tenantId),
      repo.listMembers(tenantId),
      repo.listPrescriptions(tenantId),
      repo.listHmoInsurances(tenantId),
      repo.listDoctorSchedules(tenantId),
      repo.listReferrals(tenantId),
      repo.listPatientDocuments(tenantId),
      repo.listPatientAccounts(tenantId),
      repo.listInventoryItems(tenantId),
      repo.listInventoryMovements(tenantId),
      repo.listInventoryBatches(tenantId),
      repo.listSuppliers(tenantId),
      repo.listClinicalRequests(tenantId),
      repo.listNotificationJobs(tenantId),
      repo.listAuditLogs(tenantId),
      repo.getSettings(tenantId),
    ]);
    return {
      ok: true,
      exportedAt: new Date().toISOString(),
      tenantId,
      data: {
        patients, appointments, encounters, invoices, services, branches, members, prescriptions,
        hmoInsurances, doctorSchedules, referrals, patientDocuments, patientAccounts,
        inventoryItems, inventoryMovements, inventoryBatches, suppliers, clinicalRequests,
        notificationJobs, auditLogs, settings,
      },
    };
  });

  // SPA catch-all: serve index.html for all non-API routes
  app.setNotFoundHandler((_request, reply) => {
    const url = _request.url;
    if (url.startsWith('/api/') || url.startsWith('/health') || url.startsWith('/style.css') || url.startsWith('/app.js') || url.startsWith('/sw.js') || url.startsWith('/offline-') || url.startsWith('/favicon') || url.startsWith('/robots.txt')) {
      return reply.code(404).send({ message: `Route ${_request.method}:${url} not found`, error: 'Not Found', statusCode: 404 });
    }
    // TASK-039: navigation responses for the SPA shell must never be cached stale.
    reply.header('Cache-Control', 'no-cache, no-store, must-revalidate');
    return reply.sendFile('index.html');
  });

  app.post('/api/demo/celon', async () => {
    const snapshot = await repo.seedCelonDemo();
    const owner = snapshot.members.find((member) => member.role === 'owner');
    const token = owner
      ? signToken({ memberId: owner.id, tenantId: snapshot.tenant.id, role: owner.role, email: owner.email })
      : undefined;
    return {
      ok: true,
      snapshot,
      token,
      devPatientLogin: {
        tenantSlug: snapshot.tenant.slug,
        email: 'demo.patient@example.com',
        password: 'Passw0rd123',
      },
    };
  });

  app.get('/api/tenants', async (request) => {
    const auth = await requireAuth(request, repo);
    assertCan(auth.member, 'manage_branches');
    return { ok: true, tenants: (await repo.listTenants()).filter((tenant) => tenant.id === auth.tenantId) };
  });

  app.post('/api/tenants', async (request, reply) => {
    const input = tenantInput.parse(request.body);
    const tenant = await repo.createTenant(input);
    await audit(repo, { tenantId: tenant.id, ...staffAudit(''), action: 'tenant_create', objectType: 'tenant', objectId: tenant.id });
    return reply.code(201).send({ ok: true, tenant });
  });

  app.get('/api/tenants/:tenantId', async (request) => {
    const auth = await requireAuth(request, repo);
    const params = z.object({ tenantId: z.string() }).parse(request.params);
    assertSameTenant(auth.tenantId, params.tenantId);
    const tenant = await repo.getTenant(params.tenantId);
    if (!tenant) throw httpError('TENANT_NOT_FOUND', 404);
    return { ok: true, tenant };
  });

  app.patch('/api/tenants/:tenantId', async (request) => {
    const auth = await requireAuth(request, repo);
    assertCan(auth.member, 'manage_subscription');
    const params = z.object({ tenantId: z.string() }).parse(request.params);
    assertSameTenant(auth.tenantId, params.tenantId);
    return { ok: true, tenant: await repo.updateTenant(params.tenantId, tenantPatch.parse(request.body)) };
  });

  app.get('/api/tenants/:tenantId/snapshot', async (request) => {
    // SECURITY: this returns the whole tenant record (patients, encounters, invoices).
    // It was unauthenticated, so anyone with a tenant id could read patient data.
    const auth = await requireAuth(request, repo);
    const params = z.object({ tenantId: z.string() }).parse(request.params);
    assertSameTenant(auth.tenantId, params.tenantId);
    const snapshot = await repo.getTenantSnapshot(params.tenantId);
    // The portal renders its staff list from this snapshot, so it needs the same
    // filtering as GET /api/members (super admins must not appear as staff).
    snapshot.members = await visibleMembers(repo, params.tenantId);
    return { ok: true, snapshot };
  });

  app.get('/api/branches', async (request) => {
    const auth = await requireAuth(request, repo);
    const branches = await repo.visibleBranchesForMember(auth.member.id);
    return { ok: true, branches };
  });

  app.post('/api/branches', async (request, reply) => {
    const auth = await requireAuth(request, repo);
    assertCan(auth.member, 'manage_branches');
    const input = branchInput.parse(request.body);
    assertSameTenant(auth.tenantId, input.tenantId);
    return reply.code(201).send({ ok: true, branch: await repo.createBranch(input) });
  });

  app.delete('/api/branches/:branchId', async (request) => {
    const auth = await requireAuth(request, repo);
    assertCan(auth.member, 'manage_branches');
    const params = z.object({ branchId: z.string() }).parse(request.params);
    const branch = await repo.getBranch(params.branchId);
    if (!branch) throw httpError('BRANCH_NOT_FOUND', 404);
    assertSameTenant(auth.tenantId, branch.tenantId);
    await repo.deleteBranch(params.branchId);
    return { ok: true };
  });

  app.patch('/api/branches/:branchId', async (request) => {
    const auth = await requireAuth(request, repo);
    assertCan(auth.member, 'manage_branches');
    const params = z.object({ branchId: z.string() }).parse(request.params);
    const branch = await repo.getBranch(params.branchId);
    if (!branch) throw httpError('BRANCH_NOT_FOUND', 404);
    assertSameTenant(auth.tenantId, branch.tenantId);
    return { ok: true, branch: await repo.updateBranch(params.branchId, branchPatch.parse(request.body)) };
  });

  app.get('/api/members', async (request) => {
    const auth = await requireAuth(request, repo);
    if (!memberCan(auth.member, 'manage_staff') && !hasRole(auth.member, 'branch_manager')) {
      throw httpError('FORBIDDEN', 403);
    }
    return { ok: true, members: await visibleMembers(repo, auth.tenantId) };
  });

  app.post('/api/members', async (request, reply) => {
    const auth = await requireAuth(request, repo);
    assertCan(auth.member, 'manage_staff');
    const input = memberInput.parse(request.body);
    assertSameTenant(auth.tenantId, input.tenantId);
    return reply.code(201).send({ ok: true, member: await repo.addMember(input) });
  });

  app.patch('/api/members/:memberId', async (request) => {
    const auth = await requireAuth(request, repo);
    assertCan(auth.member, 'manage_staff');
    const params = z.object({ memberId: z.string() }).parse(request.params);
    const member = await repo.getMember(params.memberId);
    if (!member) throw httpError('MEMBER_NOT_FOUND', 404);
    assertSameTenant(auth.tenantId, member.tenantId);
    // Guard the owner account: never allow a member to demote the owner seat
    // (including their own), and never demote someone else's owner seat.
    const nextPatch = memberPatch.parse(request.body);
    if (member.role === 'owner' && nextPatch.role && nextPatch.role !== 'owner') {
      throw httpError('CANNOT_DEMOTE_OWNER', 403);
    }
    return { ok: true, member: await repo.updateMember(params.memberId, nextPatch) };
  });

  app.get('/api/patients', async (request) => {
    const auth = await requireAuth(request, repo);
    assertCan(auth.member, 'view_patients');
    const query = z.object({ branchId: z.string().optional() }).parse(request.query);
    const patients = await repo.listPatients(auth.tenantId);
    const filtered = query.branchId ? patients.filter((p) => p.branchId === query.branchId) : patients;
    return { ok: true, patients: filtered };
  });

  app.post('/api/patients', async (request, reply) => {
    const auth = await requireAuth(request, repo);
    if (!memberCan(auth.member, 'create_appointment') && !memberCan(auth.member, 'manage_appointments')) {
      throw httpError('FORBIDDEN', 403);
    }
    const input = patientInput.parse(request.body);
    assertSameTenant(auth.tenantId, input.tenantId);
    const patient = await repo.createPatient({ ...input, phone: input.phone ?? '' } as PatientInput);
    await audit(repo, { tenantId: auth.tenantId, ...staffAudit(auth.member.id), action: 'patient_create', objectType: 'patient', objectId: patient.id });
    return reply.code(201).send({ ok: true, patient });
  });

  app.post('/api/patients/bulk-import', async (request) => {
    const auth = await requireAuth(request, repo);
    if (!memberCan(auth.member, 'create_appointment') && !memberCan(auth.member, 'manage_appointments') && !memberCan(auth.member, 'manage_staff')) {
      throw httpError('FORBIDDEN', 403);
    }
    const input = patientBulkImportInput.parse(request.body);
    assertSameTenant(auth.tenantId, input.tenantId);
    const rows = input.rows ?? (input.content ? parseCsv(input.content) : []);
    const imported = [];
    const errors: Array<{ row: number; error: string; details?: string }> = [];
    const existing = await repo.listPatients(auth.tenantId);
    const existingClinicIds = new Set(existing.map((patient) => patient.clinicPatientId).filter(Boolean));
    const existingPhones = new Set(existing.map((patient) => patient.phone).filter(Boolean));
    for (const [index, row] of rows.entries()) {
      const mapped = {
        tenantId: input.tenantId,
        branchId: input.branchId,
        clinicPatientId: input.mapping.clinicPatientId ? normalizeImportCell(row[input.mapping.clinicPatientId]) : undefined,
        firstName: normalizeImportCell(row[input.mapping.firstName]) ?? '',
        lastName: input.mapping.lastName ? normalizeImportCell(row[input.mapping.lastName]) : undefined,
        phone: normalizeImportCell(row[input.mapping.phone]) ?? '',
        email: input.mapping.email ? normalizeImportCell(row[input.mapping.email]) : undefined,
        altPhone: input.mapping.altPhone ? normalizeImportCell(row[input.mapping.altPhone]) : undefined,
        dob: input.mapping.dob ? normalizeImportCell(row[input.mapping.dob]) : undefined,
        gender: input.mapping.gender ? normalizeImportCell(row[input.mapping.gender]) : undefined,
        bloodGroup: input.mapping.bloodGroup ? normalizeImportCell(row[input.mapping.bloodGroup]) : undefined,
        address: input.mapping.address ? normalizeImportCell(row[input.mapping.address]) : undefined,
        city: input.mapping.city ? normalizeImportCell(row[input.mapping.city]) : undefined,
        state: input.mapping.state ? normalizeImportCell(row[input.mapping.state]) : undefined,
        medicalHistory: input.mapping.medicalHistory ? normalizeImportCell(row[input.mapping.medicalHistory]) : undefined,
      };
      const rowNumber = index + 2;
            if (!mapped.firstName) { errors.push({ row: rowNumber, error: 'FIRST_NAME_REQUIRED' }); continue; }
            if (mapped.clinicPatientId && existingClinicIds.has(mapped.clinicPatientId)) { errors.push({ row: rowNumber, error: 'DUPLICATE_CLINIC_PATIENT_ID', details: mapped.clinicPatientId }); continue; }
            if (mapped.phone && existingPhones.has(mapped.phone)) { errors.push({ row: rowNumber, error: 'DUPLICATE_PHONE', details: mapped.phone }); continue; }
      const parsed = patientInput.safeParse(mapped);
      if (!parsed.success) { errors.push({ row: rowNumber, error: 'INVALID_PATIENT_DATA', details: parsed.error.issues.map((issue) => issue.message).join('; ') }); continue; }
      const patient = await repo.createPatient(parsed.data);
      imported.push(patient);
      if (patient.clinicPatientId) existingClinicIds.add(patient.clinicPatientId);
      if (patient.phone) existingPhones.add(patient.phone);
    }
    await audit(repo, { tenantId: auth.tenantId, ...staffAudit(auth.member.id), action: 'patients_bulk_import', objectType: 'patient', details: { imported: imported.length, failed: errors.length } });
    return { ok: true, summary: { total: rows.length, imported: imported.length, failed: errors.length }, patients: imported, errors };
  });

  app.patch('/api/patients/:patientId', async (request) => {
    const auth = await requireAuth(request, repo);
    if (!memberCan(auth.member, 'create_appointment') && !memberCan(auth.member, 'manage_appointments')) {
      throw httpError('FORBIDDEN', 403);
    }
    const params = z.object({ patientId: z.string() }).parse(request.params);
    const patient = await repo.getPatient(params.patientId);
    if (!patient) throw httpError('PATIENT_NOT_FOUND', 404);
    assertSameTenant(auth.tenantId, patient.tenantId);
    const updated = await repo.updatePatient(params.patientId, patientPatch.parse(request.body));
    await audit(repo, { tenantId: auth.tenantId, ...staffAudit(auth.member.id), action: 'patient_update', objectType: 'patient', objectId: params.patientId });
    return { ok: true, patient: updated };
  });

  app.get('/api/services', async (request) => {
    const auth = await requireAuth(request, repo);
    return { ok: true, services: await repo.listServices(auth.tenantId) };
  });

  app.post('/api/services', async (request, reply) => {
    const auth = await requireAuth(request, repo);
    assertCan(auth.member, 'manage_services');
    const input = serviceInput.parse(request.body);
    assertSameTenant(auth.tenantId, input.tenantId);
    if (hasRole(auth.member, 'branch_manager') && input.branchId) assertBranchAccess(auth.member, input.branchId);
    return reply.code(201).send({ ok: true, service: await repo.createService(input) });
  });

  app.delete('/api/services/:serviceId', async (request) => {
    const auth = await requireAuth(request, repo);
    assertCan(auth.member, 'manage_services');
    const params = z.object({ serviceId: z.string() }).parse(request.params);
    const service = await repo.getService(params.serviceId);
    if (!service) throw httpError('SERVICE_NOT_FOUND', 404);
    assertSameTenant(auth.tenantId, service.tenantId);
    await repo.deleteService(params.serviceId);
    return { ok: true };
  });

  app.patch('/api/services/:serviceId', async (request) => {
    const auth = await requireAuth(request, repo);
    assertCan(auth.member, 'manage_services');
    const params = z.object({ serviceId: z.string() }).parse(request.params);
    const service = await repo.getService(params.serviceId);
    if (!service) throw httpError('SERVICE_NOT_FOUND', 404);
    assertSameTenant(auth.tenantId, service.tenantId);
    if (hasRole(auth.member, 'branch_manager') && service.branchId) assertBranchAccess(auth.member, service.branchId);
    return { ok: true, service: await repo.updateService(params.serviceId, servicePatch.parse(request.body)) };
  });

  app.get('/api/appointments', async (request) => {
    const auth = await requireAuth(request, repo);
    const query = z.object({
      branchId: z.string().optional(),
      doctorMemberId: z.string().optional(),
      from: z.string().optional(),
      to: z.string().optional(),
      status: z.enum(['requested', 'confirmed', 'checked_in', 'completed', 'cancelled', 'no_show']).optional(),
    }).parse(request.query);
    let appointments = await repo.listAppointments(auth.tenantId, query);
    if ((hasRole(auth.member, 'branch_manager') || hasRole(auth.member, 'receptionist')) && auth.member.branchIds.length > 0) {
      appointments = appointments.filter((item) => auth.member.branchIds.includes(item.branchId));
    }
    if ((hasRole(auth.member, 'doctor') || hasRole(auth.member, 'therapist')) && auth.member.branchIds.length > 0) {
      appointments = appointments.filter((item) => item.doctorMemberId === auth.member.id || auth.member.branchIds.includes(item.branchId));
    }
    return { ok: true, appointments };
  });

  app.post('/api/appointments', async (request, reply) => {
    const auth = await requireAuth(request, repo);
    assertCan(auth.member, 'create_appointment');
    const input = appointmentInput.parse(request.body);
    assertSameTenant(auth.tenantId, input.tenantId);
    assertBranchAccess(auth.member, input.branchId);
    const appointment = await repo.createAppointment(input);
    await queuePatientNotification(repo, {
      tenantId: auth.tenantId,
      patientId: appointment.patientId,
      memberId: auth.member.id,
      type: 'appointment_created',
      subject: 'Appointment booked',
      body: `Appointment ${appointment.serviceName} was created.`,
    });
    await queueDoctorNotification(repo, {
      tenantId: auth.tenantId,
      doctorMemberId: appointment.doctorMemberId,
      type: 'appointment_created',
      subject: 'New appointment booked',
      body: `A new ${appointment.serviceName} appointment has been booked for ${appointment.startsAt}.`,
    });
    await audit(repo, { tenantId: auth.tenantId, ...staffAudit(auth.member.id), action: 'appointment_created', objectType: 'appointment', objectId: appointment.id });
    return reply.code(201).send({ ok: true, appointment });
  });

  app.get('/api/availability', async (request) => {
    const auth = await requireAuth(request, repo);
    const query = z.object({
      branchId: z.string(),
      doctorMemberId: z.string(),
      date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
    }).parse(request.query);
    assertBranchAccess(auth.member, query.branchId);
    const doctor = await repo.getMember(query.doctorMemberId);
    if (!doctor || doctor.tenantId !== auth.tenantId) throw httpError('INVALID_DOCTOR', 404);
    const schedules = (await repo.listDoctorSchedules(auth.tenantId, { branchId: query.branchId, doctorMemberId: query.doctorMemberId }))
      .filter((item) => item.active);
    const appointments = await repo.listAppointments(auth.tenantId, { branchId: query.branchId, doctorMemberId: query.doctorMemberId });
    const services = await repo.listServices(auth.tenantId);
    const { slotMinutes, slots } = buildAvailabilitySlots({
      date: query.date,
      schedules,
      appointments,
      durationFor: (item) => resolveDurationMinutes({ serviceName: item.serviceName }, services),
    });
    return { ok: true, date: query.date, branchId: query.branchId, doctorMemberId: query.doctorMemberId, slotMinutes, slots };
  });

  app.patch('/api/appointments/:appointmentId', async (request) => {
    const auth = await requireAuth(request, repo);
    assertCan(auth.member, 'manage_appointments');
    const params = z.object({ appointmentId: z.string() }).parse(request.params);
    const appointment = await repo.getAppointment(params.appointmentId);
    if (!appointment) throw httpError('APPOINTMENT_NOT_FOUND', 404);
    assertSameTenant(auth.tenantId, appointment.tenantId);
    assertBranchAccess(auth.member, appointment.branchId);
    return { ok: true, appointment: await repo.updateAppointment(params.appointmentId, appointmentPatch.parse(request.body)) };
  });

  app.post('/api/appointments/:appointmentId/transition', async (request) => {
    const auth = await requireAuth(request, repo);
    assertCan(auth.member, 'manage_appointments');
    const params = z.object({ appointmentId: z.string() }).parse(request.params);
    const appointment = await repo.getAppointment(params.appointmentId);
    if (!appointment) throw httpError('APPOINTMENT_NOT_FOUND', 404);
    assertSameTenant(auth.tenantId, appointment.tenantId);
    assertBranchAccess(auth.member, appointment.branchId);
    const body = transitionInput.parse(request.body);
    return { ok: true, appointment: await repo.transitionAppointment(params.appointmentId, body.status) };
  });

  app.setErrorHandler((error, _request, reply) => {
    const typedError = error as Error & { statusCode?: number; issues?: unknown };
    const status = typedError.statusCode ?? (typedError.name === 'ZodError' ? 400 : 400);
    reply.code(status).send({ ok: false, error: typedError.message });
  });

  return app;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const port = Number(process.env.PORT ?? 4310);
  // Default to 0.0.0.0 (all interfaces).
  // The previous fallback of 127.0.0.1 made the app reachable locally but
  // invisible to the internet whenever HOST was absent from the process
  // environment — which presents to users as a complete outage.
  // NOTE: use `||` not `??` — an EMPTY HOST (e.g. `export HOST=` or an
  // env-update restart) is NOT nullish, so `??` would hand '' to listen() and
  // Node would bind a loopback/dual-stack address instead of 0.0.0.0.
  const configuredHost = (process.env.HOST ?? '').trim();
  const host = configuredHost || '0.0.0.0';
  if (!configuredHost) {
    console.warn(`[BOOT] HOST not set or empty — defaulting to ${host} (all interfaces)`);
  }
  if (host === '127.0.0.1' || host === 'localhost') {
    console.warn(`[BOOT] WARNING: HOST=${host} binds loopback only — NOT reachable from the internet`);
  }
  buildServer()
    .listen({ port, host })
    .then(() => {
      console.log(`[BOOT] fidean-clinic-saas listening on ${host}:${port}`);
    })
    .catch((error) => {
    console.error(error);
    process.exit(1);
  });
}
