import {
  bindOfflineControls,
  isBrowserOffline,
  queueCreate,
  renderOfflinePanel,
  syncNow,
  warnIfUnsyncedThenClear,
} from './offline-sync.js';

const TOKEN_KEY = 'clinic_jwt';
const TENANT_KEY = 'clinic_tenant_id';

const seed = document.querySelector('#seed');
const logout = document.querySelector('#logout');
const dashboardLogout = document.querySelector('#dashboard-logout');
const patientDashboardLogout = document.querySelector('#patient-dashboard-logout');
const stats = document.querySelector('#stats');
const dashboard = document.querySelector('#dashboard');
const loginForm = document.querySelector('#login-form');
const registerForm = document.querySelector('#register-form');
const patientLoginForm = document.querySelector('#patient-login-form');
const authError = document.querySelector('#auth-error');
const showLogin = document.querySelector('#show-login');
const patientDashboard = document.querySelector('#patient-dashboard');
const MODE_KEY = 'clinic_session_mode';

let token = localStorage.getItem(TOKEN_KEY) || '';
let tenantId = localStorage.getItem(TENANT_KEY) || '';
let snapshot = null;
let sessionMode = localStorage.getItem(MODE_KEY) || 'staff';
let patientSummary = null;
let notifications = [];
let staffMessages = [];
let auditLogs = [];
let patientAccounts = [];
let systemStatus = null;
window.clinicToken = token;
let currentPatientId = null;
let currentMemberId = null;
let waitingQueue = [];
// Active walk-ins are stored in queue_entries, separately from planned appointments.
// null means the queue count was unavailable (for example, a role without view_patients).
let activeWalkInCount = null;
let patientImportRows = [];
let patientImportHeaders = [];

const PATIENT_IMPORT_FIELDS = [
  ['clinicPatientId', 'Clinic Patient ID'],
  ['firstName', 'First Name *'],
  ['lastName', 'Last Name'],
  ['phone', 'Phone *'],
  ['email', 'Email'],
  ['altPhone', 'Alternate Phone'],
  ['dob', 'Date of Birth'],
  ['gender', 'Gender'],
  ['bloodGroup', 'Blood Group'],
  ['address', 'Address'],
  ['city', 'City'],
  ['state', 'State'],
  ['medicalHistory', 'Medical History'],
];
const PATIENT_TEMPLATE_HEADERS = ['Existing Patient ID','First Name','Last Name','Phone','Email','Alternate Phone','Date of Birth','Gender','Blood Group','Address','City','State','Medical History'];

const ROLE_PERMS = {
  owner:   ['manage_staff','manage_branches','manage_services','manage_broadcast','manage_appointments','create_appointment','view_patients','write_encounter','manage_prescriptions','view_billing','manage_billing','view_reports','manage_subscription','manage_inventory','send_staff_messages','view_ledger','view_audit_logs','manage_referrals','manage_settings'],
  admin:   ['manage_staff','manage_branches','manage_services','manage_broadcast','manage_appointments','create_appointment','view_patients','write_encounter','manage_prescriptions','view_billing','manage_billing','view_reports','manage_inventory','dispense','send_staff_messages','view_ledger','view_audit_logs','manage_referrals','manage_settings'],
  branch_manager: ['manage_staff','manage_branches','manage_appointments','create_appointment','view_patients','write_encounter','view_billing','manage_billing','view_reports','manage_broadcast','send_staff_messages','view_ledger','view_audit_logs','manage_referrals'],
  doctor:  ['view_patients','write_encounter','manage_prescriptions','create_appointment','view_billing','send_staff_messages','manage_referrals'],
  receptionist: ['create_appointment','view_patients'],
  nurse:   ['view_patients','write_encounter','create_appointment','send_staff_messages','dispense'],
  therapist:  ['view_patients','write_encounter','manage_prescriptions','create_appointment','view_billing','send_staff_messages','manage_referrals'],
  accountant: ['view_billing','manage_billing','manage_services','view_reports','view_ledger'],
  store_manager: ['manage_inventory','dispense','send_staff_messages','view_patients','view_reports'],
  pharmacist: ['view_patients','view_billing','manage_billing','manage_inventory','dispense','send_staff_messages','view_ledger'],
  viewer:  ['view_patients','view_reports'],
};
let currentRole = null;
let currentRoles = [];
function setSessionRoles(member) {
  currentRole = member?.role || 'viewer';
  currentRoles = Array.from(new Set([member?.role, ...(member?.additionalRoles || [])].filter(Boolean)));
}
function currentHasRole(role) { return currentRoles.includes(role); }
// Full role set of a listed member (primary + additional).
function mRoles(m) { return Array.from(new Set([m.role, ...(m.additionalRoles || [])])); }
// A specialist is bookable as a doctor: holds the doctor role OR carries a specialist tag.
function isBookableDoc(m) { return mRoles(m).includes('doctor') || mRoles(m).includes('therapist') || !!(m.specialistTag || '').trim(); }
function docLabel(m) { return (m.displayName || m.email) + ((m.specialistTag || '').trim() ? ' (' + m.specialistTag.trim() + ')' : ''); }

function can(perm) {
  // Fail closed: before the session role is known, grant nothing.
  if (!currentRoles.length) return false;
  return currentRoles.some((r) => ROLE_PERMS[r]?.includes(perm) ?? false);
}

function applyRBAC(force) {
  const h = (sel, perm) => {
    const el = document.querySelector(sel);
    if (el) el.hidden = force === 'show' ? false : !can(perm);
  };
  // Static forms
  h('#member-form', 'manage_staff');
  h('#branch-form', 'manage_branches');
  h('#encounter-form', 'write_encounter');
  h('#appointment-form', 'create_appointment');
  h('#prescription-form', 'manage_prescriptions');
  h('#invoice-form', 'manage_billing');
  h('#notification-form', 'manage_appointments');
  h('#document-form', 'write_encounter');
  h('#patient-invite-form', 'manage_staff');
  h('#patient-import-card', 'create_appointment');
  h('#availability-form', 'manage_appointments');
  h('#schedule-form', 'manage_appointments');
  h('#service-form', 'manage_services');
  h('#notification-filter', 'manage_appointments');
  // Data backup is Owner / Super Admin only (never Admin or below).
  const backupCard = document.querySelector('#backup-card');
  if (backupCard) backupCard.hidden = !(currentHasRole('owner') || currentRole === 'super_admin');
  // Admin tabs
  const setTab = document.querySelector('.sidebar-item[data-tab="settings"]');
  if (setTab) setTab.hidden = !can('manage_settings');
  const repTab = document.querySelector('.sidebar-item[data-tab="reports"]');
  if (repTab) repTab.hidden = !can('view_reports');
  const msgTab = document.querySelector('.sidebar-item[data-tab="messaging"]');
  if (msgTab) msgTab.hidden = !can('send_staff_messages');
  const invTab = document.querySelector('.sidebar-item[data-tab="inventory"]');
  if (invTab) invTab.hidden = !can('manage_inventory');
  const pharmTab = document.querySelector('.sidebar-item[data-tab="pharmacy"]');
  if (pharmTab) pharmTab.hidden = !can('dispense');
  const ledTab = document.querySelector('.sidebar-item[data-tab="ledger"]');
  if (ledTab) ledTab.hidden = !can('view_ledger');
  const audTab = document.querySelector('.sidebar-item[data-tab="audit-logs"]');
  if (audTab) audTab.hidden = !can('view_audit_logs');
  const broadcastCard = document.querySelector('#broadcast-card');
  if (broadcastCard) broadcastCard.hidden = !can('manage_broadcast');

  // Keep the sidebar aligned with backend RBAC. Previously only a subset of
  // admin tabs were gated, so roles such as Store Manager saw inaccessible
  // Billing/clinical tabs even though the API correctly rejected them.
  const tabPermissions = {
    calendar: 'create_appointment',
    appointments: 'create_appointment',
    patients: 'view_patients',
    'add-patient': 'view_patients',
    branches: 'manage_branches',
    staff: 'manage_staff',
    services: 'manage_services',
    schedules: 'manage_appointments',
    encounters: 'write_encounter',
    prescriptions: 'manage_prescriptions',
    pharmacy: 'dispense',
    documents: 'write_encounter',
    billing: 'view_billing',
    'patient-portal': 'view_patients',
    notifications: 'manage_appointments',
    inventory: 'manage_inventory',
    reports: 'view_reports',
    messaging: 'send_staff_messages',
    'audit-logs': 'view_audit_logs',
    ledger: 'view_ledger',
    settings: 'manage_settings',
  };
  Object.entries(tabPermissions).forEach(([tab, perm]) => {
    const el = document.querySelector(`.sidebar-item[data-tab="${tab}"]`);
    if (el) el.hidden = !can(perm);
  });
}

function headers() {
  return {
    'Content-Type': 'application/json',
    Authorization: `Bearer ${token}`,
  };
}

function showError(message) {
  authError.hidden = !message;
  authError.textContent = message || '';
}

function safeText(v, fb='—') { return (v ?? fb); }

function showSuccessToast(message) {
  const toast = document.querySelector('#success-toast');
  if (!toast) return;
  toast.textContent = message;
  toast.hidden = false;
  toast.classList.add('show');
  window.clearTimeout(showSuccessToast.timer);
  showSuccessToast.timer = window.setTimeout(() => {
    toast.classList.remove('show');
    toast.hidden = true;
  }, 3600);
}

function showErrorToast(message) {
  const toast = document.querySelector('#success-toast');
  if (!toast) return;
  toast.textContent = '⚠ ' + message;
  toast.style.background = '#fef2f2';
  toast.style.color = '#b91c1c';
  toast.style.borderColor = '#fca5a5';
  toast.hidden = false;
  toast.classList.add('show');
  window.clearTimeout(showSuccessToast.timer);
  showSuccessToast.timer = window.setTimeout(() => {
    toast.classList.remove('show');
    toast.hidden = true;
    toast.style.background = '';
    toast.style.color = '';
    toast.style.borderColor = '';
  }, 5000);
}

function updateMsgUnreadBadge(count) {
  const b = document.querySelector('#msg-unread-badge');
  if (!b) return;
  b.textContent = count > 0 ? String(count) : '';
  b.hidden = count <= 0;
}

async function markAllStaffMessagesRead() {
  try {
    const res = await fetch('/api/staff-messages/read-all', { method: 'POST', headers: headers(), body: '{}' });
    if (res.ok) {
      const b = await res.json().catch(() => ({}));
      updateMsgUnreadBadge(0);
      if (b.marked) console.log('staff msgs marked read:', b.marked);
    }
  } catch (e) { /* non-fatal */ }
}

function compactFormData(data) {
  return Object.fromEntries(Object.entries(data).filter(([, value]) => String(value ?? '').trim() !== ''));
}

/* ── Patient autocomplete helper ── */
function renderPatientAutocomplete(containerId, fieldName, selectedPatientId) {
  const container = document.querySelector(`#${containerId}`);
  if (!container) return;
  const patient = selectedPatientId && snapshot ? snapshot.patients.find(p => p.id === selectedPatientId) : null;
  const display = patient ? `${patient.firstName}${patient.lastName ? ' ' + patient.lastName : ''}` : '';
  container.innerHTML = `
    <div class="ac-control">
      <input type="text" class="ac-input" placeholder="Search patient by name, clinic ID, or phone..." value="${escapeHtml(display)}" autocomplete="off" data-ac-field="${fieldName}" aria-autocomplete="list" />
      <span class="ac-selection-state" aria-live="polite">${patient ? `Selected: ${escapeHtml(patient.firstName)}${patient.lastName ? ' ' + escapeHtml(patient.lastName) : ''}` : 'Select a patient from the results'}</span>
    </div>
    <input type="hidden" class="ac-hidden" name="${fieldName}" value="${selectedPatientId || ''}" />
    <div class="ac-dropdown" hidden></div>`;
  const textInput = container.querySelector('.ac-input');
  setupAutocomplete(textInput, container);
}

function setupAutocomplete(textInput, container) {
  const hidden = container.querySelector('.ac-hidden');
  const dropdown = container.querySelector('.ac-dropdown');
  const state = container.querySelector('.ac-selection-state');

  const setState = (message, invalid = false) => {
    if (state) { state.textContent = message; state.classList.toggle('is-invalid', invalid); }
    textInput.classList.toggle('is-invalid', invalid);
    textInput.setAttribute('aria-invalid', invalid ? 'true' : 'false');
  };

  textInput.addEventListener('input', () => {
    if (!snapshot) return;
    const q = textInput.value.toLowerCase().trim();
    hidden.value = '';
    setState(q ? 'Select a patient from the results' : 'Search and select a patient', Boolean(q));
    if (!q) { dropdown.hidden = true; return; }
    const matches = snapshot.patients.filter(p =>
      `${p.firstName} ${p.lastName || ''}`.toLowerCase().includes(q) ||
      (p.clinicPatientId && p.clinicPatientId.toLowerCase().includes(q)) ||
      p.phone.includes(q) || p.patientCode.toLowerCase().includes(q)
    ).slice(0, 8);
    if (!matches.length) { setState('No matching patient found', true); dropdown.hidden = true; return; }
    dropdown.hidden = false;
    dropdown.innerHTML = matches.map(p =>
      `<div class="ac-item" data-patient-id="${p.id}"><strong>${escapeHtml(p.firstName)} ${escapeHtml(p.lastName || '')}</strong><small>${p.clinicPatientId ? 'ID: ' + p.clinicPatientId + ' · ' : ''}${p.phone}${p.email ? ' · ' + p.email : ''}</small></div>`
    ).join('');
  });

  dropdown.addEventListener('click', (e) => {
    const item = e.target.closest('.ac-item');
    if (!item) return;
    const pid = item.dataset.patientId;
    const patient = snapshot.patients.find(p => p.id === pid);
    if (!patient) return;
    textInput.value = `${patient.firstName}${patient.lastName ? ' ' + patient.lastName : ''}`;
    hidden.value = pid;
    setState(`Selected: ${patient.firstName}${patient.lastName ? ' ' + patient.lastName : ''}`);
    dropdown.hidden = true;
    // Dispatch patient-selected event for billing autoload
    container.dispatchEvent(new CustomEvent('patient-selected', { detail: { patientId: pid, patient } }));
    // Auto-populate email field if this is the patient-invite autocomplete
    if (container.id === 'patient-invite-ac') {
      const emailInput = container.closest('form')?.querySelector('[name="email"]');
      if (emailInput && patient.email) emailInput.value = patient.email;
    }
  });

  document.addEventListener('click', (e) => {
    if (!container.contains(e.target)) dropdown.hidden = true;
  });

  textInput.addEventListener('blur', () => setTimeout(() => {
    dropdown.hidden = true;
    if (!hidden.value && textInput.value.trim()) setState('Select a patient from the results', true);
  }, 200));
}

function renderServiceAutocomplete(containerId, selectedServiceId = '') {
  const container = document.querySelector(`#${containerId}`);
  if (!container || !snapshot) return;
  const input = container.querySelector('.ac-input');
  const hidden = container.querySelector('.ac-hidden');
  const dropdown = container.querySelector('.ac-dropdown');
  const state = container.querySelector('.ac-selection-state');
  if (container._serviceBound) {
    hidden.value = selectedServiceId || '';
    return;
  }
  container._serviceBound = true;
  const setState = (message, invalid = false) => {
    state.textContent = message;
    state.classList.toggle('service-chip', message.startsWith('Selected:'));
    state.classList.toggle('is-invalid', invalid);
    input.classList.toggle('is-invalid', invalid);
  };
  input.addEventListener('input', () => {
    const query = input.value.trim().toLowerCase();
    hidden.value = '';
    setState(query ? 'Select a service from the results' : 'Search and select a service', Boolean(query));
    if (!query) { dropdown.hidden = true; return; }
    const matches = snapshot.services.filter((service) =>
      `${service.name} ${service.description || ''}`.toLowerCase().includes(query)
    ).slice(0, 8);
    if (!matches.length) { setState('No matching service found', true); dropdown.hidden = true; return; }
    dropdown.innerHTML = matches.map((service) =>
      `<div class="ac-item" data-service-id="${service.id}"><strong>${escapeHtml(service.name)}</strong><small>${service.durationMinutes} min · ₦${service.priceKobo.toLocaleString()}</small></div>`
    ).join('');
    dropdown.hidden = false;
  });
  dropdown.addEventListener('pointerdown', (event) => {
    const item = event.target.closest('.ac-item');
    if (item) event.preventDefault();
  });
  dropdown.addEventListener('click', (event) => {
    const item = event.target.closest('.ac-item');
    if (!item) return;
    const service = snapshot.services.find((entry) => entry.id === item.dataset.serviceId);
    if (!service) return;
    input.value = '';
    hidden.value = service.id;
    setState(`Selected: ${service.name}`);
    dropdown.hidden = true;
  });
  document.addEventListener('click', (event) => {
    if (!container.contains(event.target)) dropdown.hidden = true;
  });
  input.addEventListener('blur', () => setTimeout(() => {
    dropdown.hidden = true;
    if (!hidden.value && input.value.trim()) setState('Select a service from the results', true);
  }, 200));
}

function renderMultiServiceAutocomplete(containerId = 'appointment-service-ac', selectId = 'appointment-service-select', summaryId = 'appointment-selected-services') {
  const container = document.querySelector(`#${containerId}`);
  if (!container || !snapshot || container._serviceBound) return;
  const input = container.querySelector('.ac-input');
  const select = container.querySelector(`#${selectId}`);
  const dropdown = container.querySelector('.ac-dropdown');
  const summary = container.querySelector(`#${summaryId}`);
  if (!input || !select || !dropdown || !summary) return;
  container._serviceBound = true;
  const redraw = () => {
    const selected = [...select.options].filter((option) => option.selected);
    summary.innerHTML = selected.length ? selected.map((option) => `<button type="button" class="service-chip" data-remove-service="${option.value}">${escapeHtml(option.textContent)} ×</button>`).join('') : 'No services selected';
  };
  input.addEventListener('input', () => {
    const query = input.value.trim().toLowerCase();
    if (!query) { dropdown.hidden = true; return; }
    const selectedIds = new Set([...select.selectedOptions].map((option) => option.value));
    const matches = snapshot.services.filter((service) => !selectedIds.has(service.id) && `${service.name} ${service.description || ''}`.toLowerCase().includes(query)).slice(0, 8);
    dropdown.innerHTML = matches.map((service) => `<div class="ac-item" data-service-id="${service.id}"><strong>${escapeHtml(service.name)}</strong><small>${service.durationMinutes} min · ₦${service.priceKobo.toLocaleString()}</small></div>`).join('');
    dropdown.hidden = !matches.length;
  });
  dropdown.addEventListener('pointerdown', (event) => { if (event.target.closest('.ac-item')) event.preventDefault(); });
  dropdown.addEventListener('click', (event) => {
    const item = event.target.closest('.ac-item');
    if (!item) return;
    const service = snapshot.services.find((entry) => entry.id === item.dataset.serviceId);
    if (!service) return;
    let option = [...select.options].find((entry) => entry.value === service.id);
    if (!option) { option = new Option(service.name, service.id); select.add(option); }
    option.selected = true;
    input.value = '';
    dropdown.hidden = true;
    redraw();
  });
  summary.addEventListener('click', (event) => {
    const button = event.target.closest('[data-remove-service]');
    if (!button) return;
    const option = [...select.options].find((entry) => entry.value === button.dataset.removeService);
    if (option) option.remove();
    redraw();
  });
  redraw();
}

// ── Consultation context: shows the selected patient's medical history, the current
//    appointment/service, and how many prior consultations/prescriptions they have.
function refreshEncounterContext() {
  const panel = document.querySelector('#encounter-context');
  if (!panel) return;
  const pidField = document.querySelector('#encounter-patient-ac .ac-hidden');
  const patientId = pidField ? pidField.value : '';
  const apptId = document.querySelector('#encounter-appointment-select')?.value || '';
  const patient = patientId ? (snapshot.patients || []).find(p => p.id === patientId) : null;
  const appt = apptId ? (snapshot.appointments || []).find(a => a.id === apptId) : null;
  const priorEncs = patientId ? (snapshot.encounters || []).filter(e => e.patientId === patientId && e.id !== currentEncounterEditId) : [];
  const priorRx = patientId ? (snapshot.prescriptions || []).filter(p => p.patientId === patientId) : [];
  const mh = document.querySelector('#enc-context-mh');
  if (mh) mh.textContent = (patient && patient.medicalHistory) ? patient.medicalHistory : 'None on file';
  const svc = document.querySelector('#enc-context-service');
  if (svc) {
    const queueService = activeQueueServiceId ? (snapshot.services || []).find((service) => service.id === activeQueueServiceId) : null;
    svc.textContent = queueService?.name || (appt ? (appt.serviceName || 'Appointment') : 'Walk-in / no appointment');
  }
  const pp = document.querySelector('#enc-context-prior');
  if (pp) pp.textContent = String(priorEncs.length);
  const prx = document.querySelector('#enc-context-rx');
  if (prx) prx.textContent = String(priorRx.length);
  panel.hidden = !patientId;
}

// Consultation history belongs to the selected patient, not to the empty
// consultation form. Keep it hidden until a patient is selected.
function renderEncounterHistory(patientId) {
  const list = document.querySelector('#encounter-list');
  const heading = document.querySelector('#encounter-history-heading');
  if (!list) return;
  if (!patientId) {
    list.innerHTML = '';
    list.hidden = true;
    if (heading) heading.hidden = true;
    return;
  }
  const patientEncounters = (snapshot.encounters || []).filter((item) => item.patientId === patientId);
  list.hidden = false;
  if (heading) heading.hidden = false;
  list.innerHTML = patientEncounters.length ? patientEncounters.map((item) => {
    const hasSpecialist = item.specialistData && item.specialistData.type && item.specialistData.findings && Object.keys(item.specialistData.findings).length;
    const doctor = (snapshot.members || []).find(m => m.id === item.doctorMemberId);
    const doctorName = doctor ? (doctor.displayName || doctor.email || '') : '';
    return `<article class="card-rich card-clickable" data-encounter-id="${item.id}"><h3>${item.reason || 'Consultation'}</h3><p class="card-meta"><span class="badge ${item.status === 'signed' ? 'badge-active' : ''}">${item.status === 'signed' ? 'signed' : 'unsigned'}</span>${doctorName ? ' · <span class="badge badge-active">' + esc(doctorName) + '</span>' : ''} · ${item.diagnosis || "No diagnosis"}${item.bloodPressure ? ' · BP ' + item.bloodPressure : ''}${item.temperatureC ? ' · ' + item.temperatureC + '°C' : ''}${hasSpecialist ? ' · <span class="specialist-badge">Chart</span>' : ''}${hasSpecialist ? ' <span class="dash-finding-note">' + Object.values(item.specialistData.findings).map(function(f){return f.note||''}).filter(Boolean).join('; ') + '</span>' : ''}</p>${item.status !== 'signed' && can('write_encounter') ? '<button data-sign="' + item.id + '">Sign as complete</button>' : item.status === 'signed' ? '<small class="locked-note">🔒 Signed — read-only</small>' : ''}</article>`;
  }).join('') : '<p class="detail-empty">No previous consultations for this patient.</p>';
  renderPatientReferrals(patientId);
  renderConsultAppointments(patientId);
}
let currentEncounterEditId = '';

// ── Pharmacy queue: list issued/partially-dispensed prescriptions, filterable by
//    patient + branch, with per-item partial dispense input and a "Charge patient"
//    action that creates an invoice (stock deducted only on payment approval).
function renderPharmacyQueue() {
  const list = document.querySelector('#pharmacy-list');
  if (!list) return;
  const pid = document.querySelector('#pharmacy-patient-ac .ac-hidden')?.value || '';
  const branchId = document.querySelector('#pharmacy-branch-select')?.value || '';
  const rx = (snapshot.prescriptions || []).filter((p) => ['issued', 'partially_dispensed'].includes(p.status));
  const q = rx.filter((p) => {
    if (pid && p.patientId !== pid) return false;
    const encounter = (snapshot.encounters || []).find(e => e.id === p.encounterId);
    if (branchId && encounter && encounter.branchId !== branchId) return false;
    return true;
  });
  if (!q.length) { list.innerHTML = '<p class="detail-empty">No prescriptions ready for dispensing. Search a patient or pick a branch.</p>'; return; }
  const invItems = snapshot.inventoryItems || [];
  list.innerHTML = q.map((p) => {
    const patient = (snapshot.patients || []).find(pt => pt.id === p.patientId);
    const pname = patient ? `${patient.firstName} ${patient.lastName || ''}`.trim() : 'Patient';
    const rows = p.items.map((it, idx) => {
      const inv = it.inventoryItemId ? invItems.find(i => i.id === it.inventoryItemId) : null;
      const prescribed = it.quantity ?? 1;
      const remaining = prescribed - (it.dispensedQty ?? 0);
      const stockLabel = inv ? ` · stock ${inv.currentStock}${inv.unit ? ' ' + escapeHtml(inv.unit) : ''}` : '';
      const invNote = inv ? `<span class="badge badge-active" title="Dispensed ${it.dispensedQty ?? 0} of ${prescribed}; ${it.backorderedQty ?? 0} backordered">inventory</span>` : '<span class="badge">free-text</span>';
      const chargeInput = (remaining > 0 && it.inventoryItemId) ? `<td><input type="number" class="pharm-qty" data-rx="${p.id}" data-item="${it.inventoryItemId}" data-remaining="${remaining}" min="1" max="${remaining}" value="${remaining}" placeholder="qty" /></td>` : `<td>${remaining > 0 ? '—' : 'full'}${it.backorderedQty ? ` (${it.backorderedQty} backordered)` : ''}</td>`;
      return `<tr><td>${escapeHtml(it.medication)} ${invNote}</td><td>${prescribed}</td><td>${it.dispensedQty ?? 0}</td><td>${it.backorderedQty ?? 0}</td>${chargeInput}</tr>`;
    }).join('');
    return `<article class="card-rich"><h3>${escapeHtml(pname)} · ${p.status === 'partially_dispensed' ? 'partially dispensed' : 'ready to dispense'}</h3><p class="card-meta">${patient?.clinicPatientId ? 'ID: ' + escapeHtml(patient.clinicPatientId) : ''}${patient?.phone ? ' · ' + escapeHtml(patient.phone) : ''}</p>
      <table class="rx-table"><thead><tr><th>Medication</th><th>Rx</th><th>Disp.</th><th>Backorder</th><th>Qty now</th></tr></thead><tbody>${rows}</tbody></table>
      <div class="notif-actions" style="margin-top:8px"><button class="btn" data-charge-rx="${p.id}">Charge patient → invoice</button></div>
    </article>`;
  }).join('') || '<p class="detail-empty">No matching prescriptions.</p>';
}

function chargePrescription(rxId) {
  const frame = document.querySelector(`[data-charge-rx="${rxId}"]`)?.closest('article');
  if (!frame) return;
  const rows = frame.querySelectorAll('.pharm-qty');
  const items = [];
  rows.forEach((input) => {
    const q = Number(input.value);
    if (q && q >= 1 && q <= Number(input.dataset.remaining)) items.push({ inventoryItemId: input.dataset.item, quantity: q });
  });
  if (!items.length) { showErrorToast('Set at least one quantity to dispense.'); return; }
  const branchId = document.querySelector('#pharmacy-branch-select')?.value;
  if (!branchId) { showErrorToast('Select a branch.'); return; }
  const rxPatient = (snapshot.prescriptions || []).find(p => p.id === rxId)?.patientId;
  const encounter = (snapshot.encounters || []).find(e => e.patientId === rxPatient);
  const useBranch = branchId || encounter?.branchId || (snapshot.branches || [])[0]?.id;
  if (!useBranch) { showErrorToast('No branch available.'); return; }
  fetch(`/api/prescriptions/${rxId}/charge`, {
    method: 'POST', headers: headers(),
    body: JSON.stringify({ branchId: useBranch, items }),
  }).then(r => r.json()).then((d) => {
    if (d.ok) {
      showSuccessToast(`Invoice ` + (d.invoice?.invoiceNumber || '') + ' created — appears in Billing.');
      refresh();
    } else {
      showErrorToast(d.error || 'Charge failed');
    }
  }).catch((e) => showErrorToast('Charge failed: ' + (e.message || e)));
}

function syncPatientAutocompletes() {
  ['encounter-patient-ac', 'prescription-patient-ac', 'invoice-patient-ac', 'document-patient-ac', 'patient-invite-ac', 'appointment-patient-ac'].forEach(id => {
    const container = document.querySelector(`#${id}`);
    if (!container) return;
    const hidden = container.querySelector('.ac-hidden');
    if (hidden && !hidden.value) {
      // First-time render with empty value
      const textInput = container.querySelector('.ac-input');
      if (textInput && !textInput._bound) {
        textInput._bound = true;
        setupAutocomplete(textInput, container);
      }
    }
  });
}

/* ── Specialist chart state ── */
let currentEncounterSpecialistData = {};
let currentEncounterSpecialistType = '';
let activeQueueEntryId = '';
let activeQueueServiceId = '';

/* ── Consultation prescription draft items (accumulate until Save consultation) ── */
let consultationRxItems = [];

function renderConsultRxItems() {
  const box = document.querySelector('#consult-rx-items');
  if (!box) return;
  if (!consultationRxItems.length) { box.innerHTML = ''; return; }
  box.innerHTML = consultationRxItems.map((it, i) => {
    const parts = [it.medication];
    if (it.dosage) parts.push(escapeHtml(it.dosage));
    if (it.frequency) parts.push(escapeHtml(it.frequency));
    if (it.duration) parts.push(escapeHtml(it.duration));
    parts.push(`Qty ${it.quantity || 1}`);
    return `<div class="rx-item"><span><strong>${escapeHtml(it.medication)}</strong>${parts.slice(1).map((p) => ' · ' + p).join('')}</span><button type="button" class="btn-outline btn-sm" data-remove-rx="${i}" title="Remove item">✕</button></div>`;
  }).join('');
}

function addConsultRxItem() {
  const med = (document.querySelector('#consult-medication')?.value || '').trim();
  if (!med) {
    showErrorToast('Enter a medication or item before adding.');
    document.querySelector('#consult-medication')?.focus();
    return;
  }
  const val = (n) => (document.querySelector('#encounter-form [name="' + n + '"]')?.value || '').trim();
  consultationRxItems.push({
    medication: med,
    dosage: val('consultDosage') || undefined,
    frequency: val('consultFrequency') || undefined,
    duration: val('consultDuration') || undefined,
    quantity: Number(document.querySelector('#encounter-form [name="consultQuantity"]')?.value || 1) || 1,
    instructions: val('consultInstructions') || undefined,
    inventoryItemId: document.querySelector('#consult-inventory-item-id')?.value || undefined,
  });
  renderConsultRxItems();
  persistConsultDraft();
  // Clear the add row so the next item can be entered; keep the rest of the consultation untouched.
  document.querySelector('#consult-medication').value = '';
  document.querySelector('#consult-inventory-item-id').value = '';
  for (const n of ['consultDosage', 'consultFrequency', 'consultDuration', 'consultInstructions']) {
    const f = document.querySelector('#encounter-form [name="' + n + '"]');
    if (f) f.value = '';
  }
  const qty = document.querySelector('#encounter-form [name="consultQuantity"]');
  if (qty) qty.value = '1';
  const results = document.querySelector('#consult-rx-results');
  if (results) { results.hidden = true; results.innerHTML = ''; }
  document.querySelector('#consult-medication').focus();
}

document.querySelector('#consult-add-rx-btn')?.addEventListener('click', addConsultRxItem);

// Enter inside any consultation prescription input ADDS the item instead of submitting the whole consultation.
document.querySelector('.consult-prescription-box')?.addEventListener('keydown', (e) => {
  if (e.key !== 'Enter') return;
  const t = e.target;
  const names = ['consultMedication', 'consultDosage', 'consultFrequency', 'consultDuration', 'consultQuantity', 'consultInstructions'];
  if (t && t.name && names.includes(t.name)) {
    e.preventDefault();
    addConsultRxItem();
  }
});

// Remove a drafted item without touching the rest of the consultation.
document.querySelector('#consult-rx-items')?.addEventListener('click', (e) => {
  const btn = e.target.closest('[data-remove-rx]');
  if (btn) { consultationRxItems.splice(Number(btn.dataset.removeRx), 1); renderConsultRxItems(); persistConsultDraft(); }
});

/* ── Consultation treatment action plan (accumulate + tick Done until Save/Complete) ── */
let consultationTreatmentItems = [];

function renderConsultTreatmentItems() {
  const box = document.querySelector('#consult-treatment-items');
  if (!box) return;
  if (!consultationTreatmentItems.length) { box.innerHTML = ''; return; }
  box.innerHTML = consultationTreatmentItems.map((it, i) => (
    `<div class="treatment-item"><label class="treatment-item-label"><input type="checkbox" data-treatment-done="${i}" ${it.done ? 'checked' : ''} /> <span class="${it.done ? 'treatment-done-text' : ''}">${escapeHtml(it.description)}</span></label><button type="button" class="btn-outline btn-sm" data-remove-treatment="${i}" title="Remove">✕</button></div>`
  )).join('');
}

function addConsultTreatment() {
  const inp = document.querySelector('#consult-treatment-input');
  const desc = (inp?.value || '').trim();
  if (!desc) { showErrorToast('Enter a treatment or action before adding.'); inp?.focus(); return; }
  consultationTreatmentItems.push({ description: desc, done: false });
  renderConsultTreatmentItems();
  persistConsultDraft();
  inp.value = '';
  inp.focus();
}

document.querySelector('#consult-add-treatment-btn')?.addEventListener('click', addConsultTreatment);
document.querySelector('#consult-treatment-input')?.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') { e.preventDefault(); addConsultTreatment(); }
});
document.querySelector('#consult-treatment-items')?.addEventListener('change', (e) => {
  const cb = e.target.closest('[data-treatment-done]');
  if (cb) { consultationTreatmentItems[Number(cb.dataset.treatmentDone)].done = cb.checked; renderConsultTreatmentItems(); persistConsultDraft(); }
});
document.querySelector('#consult-treatment-items')?.addEventListener('click', (e) => {
  const btn = e.target.closest('[data-remove-treatment]');
  if (btn) { consultationTreatmentItems.splice(Number(btn.dataset.removeTreatment), 1); renderConsultTreatmentItems(); persistConsultDraft(); }
});

/* ── Consultation draft persistence ──
   Autosaves the unsaved consultation (patient, clinical fields, prescriptions,
   specialist chart) to localStorage so an in-progress consultation survives a
   page refresh. Cleared only when the consultation is saved or a new patient is
   claimed. */
const CLINIC_DRAFT_KEY = 'clinic_consult_draft_v1';
let _restoringDraft = false;

function collectConsultDraft() {
  const v = (sel) => { const el = document.querySelector(sel); return el ? el.value : ''; };
  return {
    patientId: v('#encounter-patient-ac .ac-hidden'),
    patientLabel: v('#encounter-patient-ac .ac-input'),
    branchId: v('#encounter-form [name=branchId]'),
    doctorMemberId: v('#encounter-form [name=doctorMemberId]'),
    appointmentId: v('#encounter-form [name=appointmentId]'),
    reason: v('#encounter-form [name=reason]'),
    diagnosis: v('#encounter-form [name=diagnosis]'),
    clinicalNotes: v('#encounter-form [name=clinicalNotes]'),
    bloodPressure: v('#encounter-form [name=bloodPressure]'),
    temperatureC: v('#encounter-form [name=temperatureC]'),
    chartNotes: v('textarea[name="chartNotes"]'),
    diagramType: currentEncounterSpecialistType,
    specialistData: currentEncounterSpecialistData,
    rxItems: Array.isArray(consultationRxItems) ? consultationRxItems : [],
    treatmentItems: Array.isArray(consultationTreatmentItems) ? consultationTreatmentItems : [],
    discountNote: v('textarea[name="discountNote"]'),
  };
}

function persistConsultDraft() {
  if (!document.querySelector('#encounter-form')) return;
  try { localStorage.setItem(CLINIC_DRAFT_KEY, JSON.stringify(collectConsultDraft())); } catch (_) {}
}

function clearConsultDraft() {
  try { localStorage.removeItem(CLINIC_DRAFT_KEY); } catch (_) {}
  consultationRxItems = [];
  renderConsultRxItems();
  consultationTreatmentItems = [];
  renderConsultTreatmentItems();
  currentEncounterSpecialistData = {};
  currentEncounterSpecialistType = '';
}

function restoreConsultDraft() {
  let draft = null;
  try { draft = JSON.parse(localStorage.getItem(CLINIC_DRAFT_KEY) || 'null'); } catch (_) {}
  if (!draft || typeof draft !== 'object') return;
  const set = (sel, val) => { const el = document.querySelector(sel); if (el && typeof el.value === 'string' && val != null && val !== '') el.value = val; };
  if (draft.patientId) {
    _restoringDraft = true;
    try {
      renderPatientAutocomplete('encounter-patient-ac', 'patientId', draft.patientId);
      const encAc = document.querySelector('#encounter-patient-ac');
      if (encAc) encAc.dispatchEvent(new CustomEvent('patient-selected', { detail: { patientId: draft.patientId } }));
    } finally { _restoringDraft = false; }
  }
  set('#encounter-form [name=branchId]', draft.branchId);
  set('#encounter-form [name=doctorMemberId]', draft.doctorMemberId);
  set('#encounter-form [name=appointmentId]', draft.appointmentId);
  set('#encounter-form [name=reason]', draft.reason);
  set('#encounter-form [name=diagnosis]', draft.diagnosis);
  set('#encounter-form [name=clinicalNotes]', draft.clinicalNotes);
  set('#encounter-form [name=bloodPressure]', draft.bloodPressure);
  set('#encounter-form [name=temperatureC]', draft.temperatureC);
  set('textarea[name="chartNotes"]', draft.chartNotes);
  if (draft.diagramType) {
    currentEncounterSpecialistType = draft.diagramType;
    currentEncounterSpecialistData = draft.specialistData || {};
    const sel = document.querySelector('#diagram-type');
    if (sel) sel.value = draft.diagramType;
    renderCurrentSpecialistChart();
  }
  consultationRxItems = Array.isArray(draft.rxItems) ? draft.rxItems : [];
  renderConsultRxItems();
  consultationTreatmentItems = Array.isArray(draft.treatmentItems) ? draft.treatmentItems : [];
  renderConsultTreatmentItems();
  set('textarea[name="discountNote"]', draft.discountNote);
  persistConsultDraft();
}

function bindConsultDraftPersistence() {
  const form = document.querySelector('#encounter-form');
  if (!form || form._draftBound) return;
  form._draftBound = true;
  form.addEventListener('input', persistConsultDraft);
  form.addEventListener('change', persistConsultDraft);
  const notes = document.querySelector('textarea[name="chartNotes"]');
  if (notes) notes.addEventListener('input', persistConsultDraft);
  const dt = document.querySelector('#diagram-type');
  if (dt) dt.addEventListener('change', persistConsultDraft);
  const encAc = document.querySelector('#encounter-patient-ac');
  if (encAc && !encAc._draftClearBound) {
    encAc._draftClearBound = true;
    // Claiming/picking a different patient starts a fresh draft. The restore
    // path suppresses this (guard flag) so a refresh restores instead of clearing.
    encAc.addEventListener('patient-selected', () => { if (!_restoringDraft) clearConsultDraft(); });
  }
}

function syncChartNotesField() {
  // chartNotes textarea lives OUTSIDE #encounter-form (associated via form="encounter-form"),
  // so a descendant selector never matches. Select it directly.
  const field = document.querySelector('textarea[name="chartNotes"]');
  if (!field) return;
  const marker = '\n\nChart findings:\n';
  const manual = String(field.value || '').split(marker)[0].trimEnd();
  const findings = Object.entries(currentEncounterSpecialistData).map(([targetId, finding]) => {
    const label = window.SpecialistCharts?.describeTarget?.(currentEncounterSpecialistType, targetId) || `Target ${targetId}`;
    return `• ${label}: ${finding.value}${finding.note ? ` — ${finding.note}` : ''}`;
  });
  field.value = findings.length ? `${manual}${marker}${findings.join('\n')}`.trim() : manual;
}

function renderCurrentSpecialistChart() {
  const area = document.querySelector('#diagram-render-area');
  if (!area) return;
  const type = currentEncounterSpecialistType;
  if (!type || !window.SpecialistCharts) {
    area.innerHTML = '';
    return;
  }
  const mod = window.SpecialistCharts.getModule(type);
  if (!mod) { area.innerHTML = '<p class="hint">Canvas type not available.</p>'; return; }
  mod.render(area, currentEncounterSpecialistData, (targetId) => {
    const existing = currentEncounterSpecialistData[targetId] || {};
    // Single-click behavior: always open/edit the panel. Never clear by clicking the tooth/target itself.
    area.querySelector('#diagram-finding-panel')?.remove();
    const panelDiv = document.createElement('div');
    panelDiv.id = 'diagram-finding-panel';
    area.appendChild(panelDiv);
    mod.renderFinding(panelDiv, targetId, existing,
      (saved) => {
        const tid = saved.toothId || targetId;
        currentEncounterSpecialistData[tid] = saved;
        syncChartNotesField();
        persistConsultDraft();
        renderCurrentSpecialistChart();
      },
      (tid) => {
        const key = tid || targetId;
        delete currentEncounterSpecialistData[key];
        syncChartNotesField();
        persistConsultDraft();
        renderCurrentSpecialistChart();
      }
    );
    panelDiv.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  });
}

function buildSpecialistPayload() {
  if (!currentEncounterSpecialistType || !Object.keys(currentEncounterSpecialistData).length || !window.SpecialistCharts) return undefined;
  const mod = window.SpecialistCharts.getModule(currentEncounterSpecialistType);
  const annotations = Object.entries(currentEncounterSpecialistData).map(([targetId, finding], index) => ({
    id: `annotation_${index + 1}`,
    targetSystemNumber: targetId,
    anatomicalDescription: window.SpecialistCharts.describeTarget?.(currentEncounterSpecialistType, targetId) || `Target ${targetId}`,
    findingType: finding.value,
    note: finding.note,
    canvasCoordinates: window.SpecialistCharts.coordinatesFor?.(currentEncounterSpecialistType, targetId),
    numberingSystem: finding.numberingSystem || mod?.numberingSystem,
    createdAt: new Date().toISOString(),
  }));
  return {
    type: currentEncounterSpecialistType,
    chartType: mod?.chartType || currentEncounterSpecialistType,
    specialty: mod?.specialty,
    standard: mod?.standard,
    numberingSystem: mod?.numberingSystem,
    findings: currentEncounterSpecialistData,
    annotations,
  };
}

function initSpecialistCharts() {
  const select = document.querySelector('#diagram-type');
  if (!select || select._specialistBound) return;
  select._specialistBound = true;
  select.addEventListener('change', () => {
    currentEncounterSpecialistType = select.value;
    currentEncounterSpecialistData = {};
    renderCurrentSpecialistChart();
  });
}

window.addEventListener('pageshow', (event) => {
  if (event.persisted) window.location.reload();
});
if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', initSpecialistCharts);
} else {
  initSpecialistCharts();
}

function formDataWithAc(formEl) {
  const data = Object.fromEntries(new FormData(formEl));
  // Merge hidden autocomplete values that FormData may not capture
  formEl.querySelectorAll('.patient-ac .ac-hidden').forEach(h => {
    if (h.name && h.value) data[h.name] = h.value;
  });
  return data;
}

/* ── Inventory autocomplete for billing ── */
var _invItems = [];
function setupInventoryAutocomplete() {
  var inp = document.querySelector('#inv-inv-search');
  var res = document.querySelector('#inv-inv-results');
  if (!inp) return;
  // Load inventory if not cached
  if (_invItems.length === 0) {
    fetch('/api/inventory', { headers: headers() }).then(r => r.json()).then(d => {
      if (d.ok) _invItems = d.items || [];
    }).catch(() => {});
  }
  inp.addEventListener('input', function() {
    var q = this.value.toLowerCase().trim();
    if (!q) { res.style.display = 'none'; return; }
    var matches = _invItems.filter(function(i) { return i.currentStock > 0 && i.name.toLowerCase().includes(q); }).slice(0, 8);
    if (matches.length === 0) { res.style.display = 'none'; return; }
    res.innerHTML = matches.map(function(i) {
      return '<div class="inv-item" data-id="' + i.id + '" data-price="' + i.sellingPriceKobo + '" data-stock="' + i.currentStock + '" style="padding:6px 10px;cursor:pointer;border-bottom:1px solid #eee;font-size:13px">' +
        '<strong>' + i.name + '</strong> <span style="float:right">₦' + i.sellingPriceKobo.toLocaleString() + '</span><br>' +
        '<small style="color:var(--text-tertiary)">Stock: ' + i.currentStock + ' · ' + (i.unit || '') + '</small>' +
        '</div>';
    }).join('');
    res.style.display = 'block';
    res.querySelectorAll('.inv-item').forEach(function(el) {
      el.addEventListener('click', function() {
        document.querySelector('#inv-desc').value = this.dataset.id ? this.querySelector('strong').textContent + ' (inv)' : '';
        document.querySelector('input[name="unitPrice"]').value = this.dataset.price;
        res.style.display = 'none';
        inp.value = this.querySelector('strong').textContent;
        // Store selected inventory id
        document.querySelector('#inv-desc').dataset.inventoryItemId = this.dataset.id;
      });
    });
  });
  document.addEventListener('click', function(e) {
    if (!inp.contains(e.target) && !res.contains(e.target)) res.style.display = 'none';
  });
}

function setSession(nextToken, nextTenantId, mode = 'staff') {
  token = nextToken;
  tenantId = nextTenantId;
  sessionMode = mode;
  window.clinicToken = token;
  localStorage.setItem(TOKEN_KEY, token);
  localStorage.setItem(TENANT_KEY, tenantId);
  localStorage.setItem(MODE_KEY, mode);
  if (logout) logout.hidden = false;
  dashboard.hidden = mode !== 'staff';
  patientDashboard.hidden = mode !== 'patient';
  if (dashboardLogout) dashboardLogout.hidden = dashboard.hidden;
  if (patientDashboardLogout) patientDashboardLogout.hidden = patientDashboard.hidden;
  // Hide auth views and super admin when workspace is shown
  ['clinic-home-view', 'super-admin-view', 'register-view', 'tenant-view'].forEach(id => {
    const el = document.querySelector(`#${id}`);
    if (el) el.hidden = true;
  });
  const sa = document.querySelector('#super-admin-workspace');
  if (sa) sa.hidden = true;
  const dashHeader = document.querySelector('#dashboard > header');
  if (dashHeader) dashHeader.hidden = false;
  const ws = document.querySelector('#dashboard > .workspace-grid');
  if (ws) ws.hidden = false;
  const badge = document.querySelector('#role-badge');
  if (badge) badge.textContent = currentRole || '';
}

function clearSession() {
  token = '';
  tenantId = '';
  snapshot = null;
  patientSummary = null;
  notifications = [];
  auditLogs = [];
  patientAccounts = [];
  sessionMode = 'staff';
  currentRole = null;
  currentRoles = [];
  window.clinicToken = '';
  localStorage.removeItem(TOKEN_KEY);
  localStorage.removeItem(TENANT_KEY);
  localStorage.removeItem(MODE_KEY);
  if (logout) logout.hidden = true;
  dashboard.hidden = true;
  patientDashboard.hidden = true;
  const hero = document.querySelector('.hero');
  if (hero) hero.hidden = false;
  if (stats) stats.innerHTML = '';
  const badge = document.querySelector('#role-badge');
  if (badge) badge.textContent = '';
  const lastSlug = localStorage.getItem('lastTenantSlug');
  navigateTo(lastSlug ? `/${lastSlug}` : '/');
}

function card(label, value) {
  return `<article class="stat"><strong>${value}</strong><span>${label}</span></article>`;
}

function option(id, label) {
  return `<option value="${id}">${label}</option>`;
}


function renderDashboard() {
  const dash = document.querySelector('#dashboard-view');
  if (!dash || !snapshot) return;

  /* ── Metric cards ── */
  const totalRevenue = (snapshot.invoices || []).reduce((s, inv) => s + (inv.amountPaidKobo || 0), 0);
  document.querySelector('#dash-metrics').innerHTML = [
    { label: 'Patients', value: snapshot.patients.length, icon: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M17 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M23 21v-2a4 4 0 0 0-3-3.87"/><path d="M16 3.13a4 4 0 0 1 0 7.75"/></svg>' },
    { label: 'Appointments', value: snapshot.appointments.length, icon: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="4" width="18" height="18" rx="2" ry="2"/><line x1="16" y1="2" x2="16" y2="6"/><line x1="8" y1="2" x2="8" y2="6"/><line x1="3" y1="10" x2="21" y2="10"/><circle cx="12" cy="16" r="1"/></svg>' },
    { label: 'Walk-ins', value: activeWalkInCount ?? '—', icon: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M22 21v-2a4 4 0 0 0-3-3.87"/><path d="M16 3.13a4 4 0 0 1 0 7.75"/></svg>' },
    { label: 'Staff', value: snapshot.members.length, icon: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2"/><circle cx="12" cy="7" r="4"/></svg>' },
    { label: 'Branches', value: snapshot.branches.length, icon: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 9l9-7 9 7v11a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/><polyline points="9 22 9 12 15 12 15 22"/></svg>' },
    { label: 'Revenue', value: '₦' + totalRevenue.toLocaleString(), icon: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><line x1="12" y1="1" x2="12" y2="23"/><path d="M17 5H9.5a3.5 3.5 0 0 0 0 7h5a3.5 3.5 0 0 1 0 7H6"/></svg>' },
  ].map(m => `<article class="dash-metric"><span class="dash-metric-icon">${m.icon}</span><div><strong>${m.value}</strong><span>${m.label}</span></div></article>`).join('');

  /* ── Today's appointments ── */
  const today = new Date().toISOString().slice(0, 10);
  const todayAppts = (snapshot.appointments || []).filter(a => (a.startsAt || '').slice(0, 10) === today);
  document.querySelector('#today-count').textContent = todayAppts.length;
  if (todayAppts.length === 0) {
    document.querySelector('#dash-appointments-body').innerHTML = '<p class="dash-empty">No appointments for today.</p>';
  } else {
    document.querySelector('#dash-appointments-body').innerHTML = todayAppts.slice(0, 6).map(a => {
      const branch = snapshot.branches.find(b => b.id === a.branchId);
      const patient = snapshot.patients.find(p => p.id === a.patientId);
      const time = a.startsAt ? new Date(a.startsAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : '';
      return `<div class="dash-appt-row ${a.status}">
        <span class="dash-appt-time">${time}</span>
        <span class="dash-appt-patient">${patient?.firstName || 'Patient'}</span>
        <span class="dash-appt-service">${a.serviceName}</span>
        <span class="dash-appt-branch">${branch?.name || ''}</span>
        <span class="dash-appt-status">${a.status}</span>
      </div>`;
    }).join('');
  }

  /* ── Recent encounters ── */
  const encounters = (snapshot.encounters || []).slice(-5).reverse();
  document.querySelector('#encounter-count').textContent = encounters.length;
  if (encounters.length === 0) {
    document.querySelector('#dash-activity-body').innerHTML = '<p class="dash-empty">No recent consultations.</p>';
  } else {
    document.querySelector('#dash-activity-body').innerHTML = encounters.map(e => {
      const patient = snapshot.patients.find(p => p.id === e.patientId);
      const date = e.createdAt ? new Date(e.createdAt).toLocaleDateString() : '';
      return `<div class="dash-activity-item">
        <span class="dash-activity-dot"></span>
        <div>
          <strong>${e.reason || 'Consultation'}</strong>
          <p>${patient?.firstName || 'Patient'} · ${e.status === 'signed' ? 'signed' : 'unsigned'} · ${date}</p>
          ${e.diagnosis ? `<small>${e.diagnosis}</small>` : ''}
        </div>
      </div>`;
    }).join('');
  }

  /* ── Pending items ── */
  const draftInvoices = (snapshot.invoices || []).filter(i => i.status === 'draft');
  const draftPrescriptions = (snapshot.prescriptions || []).filter(p => p.status === 'draft' || p.status === 'pending');
  const queuedNotifs = (snapshot.notificationJobs || []).filter(n => n.status === 'queued');
  const pendingParts = [];
  if (draftInvoices.length) pendingParts.push(`${draftInvoices.length} draft invoice${draftInvoices.length > 1 ? 's' : ''}`);
  if (draftPrescriptions.length) pendingParts.push(`${draftPrescriptions.length} pending prescription${draftPrescriptions.length > 1 ? 's' : ''}`);
  if (queuedNotifs.length) pendingParts.push(`${queuedNotifs.length} queued notification${queuedNotifs.length > 1 ? 's' : ''}`);
  document.querySelector('#dash-pending-body').innerHTML = pendingParts.length
    ? '<p class="dash-pending-list">' + pendingParts.join(' · ') + '</p>'
    : '<p class="dash-empty">All caught up — no pending items.</p>';

  /* ── Stats footer ── */
  document.querySelector('#dash-stats').innerHTML = [
    { label: 'Services', value: (snapshot.services || []).length },
    { label: 'Schedules', value: (snapshot.doctorSchedules || []).length },
    { label: 'Prescriptions', value: (snapshot.prescriptions || []).length },
    { label: 'Invoices', value: (snapshot.invoices || []).length },
    { label: 'Documents', value: (snapshot.patientDocuments || []).length },
    { label: 'Patient acc.', value: (snapshot.patientAccounts || patientAccounts).length },
    { label: 'Notifications', value: (snapshot.notificationJobs || notifications).length },
    { label: 'Audit logs', value: (snapshot.auditLogs || auditLogs).length },
    { label: 'Tenant', value: snapshot.tenant.name },
  ].map(s => `<article class="dash-stat"><strong>${s.value}</strong><span>${s.label}</span></article>`).join('');
}

function renderDoctorOnCall() {
  const host = document.querySelector('#doctor-on-call');
  if (!host) return;
  const branchId = document.querySelector('#appointment-form [name="branchId"]')?.value || '';
  if (!branchId) { host.innerHTML = ''; return; }
  const now = new Date();
  const windowStart = new Date(now);
  windowStart.setMinutes(0, 0, 0);
  const hours = Array.from({ length: 24 }, (_, i) => new Date(windowStart.getTime() + i * 3600000));
  const schedules = (snapshot.doctorSchedules || []).filter((s) => s.active && s.branchId === branchId);
  const appointments = (snapshot.appointments || []).filter((a) => a.branchId === branchId && ['requested', 'confirmed', 'checked_in', 'completed'].includes(a.status));
  const services = snapshot.services || [];
  const durationFor = (appointment) => String(appointment.serviceName || '').split(' + ').filter(Boolean).reduce((total, name) => total + (services.find((s) => s.name.toLowerCase() === name.trim().toLowerCase())?.durationMinutes || 30), 0);
  const isScheduled = (schedule, slot) => {
    if (schedule.weekday !== slot.getUTCDay()) return false;
    const slotStart = slot.getUTCHours() * 60 + slot.getUTCMinutes();
    const slotEnd = slotStart + 60;
    const scheduleStart = Number(schedule.startsAt.slice(0, 2)) * 60 + Number(schedule.startsAt.slice(3, 5));
    const scheduleEnd = Number(schedule.endsAt.slice(0, 2)) * 60 + Number(schedule.endsAt.slice(3, 5));
    return slotEnd > scheduleStart && slotStart < scheduleEnd;
  };
  const doctors = (snapshot.members || []).filter((member) => isBookableDoc(member) && member.status === 'active' && schedules.some((s) => s.doctorMemberId === member.id && hours.some((slot) => isScheduled(s, slot))));
  if (!doctors.length) {
    host.innerHTML = '<h3>Doctors on call in the next 24 hours</h3><p class="doctor-on-call-subtitle">No doctors have an active schedule for this branch in the next 24 hours.</p>';
    return;
  }
  const hourLabel = (slot) => slot.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit', hour12: true });
  const rows = doctors.map((doctor) => {
    const doctorSchedules = schedules.filter((s) => s.doctorMemberId === doctor.id);
    const cells = hours.map((slot) => {
      const slotEnd = new Date(slot.getTime() + 3600000);
      const onCall = doctorSchedules.some((s) => isScheduled(s, slot));
      const booked = onCall && appointments.some((a) => a.doctorMemberId === doctor.id && new Date(a.startsAt) < slotEnd && new Date(new Date(a.startsAt).getTime() + durationFor(a) * 60000) > slot);
      const cls = booked ? 'booked' : (onCall ? 'free' : 'off');
      const label = booked ? 'Booked' : (onCall ? 'Free' : 'Off call');
      return `<button type="button" class="doctor-on-call-hour ${cls}" title="${hourLabel(slot)} · ${label}" ${onCall && !booked ? `data-doctor-slot="${slot.toISOString()}"` : ''}><strong>${hourLabel(slot).replace(':00', '')}</strong><span>${booked ? 'Booked' : (onCall ? 'Free' : '—')}</span></button>`;
    }).join('');
    return `<div class="doctor-on-call-row"><div class="doctor-on-call-name">${escapeHtml(docLabel(doctor))}</div><div class="doctor-on-call-hours">${cells}</div></div>`;
  }).join('');
  host.innerHTML = `<h3>Doctors on call in the next 24 hours</h3><p class="doctor-on-call-subtitle">${windowStart.toLocaleString([], { dateStyle: 'medium' })} · select a grey hour to use it for booking</p><div class="doctor-on-call-legend"><span><i class="doctor-on-call-swatch free"></i>Free / bookable</span><span><i class="doctor-on-call-swatch booked"></i>Booked</span><span><i class="doctor-on-call-swatch off"></i>Off call</span></div>${rows}`;
  host.querySelectorAll('[data-doctor-slot]').forEach((button) => button.addEventListener('click', () => {
    const date = new Date(button.dataset.doctorSlot);
    const local = new Date(date.getTime() - date.getTimezoneOffset() * 60000).toISOString().slice(0, 16);
    const startsAt = document.querySelector('#appointment-form [name="startsAt"]');
    if (startsAt) startsAt.value = local;
  }));
}

function updateAppointmentServiceSummary() {
  const select = document.querySelector('#appointment-service-select');
  const summary = document.querySelector('#appointment-selected-services');
  if (!select || !summary) return;
  const names = Array.from(select.selectedOptions).map((option) => option.textContent.trim()).filter(Boolean);
  summary.textContent = names.length ? `✓ Selected: ${names.join(' · ')}` : 'No services selected';
}

function patientLabel(patient) {
  return `${patient.firstName || ''} ${patient.lastName || ''}`.trim() || patient.patientCode || 'Patient';
}

function renderReferralTasks() {
  const host = document.querySelector('#referral-task-list');
  if (!host) return;
  const refs = (snapshot?.referrals || []).filter((r) => ['pending', 'accepted'].includes(r.status));
  if (!refs.length) { host.innerHTML = '<p class="hint">No referrals waiting to be scheduled.</p>'; return; }
  const patients = new Map((snapshot.patients || []).map((p) => [p.id, p]));
  host.innerHTML = refs.map((r) => {
    const p = patients.get(r.patientId);
    const pname = p ? `${p.firstName} ${p.lastName || ''}` : 'Patient record unavailable';
    const who = r.referralType === 'external_clinic' ? (r.externalClinicName || 'External clinic') : (r.toRole || 'Internal');
    return `<article class="card-rich"><h3>${escapeHtml(pname)}</h3><p class="card-meta">→ ${escapeHtml(who)} · <span class="badge badge-${r.status}">${r.status}</span></p><p>${escapeHtml(r.reason || '')}</p><div class="notif-actions"><button class="btn-outline btn-sm" data-reftask-appt="${r.id}">Book appointment</button><button class="btn-outline btn-sm" data-reftask-walkin="${r.id}">Add to walk-in</button></div></article>`;
  }).join('');
}

function renderWaitingQueue() {
  const host = document.querySelector('#waiting-queue-list');
  if (!host) return;
  const patients = new Map((snapshot?.patients || []).map((patient) => [patient.id, patient]));
  const members = new Map((snapshot?.members || []).map((member) => [member.id, member]));
  const canClaim = currentRoles.includes('doctor');
  if (!waitingQueue.length) {
    host.innerHTML = '<p class="hint">No patients are currently in this branch queue.</p>';
    renderDoctorQueuePreview();
    return;
  }
  host.innerHTML = waitingQueue.map((entry, index) => {
    const patient = patients.get(entry.patientId);
    const doctor = entry.assignedDoctorMemberId ? members.get(entry.assignedDoctorMemberId) : null;
    const patientName = patient ? patientLabel(patient) : 'Patient record unavailable';
    const serviceIds = entry.serviceIds?.length ? entry.serviceIds : (entry.serviceId ? [entry.serviceId] : []);
    const services = serviceIds.map((id) => (snapshot.services || []).find((item) => item.id === id)).filter(Boolean);
    const status = String(entry.status || 'waiting').replace('_', ' ');
    const recordButton = patient ? `<button type="button" class="secondary-action" data-queue-patient="${patient.id}">Open record</button>` : '';
    const actions = entry.status === 'waiting' && canClaim
      ? `<button type="button" data-queue-claim="${entry.id}">Claim patient</button>`
      : (entry.status === 'called' && entry.assignedDoctorMemberId === currentMemberId
        ? `<button type="button" data-queue-status="${entry.id}" data-queue-next-status="in_progress">Start consultation</button>`
        : (entry.status === 'in_progress' && entry.assignedDoctorMemberId === currentMemberId
          ? `<button type="button" data-queue-status="${entry.id}" data-queue-next-status="completed">Complete consultation</button>` : ''));
    const queueCrud = ['waiting', 'called'].includes(entry.status) ? `<button type="button" class="secondary-action" data-queue-edit="${entry.id}">Edit</button><button type="button" class="delete-btn" data-queue-cancel="${entry.id}">Delete</button>` : '';
    return `<article class="card-rich waiting-queue-card"><div class="queue-main"><strong>#${index + 1} · ${escapeHtml(patientName)}</strong><p>Arrived ${entry.createdAt ? new Date(entry.createdAt).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' }) : ''} · ${services.length ? `<strong>${escapeHtml(services.map((service) => service.name).join(' + '))}</strong> · ` : ''}<span class="queue-status">${escapeHtml(status)}</span>${entry.attendingRole ? ' · Role: ' + escapeHtml(entry.attendingRole) : ''}${doctor ? ` · ${escapeHtml(docLabel(doctor))}` : ' · Unassigned doctor'}</p></div><div class="card-actions">${recordButton}${actions}${queueCrud}</div></article>`;
  }).join('');
  host.querySelectorAll('[data-queue-patient]').forEach((button) => button.addEventListener('click', () => {
    document.querySelector('.sidebar-item[data-tab="patients"]')?.click();
    renderPatientDetail(button.dataset.queuePatient);
  }));
  host.querySelectorAll('[data-queue-edit]').forEach((button) => button.addEventListener('click', async () => {
    const entry = waitingQueue.find((item) => item.id === button.dataset.queueEdit);
    if (!entry) return;
    const value = prompt('Queue priority (0–100):', String(entry.priority ?? 0));
    if (value === null) return;
    const priority = Number(value);
    if (!Number.isInteger(priority) || priority < 0 || priority > 100) { showErrorToast('Priority must be a whole number from 0 to 100.'); return; }
    const response = await fetch(`/api/queue/${entry.id}`, { method: 'PATCH', headers: headers(), body: JSON.stringify({ priority }) });
    const body = await response.json().catch(() => ({}));
    if (!response.ok) { showErrorToast(body.error || 'Unable to update queue entry.'); return; }
    showSuccessToast('Queue entry updated.');
    await loadWaitingQueue();
  }));
  host.querySelectorAll('[data-queue-cancel]').forEach((button) => button.addEventListener('click', async () => {
    if (!confirm('Delete this queue entry? It will be marked cancelled and kept in history.')) return;
    const response = await fetch(`/api/queue/${button.dataset.queueCancel}/status`, { method: 'PATCH', headers: headers(), body: JSON.stringify({ status: 'cancelled' }) });
    const body = await response.json().catch(() => ({}));
    if (!response.ok) { showErrorToast(body.error || 'Unable to delete queue entry.'); return; }
    showSuccessToast('Queue entry cancelled.');
    await loadWaitingQueue();
  }));
  host.querySelectorAll('[data-queue-claim]').forEach((button) => button.addEventListener('click', async () => {
    const response = await fetch(`/api/queue/${button.dataset.queueClaim}/claim`, { method: 'POST', headers: headers(), body: '{}' });
    const body = await response.json().catch(() => ({}));
    if (!response.ok) { showSuccessToast(`Queue claim failed: ${body.error || 'Unknown error'}`); return; }
    await loadWaitingQueue();
  }));
  host.querySelectorAll('[data-queue-status]').forEach((button) => button.addEventListener('click', async () => {
    const response = await fetch(`/api/queue/${button.dataset.queueStatus}/status`, { method: 'PATCH', headers: headers(), body: JSON.stringify({ status: button.dataset.queueNextStatus }) });
    const body = await response.json().catch(() => ({}));
    if (!response.ok) { showErrorToast(`Queue update failed: ${body.error || 'Unknown error'}`); return; }
    await loadWaitingQueue();
    if (button.dataset.queueNextStatus === 'in_progress' && body.queueEntry) {
      activeQueueEntryId = body.queueEntry.id || button.dataset.queueStatus || '';
      activeQueueServiceId = body.queueEntry.serviceId || body.queueEntry.serviceIds?.[0] || '';
      const encounterBranch = document.querySelector('#encounter-form [name="branchId"]');
      if (encounterBranch && body.queueEntry.branchId) encounterBranch.value = body.queueEntry.branchId;
      document.querySelector('.sidebar-item[data-tab="encounters"]')?.click();
      if (body.queueEntry.patientId) {
        renderPatientAutocomplete('encounter-patient-ac', 'patientId', body.queueEntry.patientId);
        renderEncounterHistory(body.queueEntry.patientId);
        refreshEncounterContext();
      }
    }
  }));
}

function renderDoctorQueuePreview() {
  const guide = document.querySelector('#doctor-consulting-guide');
  const hosts = [...document.querySelectorAll('#doctor-queue-preview, #doctor-consultation-queue-preview')];
  if (!hosts.length) return;
  const canSeeQueue = currentRoles.some((role) => ['doctor', 'radiologist', 'therapist', 'lab_technician'].includes(role)) || can('write_encounter');
  if (guide) guide.hidden = !canSeeQueue;
  document.querySelector('#consultation-queue-panel')?.toggleAttribute('hidden', !canSeeQueue);
  if (!canSeeQueue) return;
  const patients = new Map((snapshot?.patients || []).map((patient) => [patient.id, patient]));
  const active = waitingQueue.filter((entry) => ['waiting', 'called', 'in_progress'].includes(entry.status));
  const canClaim = currentRoles.includes('doctor');
  const markup = !active.length ? '<p class="dash-empty">No patients are waiting right now.</p>' : active.slice(0, 8).map((entry, index) => {
    const patient = patients.get(entry.patientId);
    const name = patient ? patientLabel(patient) : 'Patient record unavailable';
    const claim = entry.status === 'waiting' && canClaim ? `<button type="button" class="secondary-action" data-doctor-queue-claim="${entry.id}">Claim & consult</button>` : `<span class="queue-status">${escapeHtml(entry.status === 'waiting' ? 'waiting for doctor' : String(entry.status).replace('_', ' '))}</span>`;
    return `<div class="doctor-queue-row"><strong>#${index + 1} · ${escapeHtml(name)}</strong><span>${claim}</span></div>`;
  }).join('');
  hosts.forEach((host) => { host.innerHTML = markup; });
}

async function loadWaitingQueue() {
  const branchId = document.querySelector('#encounter-form [name="branchId"]')?.value || document.querySelector('#queue-form [name="branchId"]')?.value || document.querySelector('#appointment-form [name="branchId"]')?.value || '';
  if (!token) return;
  const endpoint = branchId ? `/api/queue?branchId=${encodeURIComponent(branchId)}` : '/api/queue';
  const response = await fetch(endpoint, { headers: headers() });
  const body = await response.json().catch(() => ({}));
  if (!response.ok) { waitingQueue = []; const error = document.querySelector('#queue-error'); if (error) error.textContent = body.error || 'Unable to load waiting queue.'; renderWaitingQueue(); return; }
  const error = document.querySelector('#queue-error'); if (error) error.textContent = '';
  waitingQueue = body.queueEntries || body.queue || [];
  renderWaitingQueue();
}

function render() {
  if (!snapshot) return;
  document.querySelector('#app-loading')?.remove();
  dashboard.hidden = false;
  document.querySelector('.workspace-grid')?.classList.remove('auth-mode');
  document.querySelector('.sidebar')?.classList.remove('hidden');
  // Populate topbar clinic name from settings
  const s = snapshot.settings || {};
  const nameEl = document.querySelector('#topbar-clinic-name');
  if (nameEl) nameEl.textContent = (s.clinicName || 'Clinic') + ' Portal';
  const addrEl = document.querySelector('#topbar-clinic-addr');
  if (addrEl) addrEl.textContent = s.clinicAddress || '';
  const logoEl = document.querySelector('.topbar-logo');
  if (logoEl && s.clinicLogoUrl) logoEl.style.background = 'url(' + s.clinicLogoUrl + ') center/cover no-repeat';
  else if (logoEl) logoEl.style.background = 'linear-gradient(135deg,#7c5cfc,#5b3ae8)';
  document.querySelector('.topbar')?.classList.remove('hidden');
  if (logout) logout.hidden = false;
  try {
    renderDashboard();

  const canManageBranches = can('manage_branches');
  const canManageServices = can('manage_services');
  const canWriteEncounter = can('write_encounter');
  const canManagePrescriptions = can('manage_prescriptions');
  const canManageBilling = can('manage_billing');
  const canManageStaff = can('manage_staff');
  const canManageAppts = can('manage_appointments');
  const canCreateAppt = can('create_appointment');
  const queueForm = document.querySelector('#queue-form');
  if (queueForm) queueForm.hidden = !canCreateAppt;
  const canViewBilling = can('view_billing');
  const canViewPatients = can('view_patients');

  document.querySelector('#branch-list').innerHTML = snapshot.branches.map((branch) =>
    `<article class="card-rich card-clickable" data-branch-id="${branch.id}"><h3>${branch.name}</h3><p>${branch.address || 'No address yet'}</p><small>${branch.id}</small></article>`
  ).join('');

  /* Populate branch filter dropdown */
  const branchFilter = document.querySelector('#patient-branch-filter');
  if (branchFilter) {
    const currentVal = branchFilter.value;
    branchFilter.innerHTML = '<option value="">All branches</option>' + snapshot.branches.map((b) =>
      `<option value="${b.id}" ${b.id === currentVal ? 'selected' : ''}>${b.name}</option>`
    ).join('');
  }

  /* Populate import branch dropdown */
  const importBranch = document.querySelector('#patient-import-branch');
  if (importBranch) {
    const currentVal = importBranch.value;
    importBranch.innerHTML = '<option value="">No branch (unassigned)</option>' + snapshot.branches.map((b) =>
      `<option value="${b.id}" ${b.id === currentVal ? 'selected' : ''}>${b.name}</option>`
    ).join('');
  }

  /* Filter patients by branch + search */
  let displayPatients = snapshot.patients;
  const activeBranch = branchFilter?.value;
  if (activeBranch) {
    displayPatients = displayPatients.filter((p) => p.branchId === activeBranch);
  }
  const searchQ = (document.querySelector('#patient-search-input')?.value || '').trim().toLowerCase();
  if (searchQ) {
    displayPatients = displayPatients.filter((p) =>
      (p.firstName + ' ' + (p.lastName || '') + ' ' + (p.clinicPatientId || '') + ' ' + p.patientCode + ' ' + (p.phone || '')).toLowerCase().includes(searchQ)
    );
  }

  document.querySelector('#patient-list').innerHTML = displayPatients.map((patient) => {
    const branchName = snapshot.branches.find((b) => b.id === patient.branchId)?.name || '';
    const esc = (s) => { if (s == null) return ''; return String(s).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;'); };
    return `<article class="card-rich card-clickable" data-patient-id="${patient.id}"><h3>${esc(patient.firstName)} ${esc(patient.lastName)}</h3><p class="card-meta">${patient.clinicPatientId ? 'Clinic ID: ' + esc(patient.clinicPatientId) + ' &middot; ' : ''}${patient.patientCode} &middot; ${esc(patient.phone)}${branchName ? ' <span class="badge badge-active">' + esc(branchName) + '</span>' : ''}</p><div class="card-details">${patient.email ? '<span>&#9993; ' + esc(patient.email) + '</span>' : ''}${patient.dob ? '<span>&#128197; DOB: ' + new Date(patient.dob).toLocaleDateString() + '</span>' : ''}${patient.gender ? '<span>&#9906; ' + esc(patient.gender) + '</span>' : ''}${patient.bloodGroup ? '<span>&#129656; ' + esc(patient.bloodGroup) + '</span>' : ''}${patient.address ? '<span>&#128205; ' + esc(patient.address) + (patient.city ? ', ' + esc(patient.city) : '') + (patient.state ? ', ' + esc(patient.state) : '') + '</span>' : ''}${patient.medicalHistory ? '<small class="card-note">&#128203; ' + esc(patient.medicalHistory.substring(0,80)) + '</small>' : ''}</div></article>`;
  }).join('');

  document.querySelector('#appointment-list').innerHTML = snapshot.appointments.map((appt) => {
    const branch = snapshot.branches.find((item) => item.id === appt.branchId);
    const patient = snapshot.patients.find((item) => item.id === appt.patientId);
    return `<article class="card-rich appointment-card" data-appointment-id="${appt.id}"><h3>${escapeHtml(appt.serviceName)}</h3><p>${escapeHtml(patient?.firstName || 'Patient')} at ${escapeHtml(branch?.name || 'Branch')} · <span class="badge badge-${escapeHtml(appt.status)}">${escapeHtml(appt.status)}</span></p><small>${new Date(appt.startsAt).toLocaleString()}</small><div class="card-actions"><button type="button" class="secondary-action" data-edit-appointment="${appt.id}">Edit</button>${!['cancelled','completed','no_show'].includes(appt.status) ? `<button type="button" class="delete-btn" data-cancel-appointment="${appt.id}">Delete</button>` : ''}</div></article>`;
  }).join('');

  document.querySelector('#member-list').innerHTML = snapshot.members.map((member) => {
    // The owner seat is never deletable (server also enforces this), and a user
    // may not delete their own seat — so don't render those Delete buttons.
    const deletable = canManageStaff && member.role !== 'owner' && member.id !== currentMemberId;
    const actions = canManageStaff
      ? `<div class="card-actions"><button data-edit-member="${member.id}" style="font-size:.78rem;padding:4px 10px" onclick="editMember('${member.id}')">Edit</button>${deletable ? `<button data-delete-member="${member.id}" style="font-size:.78rem;padding:4px 10px;background:var(--danger)" onclick="deleteMember('${member.id}')">Delete</button>` : ''}</div>`
      : '';
    return `<article class="card-rich card-clickable" data-member-id="${member.id}"><h3>${member.displayName || member.email}</h3><p class="card-meta"><span class="badge badge-${member.status}">${member.status}</span> <span class="badge badge-${member.role}" title="${member.role}">${member.specialistTag || member.role}</span></p><div class="card-details">${member.email ? `<span>✉ ${member.email}</span>` : ''}${member.phone ? `<span>📞 ${member.phone}</span>` : ''}${member.specialization ? `<span>🔬 ${member.specialization}</span>` : ''}</div>${actions}</article>`;
  }).join('');

  document.querySelector('#service-list').innerHTML = snapshot.services.map((service) =>
    `<article><h3>${service.name}</h3><p>${service.durationMinutes} min · ₦${service.priceKobo.toLocaleString()}</p>${
      canManageServices
        ? `<div class="card-actions"><button data-edit-service="${service.id}" style="font-size:.78rem;padding:4px 10px">Edit</button><button data-delete-service="${service.id}" style="font-size:.78rem;padding:4px 10px;background:var(--danger)">Delete</button></div>`
        : ''
    }</article>`
  ).join('');

  const days = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
  const apptCard = (appt) => {
    const branch = snapshot.branches.find((item) => item.id === appt.branchId);
    const patient = snapshot.patients.find((item) => item.id === appt.patientId);
    return `<article class="card-rich appointment-card" data-appointment-id="${appt.id}"><h3>${escapeHtml(appt.serviceName)}</h3><p>${escapeHtml(patient?.firstName || 'Patient')} at ${escapeHtml(branch?.name || 'Branch')} · <span class="badge badge-${escapeHtml(appt.status)}">${escapeHtml(appt.status)}</span></p><small>${new Date(appt.startsAt).toLocaleString()}</small><div class="card-actions"><button type="button" class="secondary-action" data-edit-appointment="${appt.id}">Edit</button>${!['cancelled','completed','no_show'].includes(appt.status) ? `<button type="button" class="delete-btn" data-cancel-appointment="${appt.id}">Delete</button>` : ''}</div></article>`;
  };
  document.querySelector('#calendar-list').innerHTML = (snapshot.appointments || []).map(apptCard).join('');
  document.querySelector('#schedule-list').innerHTML = (snapshot.doctorSchedules || []).map((item) => {
    const doc = (snapshot.members || []).find(m => m.id === item.doctorMemberId);
    const branch = (snapshot.branches || []).find(b => b.id === item.branchId);
    const docName = doc ? (doc.displayName || doc.email || '') : '';
    const branchName = branch ? branch.name : '';
    return `<article class="card-rich card-clickable" data-schedule-id="${item.id}"><h3>${['Sun','Mon','Tue','Wed','Thu','Fri','Sat'][item.weekday] || item.weekday} ${item.startsAt}–${item.endsAt}</h3><p>${item.slotMinutes} min slots · ${docName}</p><small>${branchName}</small></article>`;
  }).join('');
  renderEncounterHistory(document.querySelector('#encounter-patient-ac .ac-hidden')?.value || '');
  document.querySelector('#prescription-list').innerHTML = (snapshot.prescriptions || []).map((item) => {
    const patient = snapshot.patients.find(p => p.id === item.patientId);
    const dateStr = item.issuedAt ? new Date(item.issuedAt).toLocaleDateString() : (item.createdAt ? new Date(item.createdAt).toLocaleDateString() : '');
    return `<article class="card-rich"><h3>${item.items?.[0]?.medication || 'Prescription'}</h3><p class="card-meta">${item.status === 'issued' ? 'issued' : item.status}${item.items?.[0]?.inventoryItemId ? ' · <span class="badge badge-active">inventory</span>' : ''}${item.items?.[0]?.dosage ? ' · ' + item.items[0].dosage : ''}${patient ? ' · ' + patient.firstName + (patient.lastName || '') : ''}${dateStr ? ' · ' + dateStr : ''}</p>${item.status === 'draft' && canManagePrescriptions ? '<button data-issue="' + item.id + '">Issue prescription</button>' : ''}</article>`;
  }).join('');
  document.querySelector('#invoice-list').innerHTML = (snapshot.invoices || []).map((item) => {
    const patient = (snapshot.patients || []).find(p => p.id === item.patientId);
    const patientName = patient ? `${patient.firstName || ''} ${patient.lastName || ''}`.trim() : 'Patient not linked';
    const balance = item.balanceKobo ?? Math.max((item.totalKobo || 0) - (item.amountPaidKobo || 0), 0);
    const canPay = item.status !== 'draft' && balance > 0;
    return `<article class="card-rich"><h3>${item.invoiceNumber}</h3><p class="card-meta"><strong>${escapeHtml(patientName)}</strong> · <span class="badge badge-${item.status}">${item.status}</span> · ₦${item.totalKobo.toLocaleString()}${item.hmoCoverageKobo ? ' · HMO covers ₦' + Math.round(item.hmoCoverageKobo).toLocaleString() : ''} · paid ₦${item.amountPaidKobo.toLocaleString()} · balance ₦${balance.toLocaleString()}</p><div class="card-actions">${item.status === 'draft' && canManageBilling ? '<button data-issue-invoice="' + item.id + '">Issue invoice</button>' : ''}${item.status !== 'draft' && canManageBilling ? '<button data-pay="' + item.id + '">Record payment</button>' : ''}${item.status !== 'void' && item.status !== 'paid' && canManageBilling ? '<button data-hmo-invoice="' + item.id + '">Apply HMO</button>' : ''}${canPay && canViewBilling ? '<button data-paystack="' + item.id + '" class="paystack-btn">Pay with Paystack</button>' : ''}${item.status !== 'draft' ? '<button data-print-invoice="' + item.id + '">🖨️ Print</button>' : ''}</div></article>`;
  }).join('');
  document.querySelector('#document-list').innerHTML = (snapshot.patientDocuments || []).map((item) =>
    `<article><h3>${item.title}</h3><p>${item.documentType}</p><small>${item.fileUrl || 'No file URL'}</small></article>`
  ).join('');

  const branchOptions = snapshot.branches.map((branch) => option(branch.id, branch.name)).join('');
    const doctorOptions = snapshot.members.filter((member) => isBookableDoc(member)).map((member) => option(member.id, docLabel(member))).join('');
    const apptOptions = `<option value="">None</option>` + snapshot.appointments.map((item) => option(item.id, item.serviceName)).join('');
    const encounterOptions = `<option value="">No consultation</option>` + snapshot.encounters.map((item) => option(item.id, item.reason || item.id)).join('');
    document.querySelector('#appointment-form [name=branchId]').innerHTML = branchOptions;
    document.querySelector('#queue-form [name=branchId]').innerHTML = branchOptions;
    renderPatientAutocomplete('queue-patient-ac', 'patientId', '');
    const appointmentBranchSelect = document.querySelector('#appointment-form [name=branchId]');
    if (appointmentBranchSelect) appointmentBranchSelect._onCallBound = appointmentBranchSelect._onCallBound || appointmentBranchSelect.addEventListener('change', renderDoctorOnCall);
    renderDoctorOnCall();
    renderWaitingQueue();
    document.querySelector('#appointment-form [name=doctorMemberId]').innerHTML = `<option value="">No doctor</option>${doctorOptions}`;
    const serviceOptions = snapshot.services.map((item) => option(item.id, `${item.name} (${item.durationMinutes}min · ₦${item.priceKobo.toLocaleString()})`)).join('');
    const appointmentServiceSelect = document.querySelector('#appointment-service-select');
    if (!document.querySelector('#appointment-service-ac')?._serviceBound) appointmentServiceSelect.innerHTML = serviceOptions;
    const queueServiceSelect = document.querySelector('#queue-service-select');
    if (!document.querySelector('#queue-service-ac')?._serviceBound) queueServiceSelect.innerHTML = serviceOptions;
    renderMultiServiceAutocomplete();
    renderMultiServiceAutocomplete('queue-service-ac', 'queue-service-select', 'queue-service-selected');
    document.querySelector('#availability-form [name=branchId]').innerHTML = branchOptions;
    document.querySelector('#availability-form [name=doctorMemberId]').innerHTML = doctorOptions;
    document.querySelector('#calendar-filter [name=branchId]').innerHTML = `<option value="">All branches</option>${branchOptions}`;
    document.querySelector('#calendar-filter [name=doctorMemberId]').innerHTML = `<option value="">All doctors</option>${doctorOptions}`;
    document.querySelector('#schedule-form [name=branchId]').innerHTML = branchOptions;
    document.querySelector('#schedule-form [name=doctorMemberId]').innerHTML = doctorOptions;
    document.querySelector('#encounter-form [name=branchId]').innerHTML = branchOptions;
    document.querySelector('#encounter-form [name=appointmentId]').innerHTML = apptOptions;
    document.querySelector('#encounter-form [name=doctorMemberId]').innerHTML = `<option value="">Unassigned</option>${doctorOptions}`;
    const isDoctorRole = ['doctor','radiologist','therapist','lab_technician'].some((r) => currentRoles.includes(r));
    const doctorSelect = document.querySelector('#encounter-form [name=doctorMemberId]');
    if (doctorSelect) {
      doctorSelect.closest('label').hidden = isDoctorRole;
      if (isDoctorRole) doctorSelect.value = '';
    }
    document.querySelector('#prescription-form [name=encounterId]').innerHTML = encounterOptions;
    document.querySelector('#invoice-form [name=branchId]').innerHTML = branchOptions;
    document.querySelector('#invoice-form [name=appointmentId]').innerHTML = apptOptions;
    document.querySelector('#invoice-form [name=encounterId]').innerHTML = `<option value="">No consultation</option>${encounterOptions}`;
    // Auto-fill invoice line items when appointment is selected
    const apptSelect = document.querySelector('#invoice-form [name=appointmentId]');
    apptSelect._invoiceBound = apptSelect._invoiceBound || (apptSelect.addEventListener('change', () => {
      const appt = snapshot.appointments.find(a => a.id === apptSelect.value);
      if (!appt) return;
      const serviceNames = (appt.serviceName || '').split(' + ').map(s => s.trim());
      const matched = snapshot.services.filter(s => serviceNames.includes(s.name));
      if (matched.length > 0) {
        const desc = matched.map(s => s.name).join(' + ');
        const totalPrice = matched.reduce((sum, s) => sum + s.priceKobo, 0);
        document.querySelector('#invoice-form [name="description"]').value = desc;
        document.querySelector('#invoice-form [name="unitPrice"]').value = totalPrice;
      } else if (serviceNames.length > 0) {
        document.querySelector('#invoice-form [name="description"]').value = serviceNames.join(' + ');
      }
    }), true);
    // Load HMO options when patient is selected
    const patientAc = document.querySelector('#invoice-patient-ac');
    patientAc._hmoBound = patientAc._hmoBound || (patientAc.addEventListener('patient-selected', async (e) => {
      const patientId = e.detail?.patientId;
      if (!patientId) return;
      try {
        const resp = await fetch(`/api/hmo?patientId=${patientId}`, { headers: headers() });
        const body = await resp.json();
        const sel = document.querySelector('#invoice-hmo-select');
        sel.innerHTML = '<option value="">No HMO</option>' + (body.insurances || []).filter(h => h.active).map(h =>
          `<option value="${h.id}" data-type="${h.coverageType}" data-value="${h.coverageValue}">${h.hmoName} (${h.coverageType === 'percentage' ? h.coverageValue + '%' : '₦' + Number(h.coverageValue).toLocaleString()})</option>`
        ).join('');
      } catch {}
      // Filter appointments and encounters for this patient
      const apptSel = document.querySelector('#invoice-form [name=appointmentId]');
      const patientAppts = (snapshot.appointments || []).filter(a => a.patientId === patientId && a.status !== 'cancelled');
      apptSel.innerHTML = '<option value="">None</option>' + patientAppts.map(a =>
        `<option value="${a.id}">${a.serviceName || 'Visit'} · ${new Date(a.startsAt).toLocaleDateString()}</option>`
      ).join('');
      const encSel = document.querySelector('#invoice-form [name=encounterId]');
      const patientEncs = (snapshot.encounters || []).filter(e => e.patientId === patientId);
      encSel.innerHTML = '<option value="">No consultation</option>' + patientEncs.map(e =>
        `<option value="${e.id}">${e.reason || 'Consultation'} · ${new Date(e.createdAt).toLocaleDateString()}</option>`
      ).join('');
    }), true);
    // Calculate HMO coverage when HMO is selected
    document.querySelector('#invoice-hmo-select').addEventListener('change', () => {
      const sel = document.querySelector('#invoice-hmo-select');
      const opt = sel.options[sel.selectedIndex];
      const price = Number(document.querySelector('#invoice-form [name="unitPrice"]').value);
      const qty = Number(document.querySelector('#invoice-form [name="quantity"]').value);
      const total = price * qty;
      if (opt && opt.value) {
        const type = opt.dataset.type;
        const val = Number(opt.dataset.value);
        // val is in Naira for fixed, percentage number for percentage
        const displayAmount = type === 'percentage' ? Math.round(total * val / 100) : val;
        document.querySelector('#hmo-coverage-display').textContent = '₦' + (displayAmount).toLocaleString();
      } else {
        document.querySelector('#hmo-coverage-display').textContent = '₦0';
      }
    });
    // Recalculate on price/quantity change
    document.querySelector('#invoice-form [name="unitPrice"]').addEventListener('input', () => {
      document.querySelector('#invoice-hmo-select').dispatchEvent(new Event('change'));
    });
    document.querySelector('#invoice-form [name="quantity"]').addEventListener('input', () => {
      document.querySelector('#invoice-hmo-select').dispatchEvent(new Event('change'));
    });

    /* Live invoice totals (discount + HMO preview) */
    function updateInvoiceTotals() {
      const price = Number(document.querySelector('#invoice-form [name="unitPrice"]')?.value || 0);
      const qty = Number(document.querySelector('#invoice-form [name="quantity"]')?.value || 1);
      const subtotal = price * qty;
      const discType = document.querySelector('#discount-type')?.value || 'fixed';
      const discVal = Number(document.querySelector('#discount-value')?.value || 0);
      let discountKobo = discType === 'percentage' ? Math.round(subtotal * discVal / 100) : discVal;
      if (discountKobo > subtotal) discountKobo = subtotal;
      const hmoSel = document.querySelector('#invoice-hmo-select');
      const hmoOpt = hmoSel?.options[hmoSel.selectedIndex];
      let hmoCover = 0;
      if (hmoOpt && hmoOpt.value) {
        hmoCover = hmoOpt.dataset.type === 'percentage'
          ? Math.round(subtotal * Number(hmoOpt.dataset.value) / 100)
          : Number(hmoOpt.dataset.value);
      }
      const afterDiscount = subtotal - discountKobo;
      const finalTotal = Math.max(afterDiscount - hmoCover, 0);
      document.querySelector('#inv-subtotal').textContent = '\u20A6' + subtotal.toLocaleString();
      document.querySelector('#inv-discount-display').textContent = '-\u20A6' + discountKobo.toLocaleString();
      document.querySelector('#inv-hmo-total').textContent = '\u20A6' + hmoCover.toLocaleString();
      document.querySelector('#inv-total').textContent = '\u20A6' + finalTotal.toLocaleString();
    }
    document.querySelector('#discount-type')?.addEventListener('change', updateInvoiceTotals);
    document.querySelector('#discount-value')?.addEventListener('input', updateInvoiceTotals);
    document.querySelector('#invoice-form [name="unitPrice"]').addEventListener('input', updateInvoiceTotals);
    document.querySelector('#invoice-form [name="quantity"]').addEventListener('input', updateInvoiceTotals);
    document.querySelector('#invoice-hmo-select')?.addEventListener('change', updateInvoiceTotals);
    updateInvoiceTotals();
    document.querySelector('#document-form [name=encounterId]').innerHTML = `<option value="">No consultation</option>${encounterOptions}`;
    renderPatientAutocomplete('appointment-patient-ac', 'patientId', '');
    renderPatientAutocomplete('invoice-patient-ac', 'patientId', '');
    renderPatientAutocomplete('appointment-patient-ac', 'patientId', '');
    setupInventoryAutocomplete(); // moved below refresh
    renderPatientAutocomplete('encounter-patient-ac', 'patientId', '');
    // ── Consultation context panel: patient medical history + current service + prior
    //    consultations & prescriptions. Refreshes when the doctor picks a patient or
    //    an appointment for this consultation.
    const encAc = document.querySelector('#encounter-patient-ac');
    encAc._ctxBound = encAc._ctxBound || (encAc.addEventListener('patient-selected', (event) => {
      const selectedPatientId = event.detail?.patientId || '';
      const appointmentSelect = document.querySelector('#encounter-appointment-select');
      const matchingAppointments = (snapshot.appointments || []).filter((appointment) => appointment.patientId === selectedPatientId && ['requested', 'confirmed', 'checked_in'].includes(appointment.status)).sort((a, b) => new Date(a.startsAt) - new Date(b.startsAt));
      if (appointmentSelect) appointmentSelect.value = matchingAppointments[0]?.id || '';
      refreshEncounterContext();
      renderEncounterHistory(selectedPatientId);
    }, { once: false }));
    const encApptSel = document.querySelector('#encounter-appointment-select');
    encApptSel._ctxBound = encApptSel._ctxBound || (encApptSel.addEventListener('change', () => refreshEncounterContext(), { once: false }));
    refreshEncounterContext();
    bindConsultDraftPersistence();
    restoreConsultDraft();
    renderPatientAutocomplete('prescription-patient-ac', 'patientId', '');
    renderPatientAutocomplete('invoice-patient-ac', 'patientId', '');
    renderPatientAutocomplete('document-patient-ac', 'patientId', '');
    renderPatientAutocomplete('patient-invite-ac', 'patientId', '');
    // ── Pharmacy queue ──
    const pharmBranch = document.querySelector('#pharmacy-branch-select');
    if (pharmBranch) pharmBranch.innerHTML = '<option value="">All branches</option>' + (snapshot.branches || []).map((b) => `<option value="${b.id}">${escapeHtml(b.name)}</option>`).join('');
    renderPatientAutocomplete('pharmacy-patient-ac', 'pharmacyPatientId', '');
    const pharmAc = document.querySelector('#pharmacy-patient-ac');
    pharmAc._rxBound = pharmAc._rxBound || pharmAc.addEventListener('patient-selected', () => renderPharmacyQueue(), false);
    if (pharmBranch) pharmBranch._rxBound = pharmBranch._rxBound || pharmBranch.addEventListener('change', renderPharmacyQueue, false);
    renderPharmacyQueue();
  document.querySelector('#patient-account-list').innerHTML = (patientAccounts.length ? patientAccounts : snapshot.patientAccounts || []).map((item) =>
    `<article><h3>${item.email}</h3><p>${item.status}</p><p>Expires ${item.activationTokenExpiresAt || 'n/a'} · used ${item.activationTokenUsedAt || 'never'}</p>${canManageStaff ? '<button data-resend="' + item.id + '">Resend invite</button><button data-disable-account="' + item.id + '">Disable</button>' : ''}</article>`
  ).join('') || '<p>No patient accounts yet.</p>';
  document.querySelector('#notification-list').innerHTML = (notifications.length ? notifications : snapshot.notificationJobs || []).map((item) => {
      let actions = '<div class="notif-actions">';
      if (item.status === 'queued') { actions += `<button class="btn-outline btn-sm" data-dry-run="${item.id}"><span class="btn-icon">>></span> Send</button>`; }
      if (canManageAppts) {
        actions += `<button class="btn-outline-success btn-sm" data-notif-sent="${item.id}"><span class="btn-icon">✓</span> Sent</button>`;
        actions += `<button class="btn-outline-warning btn-sm" data-notif-failed="${item.id}"><span class="btn-icon">✕</span> Failed</button>`;
        actions += `<button class="btn-outline-danger btn-sm" data-notif-cancel="${item.id}"><span class="btn-icon">⊘</span> Cancel</button>`;
      }
      actions += '</div>';
      return `<article class="card-rich"><h3>${item.type}</h3><p class="card-meta">${item.status} · ${item.channel} · ${item.recipient}</p><p class="card-body-text">${escapeHtml(item.body)}</p>${actions}</article>`;
    }).join('') || '<p>No notification jobs yet.</p>';
  // Referrals rendering
  document.querySelector('#referral-list').innerHTML = (snapshot.referrals || []).map((item) => {
    const patient = snapshot.patients.find(p => p.id === item.patientId);
    const fromDoc = snapshot.members.find(m => m.id === item.fromDoctorMemberId);
    const toDoc = snapshot.members.find(m => m.id === item.toDoctorMemberId);
    const pname = patient ? `${patient.firstName} ${patient.lastName || ''}` : '';
    const title = item.referralType === 'external_clinic' ? 'External clinic referral' : (item.toRole ? `Internal referral → ${item.toRole}` : 'Internal referral');
    const completionLine = item.status === 'completed' ? `<p style="font-size:.78rem;color:var(--text-secondary)">✅ Completed${item.completionNote ? ': ' + escapeHtml(item.completionNote) : ''}${toDoc ? ' · by ' + (toDoc.displayName || toDoc.email) : ''}</p>` : '';
    let actions = '';
    if (can('manage_referrals')) {
      if (item.status === 'pending') actions = `<button class="btn-outline-success btn-sm" data-ref-accept="${item.id}">Accept</button><button class="btn-outline-danger btn-sm" data-ref-cancel="${item.id}">Cancel</button>`;
      else if (item.status === 'accepted') actions = `<button class="btn-outline btn-sm" data-ref-complete="${item.id}">Complete</button>`;
    }
    return `<article class="card-rich${item.status === 'pending' ? ' msg-unread' : ''}"><h3>${title}</h3><p class="card-meta"><span class="badge badge-${item.status}">${item.status}</span> · ${item.reason || ''}${pname ? ' · ' + pname : ''}</p><small style="color:var(--text-quaternary)">${fromDoc ? 'From: ' + (fromDoc.displayName || fromDoc.email) : ''} ${toDoc ? '→ To: ' + (toDoc.displayName || toDoc.email) : ''}${item.externalClinicName ? '→ ' + item.externalClinicName : ''}</small><p style="font-size:.78rem;color:var(--text-secondary)">${safeText(item.notes)}</p>${completionLine}${actions ? `<div class="notif-actions">${actions}</div>` : ''}</article>`;
  }).join('') || '';
  // Staff messaging
  document.querySelector('#staff-message-list').innerHTML = (staffMessages || []).map((item) => {
    const other = (snapshot.members || []).find(m => m.id === (item.senderMemberId === currentMemberId ? item.recipientMemberId : item.senderMemberId));
    const isSent = item.senderMemberId === currentMemberId;
    const otherName = other ? (other.displayName || other.email) : '';
    const mPatient = item.patientId ? (snapshot.patients || []).find(p => p.id === item.patientId) : null;
    const mPatientName = mPatient ? `${mPatient.firstName} ${mPatient.lastName || ''}`.trim() : '';
    const patientLink = item.patientId
      ? `<button class="btn-outline btn-sm" data-msg-patient="${item.id}" data-patient-id="${item.patientId}">👁 View patient record</button>`
      : '';
    // Reply/feedback is only for received private notes (the other doctor can reply).
    const replyBtn = (!isSent && item.patientId)
      ? `<button class="btn-outline-success btn-sm" data-msg-reply="${item.id}">↩ Reply / feedback</button>`
      : '';
    return `<div class="message-thread${!item.readAt && !isSent ? ' msg-unread' : ''}"><div class="${isSent ? 'msg-sent' : 'msg-received'}"><strong>${isSent ? 'You' : otherName}</strong>${mPatientName ? ' · <span class="badge badge-active">' + escapeHtml(mPatientName) + '</span>' : ''}<p>${escapeHtml(item.body)}</p><p class="msg-meta">${item.subject ? safeText(item.subject) : ''} · ${new Date(item.createdAt).toLocaleString()}${item.readAt ? ' · Read' : ''}</p>${patientLink} ${replyBtn}</div></div>`;
  }).join('') || '<p class="detail-empty">No messages yet.</p>';
  // Unread-incoming notification badge on the Messaging tab (clears on open).
  updateMsgUnreadBadge((staffMessages || []).filter(m => m.recipientMemberId === currentMemberId && !m.readAt).length);
  // Inventory MVP dashboard/products/batches/reports
  const invItems = snapshot.inventoryItems || [];
  const invBatches = snapshot.inventoryBatches || [];
  const invMovements = snapshot.inventoryMovements || [];
  const invSuppliers = snapshot.suppliers || [];
  const lowItems = invItems.filter((item) => item.currentStock > 0 && item.reorderLevel > 0 && item.currentStock <= item.reorderLevel);
  const outItems = invItems.filter((item) => item.currentStock <= 0);
  const expiringBatches = invBatches.filter((batch) => {
    if (!batch.expiryDate || batch.quantityRemaining <= 0) return false;
    const days = Math.ceil((new Date(batch.expiryDate).getTime() - Date.now()) / 86400000);
    return days >= 0 && days <= 30;
  });
  const inventoryValue = invItems.reduce((sum, item) => sum + ((item.currentStock || 0) * (item.unitCostKobo || 0)), 0);
  const statusLabel = (item) => item.currentStock <= 0 ? 'Out of Stock' : (item.reorderLevel > 0 && item.currentStock <= item.reorderLevel ? 'Low Stock' : 'In Stock');
  const itemOptions = '<option value="">Select item</option>' + invItems.filter((item) => item.status === 'active').map((item) => `<option value="${item.id}">${escapeHtml(item.name)} (${item.currentStock} ${item.unit || ''})</option>`).join('');
  ['#stock-in-item', '#stock-out-item', '#adjust-item'].forEach((selector) => { const el = document.querySelector(selector); if (el) el.innerHTML = itemOptions; });
  const supplierOptions = '<option value="">Supplier</option>' + invSuppliers.filter((supplier) => supplier.status === 'active').map((supplier) => `<option value="${supplier.id}">${escapeHtml(supplier.name)}</option>`).join('');
  const supplierSelect = document.querySelector('#stock-in-supplier');
  if (supplierSelect) supplierSelect.innerHTML = supplierOptions;
  const invMetrics = document.querySelector('#inventory-metrics');
  if (invMetrics) invMetrics.innerHTML = [
    card('Total Items', invItems.length),
    card('Inventory Value', `₦${inventoryValue.toLocaleString()}`),
    card('Low Stock', lowItems.length),
    card('Out of Stock', outItems.length),
    card('Expiring Soon', expiringBatches.length),
  ].join('');
  const lowList = document.querySelector('#inventory-low-stock');
  if (lowList) lowList.innerHTML = (lowItems.length ? lowItems : outItems).map((item) => `<article class="card-rich"><h3>${escapeHtml(item.name)}</h3><p class="stock-low">${item.currentStock} ${item.unit || ''}</p><small>Minimum Level: ${item.reorderLevel}</small></article>`).join('') || '<p class="detail-empty">No low-stock items.</p>';
  const expiringList = document.querySelector('#inventory-expiring');
  if (expiringList) expiringList.innerHTML = expiringBatches.map((batch) => {
    const item = invItems.find((entry) => entry.id === batch.itemId);
    return `<article class="card-rich"><h3>${escapeHtml(item?.name || 'Inventory item')}</h3><p>Batch: ${escapeHtml(batch.batchNumber || '-')}</p><p>Qty: ${batch.quantityRemaining}</p><p>Expires: ${batch.expiryDate || '-'}</p></article>`;
  }).join('') || '<p class="detail-empty">No batches expiring within 30 days.</p>';
  const inventoryList = document.querySelector('#inventory-list');
  if (inventoryList) inventoryList.innerHTML = invItems.map((item) => {
    const low = item.reorderLevel > 0 && item.currentStock <= item.reorderLevel;
    const batches = invBatches.filter((batch) => batch.itemId === item.id && batch.quantityRemaining > 0);
    const batchHtml = batches.map((batch) => `<div class="batch-row"><strong>Batch ${escapeHtml(batch.batchNumber || '-')}</strong><span>Qty: ${batch.quantityRemaining}</span><span>Expiry: ${batch.expiryDate || '-'}</span></div>`).join('') || '<small>No batch records yet.</small>';
    return `<article class="card-rich"><h3>${escapeHtml(item.name)}</h3><p class="card-meta">${escapeHtml(item.sku || '')}${item.category ? ' · ' + escapeHtml(item.category) : ''}${item.unit ? ' · ' + escapeHtml(item.unit) : ''} · ${item.status}</p><p class="${low ? 'stock-low' : 'stock-ok'}" style="font-weight:700;font-size:1.1rem">Stock: ${item.currentStock}${item.unit ? ' ' + escapeHtml(item.unit) : ''}</p><p>Minimum Level: ${item.reorderLevel} · Status: ${statusLabel(item)}</p><p style="font-size:.75rem">Cost: ₦${((item.unitCostKobo || 0)).toFixed(2)} · Selling: ₦${((item.sellingPriceKobo || 0)).toFixed(2)}</p><div class="batch-list">${batchHtml}</div>${item.status === 'active' && can('manage_inventory') ? '<div class="notif-actions"><button class="btn-outline btn-sm" data-inv-receive="' + item.id + '">Receive</button><button class="btn-outline-warning btn-sm" data-inv-dispense="' + item.id + '">Dispense</button><button class="btn-outline-danger btn-sm" data-inv-adjust="' + item.id + '">Adjust</button></div>' : ''}</article>`;
  }).join('') || '<p class="detail-empty">No inventory items yet.</p>';
  const supplierList = document.querySelector('#supplier-list');
  if (supplierList) supplierList.innerHTML = invSuppliers.map((supplier) => `<article class="card-rich"><h3>${escapeHtml(supplier.name)}</h3><p>${escapeHtml(supplier.phone || '')}${supplier.email ? ' · ' + escapeHtml(supplier.email) : ''}</p><small>${supplier.status}</small></article>`).join('') || '<p class="detail-empty">No suppliers yet.</p>';
  const reportList = document.querySelector('#inventory-report-list');
  if (reportList) reportList.innerHTML = [
    ['Current Stock Report', `${invItems.length} products tracked`],
    ['Low Stock Report', `${lowItems.length} below minimum level`],
    ['Expiring Stock Report', `${expiringBatches.length} batches expire within 30 days`],
    ['Stock Movement Report', `${invMovements.length} movements recorded`],
    ['Stock Value Report', `₦${inventoryValue.toLocaleString()} current cost value`],
  ].map(([title, detail]) => `<article class="card-rich"><h3>${title}</h3><p>${detail}</p></article>`).join('');
  renderClinicalRequests();
  document.querySelector('#referral-list').innerHTML = (snapshot.referrals || []).map((item) => {
    const patient = snapshot.patients.find(p => p.id === item.patientId);
    const fromDoc = snapshot.members.find(m => m.id === item.fromDoctorMemberId);
    const toDoc = snapshot.members.find(m => m.id === item.toDoctorMemberId);
    const pname = patient ? `${patient.firstName} ${patient.lastName || ''}` : '';
    const title = item.referralType === 'external_clinic' ? 'External clinic referral' : (item.toRole ? `Internal referral → ${item.toRole}` : 'Internal referral');
    const completionLine = item.status === 'completed' ? `<p style="font-size:.78rem;color:var(--text-secondary)">✅ Completed${item.completionNote ? ': ' + escapeHtml(item.completionNote) : ''}${toDoc ? ' · by ' + (toDoc.displayName || toDoc.email) : ''}</p>` : '';
    let actions = '';
    if (can('manage_referrals')) {
      if (item.status === 'pending') actions = `<button class="btn-outline-success btn-sm" data-ref-accept="${item.id}">Accept</button><button class="btn-outline-danger btn-sm" data-ref-cancel="${item.id}">Cancel</button>`;
      else if (item.status === 'accepted') actions = `<button class="btn-outline btn-sm" data-ref-complete="${item.id}">Complete</button>`;
    }
    return `<article class="card-rich${item.status === 'pending' ? ' msg-unread' : ''}"><h3>${title}</h3><p class="card-meta"><span class="badge badge-${item.status}">${item.status}</span> · ${item.reason || ''}${pname ? ' · ' + pname : ''}</p><small style="color:var(--text-quaternary)">${fromDoc ? 'From: ' + (fromDoc.displayName || fromDoc.email) : ''} ${toDoc ? '→ To: ' + (toDoc.displayName || toDoc.email) : ''}${item.externalClinicName ? '→ ' + item.externalClinicName : ''}</small><p style="font-size:.78rem;color:var(--text-secondary)">${safeText(item.notes)}</p>${completionLine}${actions ? `<div class="notif-actions">${actions}</div>` : ''}</article>`;
  }).join('') || '';
  renderReferralTasks();
  document.querySelector('#audit-list').innerHTML = (auditLogs.length ? auditLogs : snapshot.auditLogs || []).map((item) =>
    `<article><h3>${item.action}</h3><p>${item.actorType || 'unknown'} · member ${item.actorMemberId || '-'} · patient ${item.actorPatientAccountId || '-'}</p><p>${item.objectType || ''} ${item.objectId || ''}</p><small>${item.createdAt}</small></article>`
  ).join('') || '<p>No audit logs yet.</p>';
  const status = systemStatus;
  document.querySelector('#system-status-view').innerHTML = status
    ? `<article><h3>${status.service} ${status.version}</h3><p>DB ${status.databaseMode} · notifications ${status.notificationProvider}</p><p>${status.time}</p><pre>${JSON.stringify(status.features, null, 2)}</pre></article>`
    : '<p>Status unavailable.</p>';
  renderOfflinePanel({ headers, onRefreshed: refresh });
    populateStaffSelects();
  applyRBAC();
  } catch (e) {
    console.error('render() error:', e);
    const errDiv = document.querySelector('#dash-metrics');
    if (errDiv) errDiv.innerHTML = `<article class="dash-metric" style="grid-column:1/-1;background:#fef2f2;color:#dc2626;padding:16px;border-radius:12px"><strong>⚠️ Render error</strong><span style="font-size:0.85rem">${e.message}</span></article>`;
  }
}

/* ── Clinical Requests (procedure consumables) ── */
let crItemRowCount = 0;
function crItemRowHtml() {
  crItemRowCount += 1;
  const invItems = snapshot.inventoryItems || [];
  const opts = invItems.filter((item) => item.status === 'active').map((item) => `<option value="${item.id}">${escapeHtml(item.name)} (${item.currentStock} ${item.unit || ''})</option>`).join('');
  return `<div class="cr-item-row" data-row="${crItemRowCount}">
    <select class="cr-item-sel" required><option value="">Select consumable...</option>${opts}</select>
    <input type="number" class="cr-item-qty" min="1" value="1" required title="Qty requested" />
    <button type="button" class="btn-outline-danger btn-sm cr-item-remove" title="Remove">&times;</button>
  </div>`;
}
function renderClinicalRequests() {
  const list = document.querySelector('#clinical-request-list');
  const crForm = document.querySelector('#clinical-request-form');
  if (crForm) {
    // Branch select
    const branchSel = document.querySelector('#cr-branch');
    if (branchSel && branchSel.options.length <= 1) {
      branchSel.innerHTML = '<option value="">Select branch</option>' + (snapshot.branches || []).map((b) => `<option value="${b.id}">${escapeHtml(b.name)}</option>`).join('');
    }
    const encSel = document.querySelector('#cr-encounter');
    if (encSel && encSel.options.length <= 1) {
      encSel.innerHTML = '<option value="">No encounter</option>' + (snapshot.encounters || []).sort((a, b) => b.createdAt.localeCompare(a.createdAt)).slice(0, 50).map((e) => {
        const p = snapshot.patients.find((x) => x.id === e.patientId);
        return `<option value="${e.id}">${escapeHtml(e.reason || 'Consultation')} · ${escapeHtml(p ? p.firstName + (p.lastName ? ' ' + p.lastName : '') : 'patient')}</option>`;
      }).join('');
    }
    if (!document.querySelector('#cr-patient-ac .ac-input')) {
      renderPatientAutocomplete('cr-patient-ac', 'patientId', '');
    }
    const itemsBox = document.querySelector('#cr-items');
    if (itemsBox && !itemsBox.children.length && crItemRowCount === 0) {
      itemsBox.innerHTML = crItemRowHtml();
    }
  }
  if (!list) return;
  const requests = snapshot.clinicalRequests || [];
  if (!requests.length) {
    list.innerHTML = '<p class="detail-empty">No clinical requests yet. Create one above.</p>';
    return;
  }
  const staff = (id) => {
    const m = (snapshot.members || []).find((x) => x.id === id);
    return m ? m.displayName || m.email : '—';
  };
  const patientOf = (id) => {
    const p = (snapshot.patients || []).find((x) => x.id === id);
    return p ? `${p.firstName}${p.lastName ? ' ' + p.lastName : ''}` : '—';
  };
  const statusBadge = (s) => `<span class="badge badge-${s}">${s.replace('_', ' ')}</span>`;
  list.innerHTML = requests.map((cr) => {
    const isRequester = currentMemberId === cr.requesterMemberId;
    const canManage = can('manage_inventory') || ['owner', 'admin'].includes(currentRole);
    const canRelease = can('manage_inventory') && (cr.status === 'approved' || cr.status === 'partially_released');
    const canClose = (isRequester || ['owner', 'admin'].includes(currentRole)) && (cr.status === 'released' || cr.status === 'partially_released');
    const canCancel = (isRequester || ['owner', 'admin'].includes(currentRole)) && (cr.status === 'approved' || cr.status === 'partially_released');
    const itemRows = (cr.items || []).map((it) => {
      const releaseInput = canRelease && it.qtyReleased < it.qtyApproved
        ? `<input type="number" class="cr-rel-qty" data-item="${it.inventoryItemId}" min="1" max="${it.qtyApproved - it.qtyReleased}" value="${it.qtyApproved - it.qtyReleased}" />`
        : '';
      const closeInputs = canClose
        ? `<div class="cr-close-grid"><input type="number" class="cr-use-qty" data-item="${it.inventoryItemId}" min="0" max="${it.qtyReleased}" value="${it.qtyReleased}" title="Used (billed)" /><input type="number" class="cr-ret-qty" data-item="${it.inventoryItemId}" min="0" max="${it.qtyReleased}" value="0" title="Returned to stock" /><input type="number" class="cr-waste-qty" data-item="${it.inventoryItemId}" min="0" max="${it.qtyReleased}" value="0" title="Wasted / damaged" /></div>`
        : '';
      return `<div class="batch-row">
        <strong>${escapeHtml(it.itemName)}</strong>
        <span>Req ${it.qtyRequested}</span>
        <span>Approved ${it.qtyApproved}</span>
        <span>Released ${it.qtyReleased}</span>
        <span>Used ${it.qtyUsed} / Ret ${it.qtyReturned} / Waste ${it.qtyWasted}</span>
        ${releaseInput ? '<span>Release: ' + releaseInput + '</span>' : ''}
        ${closeInputs ? '<span class="cr-close-block">Used|Ret|Waste: ' + closeInputs + '</span>' : ''}
      </div>`;
    }).join('');
    const actions = [];
    if (canRelease) actions.push(`<button class="btn-outline-success btn-sm" data-cr-release="${cr.id}">Release items</button>`);
    if (canClose) actions.push(`<button class="btn-outline btn-sm" data-cr-close="${cr.id}">Record usage & close</button>`);
    if (canCancel) actions.push(`<button class="btn-outline-danger btn-sm" data-cr-cancel="${cr.id}">Cancel</button>`);
    return `<article class="card-rich">
      <h3>${statusBadge(cr.status)} · ${escapeHtml(patientOf(cr.patientId))}</h3>
      <p class="card-meta">Requested by ${escapeHtml(staff(cr.requesterMemberId))}${cr.approvedAt ? ' · auto-approved ' + new Date(cr.approvedAt).toLocaleDateString() : ''} · ${cr.branchId ? escapeHtml((snapshot.branches || []).find((b) => b.id === cr.branchId)?.name || '') : ''}</p>
      ${cr.procedureNotes ? '<p>' + escapeHtml(cr.procedureNotes) + '</p>' : ''}
      ${cr.invoiceId ? '<p class="card-meta">Invoice: <a href="#" data-nav-invoice="' + cr.invoiceId + '">' + escapeHtml(cr.invoiceId) + '</a></p>' : ''}
      <div class="batch-list">${itemRows || '<small>No items</small>'}</div>
      ${actions.length ? '<div class="notif-actions">' + actions.join('') + '</div>' : ''}
    </article>`;
  }).join('') || '<p class="detail-empty">No clinical requests yet.</p>';
}
document.querySelector('#cr-add-item')?.addEventListener('click', () => {
  const box = document.querySelector('#cr-items');
  if (box) box.insertAdjacentHTML('beforeend', crItemRowHtml());
});
document.querySelector('#cr-items')?.addEventListener('click', (e) => {
  const btn = e.target.closest('.cr-item-remove');
  if (!btn) return;
  const row = btn.closest('.cr-item-row');
  if (row && document.querySelectorAll('.cr-item-row').length > 1) row.remove();
});
document.querySelector('#clinical-request-form')?.addEventListener('submit', async (e) => {
  e.preventDefault();
  const fd = new FormData(e.target);
  const patientId = fd.get('patientId');
  if (!patientId) { showError('Select a patient for this clinical request.'); return; }
  const items = [];
  document.querySelectorAll('.cr-item-row').forEach((row) => {
    const itemId = row.querySelector('.cr-item-sel').value;
    const qty = parseInt(row.querySelector('.cr-item-qty').value, 10);
    if (itemId && qty > 0) items.push({ inventoryItemId: itemId, qtyRequested: qty });
  });
  if (!items.length) { showError('Add at least one requested item.'); return; }
  const body = {
    tenantId,
    branchId: fd.get('branchId'),
    patientId,
    encounterId: fd.get('encounterId') || undefined,
    procedureNotes: fd.get('procedureNotes') || undefined,
    requesterMemberId: currentMemberId,
    items,
  };
  const response = await fetch('/api/clinical-requests', { method: 'POST', headers: headers(), body: JSON.stringify(body) });
  const result = await response.json().catch(() => ({}));
  if (!response.ok || !result.ok) { showError(result.error || 'Could not create clinical request.'); return; }
  e.target.reset();
  document.querySelector('#cr-items').innerHTML = crItemRowHtml();
  crItemRowCount = 1;
  renderPatientAutocomplete('cr-patient-ac', 'patientId', '');
  showSuccessToast('Clinical request submitted and auto-approved. Store can now release the items.');
  await refresh();
});

function renderPatientPortal() {
  if (!patientSummary) return;
  patientDashboard.hidden = false;
  dashboard.hidden = true;
  if (logout) logout.hidden = false;
  const portalClinicName = document.querySelector('#patient-portal-clinic-name');
  if (portalClinicName) portalClinicName.textContent = patientSummary.tenant?.name || patientSummary.settings?.clinicName || 'Patient Portal';
  const counts = patientSummary.counts || {};
  document.querySelector('#patient-stats').innerHTML = [
    card('Patient', `${patientSummary.patient?.firstName || ''} ${patientSummary.patient?.lastName || ''}`),
    card('Appointments', counts.appointments || 0),
    card('Prescriptions', counts.prescriptions || 0),
    card('Invoices', counts.invoices || 0),
    card('Documents', counts.documents || 0),
  ].join('');
  document.querySelector('#patient-appointments').innerHTML = (patientSummary.upcomingAppointments || []).map((item) =>
    `<article><h3>${item.serviceName}</h3><p>${item.status}</p><small>${new Date(item.startsAt).toLocaleString()}</small></article>`
  ).join('') || '<p>No appointments.</p>';
  document.querySelector('#patient-prescriptions').innerHTML = (patientSummary.recentPrescriptions || []).map((item) =>
    `<article><h3>${item.items?.[0]?.medication || 'Prescription'}</h3><p>${item.status}</p></article>`
  ).join('') || '<p>No prescriptions.</p>';
  document.querySelector('#patient-invoices').innerHTML = (patientSummary.openInvoices || []).map((item) => {
    const balance = item.balanceKobo ?? Math.max((item.totalKobo || 0) - (item.amountPaidKobo || 0), 0);
    const bank = patientSummary.settings?.bankTransferEnabled && patientSummary.settings?.bankName ? `
      <div class="bank-info" style="margin-top:8px;padding:8px;background:#f5f3ff;border-radius:8px;font-size:.8rem">
        <strong>Bank Transfer</strong><br>
        Bank: ${patientSummary.settings.bankName}<br>
        Account: ${patientSummary.settings.bankAccountName || ''}<br>
        Number: ${patientSummary.settings.bankAccountNumber || ''}
      </div>` : '';
    return `<article><h3>${item.invoiceNumber}</h3><p>${item.status} · balance ₦${balance.toLocaleString()}</p>${bank}<div class="card-actions"><button data-patient-paystack="${item.id}">Pay now</button></div></article>`;
  }).join('') || '<p>No open invoices.</p>';
  document.querySelector('#patient-documents').innerHTML = (patientSummary.documents || []).map((item) =>
    `<article><h3>${item.title}</h3><p>${item.documentType}</p></article>`
  ).join('') || '<p>No documents.</p>';
}

async function refresh() {
  if (!tenantId || sessionMode !== 'staff') return;
  let response;
  try {
    response = await fetch(`/api/tenants/${tenantId}/snapshot`, { headers: headers() });
    const body = await response.json();
    if (body.snapshot) {
      snapshot = body.snapshot;
      if (body.snapshot.settings && typeof body.snapshot.settings === 'object') {
        currentSettings = { ...(currentSettings || {}), ...body.snapshot.settings };
      }
    } else {
      // Snapshot failed (e.g. 500): surface it instead of leaving the loading spinner forever.
      console.error('snapshot error response:', body);
      document.querySelector('#app-loading')?.remove();
      const errEl = document.querySelector('#auth-error') || document.querySelector('#tenant-error');
      if (errEl) {
        errEl.textContent = 'Could not load clinic data (' + (body?.error || response?.status || 'error') + '). Please retry.';
        errEl.hidden = false;
      }
    }
  } catch (e) { console.warn('refresh snapshot fetch failed:', e); }
  let accountsRes, notifyRes, auditRes, statusRes, msgRes, queueCountRes;
  try {
    [accountsRes, notifyRes, auditRes, statusRes, msgRes, queueCountRes] = await Promise.all([
      fetch('/api/patient-accounts', { headers: headers() }),
      fetch('/api/notifications', { headers: headers() }),
      fetch('/api/audit-logs', { headers: headers() }),
      fetch('/api/system/status', { headers: headers() }),
      currentMemberId ? fetch('/api/staff-messages?memberId=' + currentMemberId, { headers: headers() }) : Promise.resolve(new Response('{}')),
      fetch('/api/queue', { headers: headers() }),
    ]);
  } catch (e) { console.warn('refresh sub-fetches failed:', e); }
  patientAccounts = accountsRes.ok ? (await accountsRes.json()).accounts || [] : snapshot.patientAccounts || [];
  notifications = notifyRes.ok ? (await notifyRes.json()).notifications || [] : snapshot.notificationJobs || [];
  auditLogs = auditRes.ok ? (await auditRes.json()).auditLogs || [] : snapshot.auditLogs || [];
  systemStatus = statusRes.ok ? await statusRes.json() : null;
  staffMessages = msgRes.ok ? (await msgRes.json()).messages || [] : [];
  if (queueCountRes?.ok) {
    const queueBody = await queueCountRes.json();
    const queueEntries = queueBody.queueEntries || queueBody.queue || [];
    activeWalkInCount = queueEntries.filter((entry) => ['waiting', 'called', 'in_progress'].includes(entry.status)).length;
  } else {
    activeWalkInCount = null;
  }
  render();
  await loadWaitingQueue();
  refreshBroadcastPreview();
  // Restore last active tab after page refresh
  const savedTab = localStorage.getItem('clinic_active_tab');
  if (savedTab) {
    const tabBtn = document.querySelector(`.sidebar-item[data-tab="${savedTab}"]`);
    if (tabBtn) tabBtn.click();
  }
}

async function refreshPatient() {
  const response = await fetch('/api/patient-portal/summary', { headers: headers() });
  if (!response.ok) {
    clearSession();
    return;
  }
  patientSummary = await response.json();
  renderPatientPortal();
}

async function loadFromToken() {
  // Don't restore session if on activation page
  if (window.location.pathname === '/activate' && new URLSearchParams(window.location.search).get('token')) return;
  // Keep the public sales/sign-up page public. Authenticated users can open /admin
  // or their tenant slug to enter the application workspace.
  if (window.location.pathname === '/' || window.location.pathname === '/register') return;
  if (!token) return;
  if (sessionMode === 'patient') {
    const response = await fetch('/api/patient-auth/me', { headers: headers() });
    if (!response.ok) {
      clearSession();
      return;
    }
    const body = await response.json();
    tenantId = body.tenant.id;
    localStorage.setItem(TENANT_KEY, tenantId);
    await refreshPatient();
    return;
  }
  const response = await fetch('/api/auth/me', { headers: headers() });
  if (!response.ok) {
    const patientMe = await fetch('/api/patient-auth/me', { headers: headers() });
    if (!patientMe.ok) {
      clearSession();
      return;
    }
    sessionMode = 'patient';
    localStorage.setItem(MODE_KEY, 'patient');
    const body = await patientMe.json();
    tenantId = body.tenant.id;
    await refreshPatient();
    return;
  }
  const body = await response.json();
  tenantId = body.tenant.id;
  setSessionRoles(body.member);
  currentMemberId = body.member?.id || '';
  localStorage.setItem(TENANT_KEY, tenantId);
  setSession(token, tenantId, 'staff');
  await refresh();
}

/* ── URL-based view routing ── */
let currentTenantSlug = '';
let _slugTimeout = null;

function showView(view) {
  ['clinic-home-view', 'super-admin-view', 'register-view', 'tenant-view', 'dashboard', 'patient-dashboard'].forEach(id => {
    const el = document.querySelector(`#${id}`);
    if (el) el.hidden = id !== view;
  });
  if (view !== 'dashboard' && view !== 'patient-dashboard') {
    document.querySelector('#app-loading')?.remove();
  }
  const versionFooter = document.querySelector('#app-version-footer');
  if (versionFooter) versionFooter.hidden = view === 'clinic-home-view';
  // Hide sidebar on auth pages, show on dashboard
  const isAuth = view !== 'dashboard' && view !== 'patient-dashboard';
  document.querySelector('.sidebar')?.classList.toggle('hidden', isAuth);
  document.querySelector('.topbar')?.classList.toggle('hidden', isAuth);
  document.querySelector('.workspace-grid')?.classList.toggle('auth-mode', isAuth);
}

function showTenantError(msg) {
  const el = document.querySelector('#tenant-error');
  if (el) { el.textContent = msg; el.hidden = !msg; }
}

function navigateTo(path) {
  window.history.pushState({}, '', path);
  handleRoute();
}

function handleRoute() {
  const path = window.location.pathname.replace(/\/+$/, '') || '/';
  const params = new URLSearchParams(window.location.search);
  if (path === '/payment-callback') {
      showView('super-admin-view');
      const ref = params.get('reference') || params.get('trxref') || '';
      // Try to verify — wallet top-up first, then invoice
      (async () => {
        try {
          const r = await fetch('/api/wallet/verify', {
            method: 'POST', headers: headers(), body: JSON.stringify({ reference: ref })
          });
          const d = await r.json();
          if (d.ok) {
            document.querySelector('#auth-error').textContent = `✅ Wallet funded successfully! ₦${d.amount.toLocaleString()} added. Redirecting...`;
            document.querySelector('#auth-error').hidden = false;
            document.querySelector('#login-form').hidden = true;
            const savedSlug = localStorage.getItem('lastTenantSlug');
            setTimeout(() => { window.location.href = savedSlug ? '/' + savedSlug : '/'; }, 2000);
            return;
          }
        } catch {}
        // fallback: just show generic success message and redirect
        document.querySelector('#auth-error').textContent = '✅ Payment successful! Reference: ' + ref + '. Redirecting...';
        document.querySelector('#auth-error').hidden = false;
        document.querySelector('#login-form').hidden = true;
        const savedSlug = localStorage.getItem('lastTenantSlug');
        setTimeout(() => { window.location.href = savedSlug ? '/' + savedSlug : '/'; }, 2000);
      })();
      return;
    }
  if (path === '/activate' && params.get('token')) {
    showActivateView(params.get('token'));
    return;
  }
  if (path === '/reset-password' && params.get('token')) {
    showResetPasswordView(params.get('token'));
    return;
  }
  if (path === '/') {
    showView('clinic-home-view');
    return;
  }
  if (path === '/register') {
    showView('register-view');
    document.querySelector('#hero-view')?.classList.remove('hero');
    return;
  }
  if (path === '/admin' || path === '/login') {
    // Admin login. Keep /login as a compatibility alias for the previous entry point.
    showView('super-admin-view');
    return;
  }
  // Treat anything else as a tenant slug
  const slug = path.replace(/^\//, '').split('/')[0];
  if (!slug || slug === 'index.html') {
    showView('super-admin-view');
    return;
  }
  currentTenantSlug = slug;
  localStorage.setItem('lastTenantSlug', slug);
  // If already logged in with a token for this tenant, go straight to dashboard
  const savedToken = localStorage.getItem(TOKEN_KEY);
  const savedTenant = localStorage.getItem(TENANT_KEY);
  if (savedToken && savedTenant) {
    showView('dashboard');
    setSession(savedToken, savedTenant, 'staff');
    refresh();
    return;
  }
  showView('tenant-view');
  document.querySelector('#tenant-name').textContent = slug.replace(/-/g, ' ').replace(/\b\w/g, c => c.toUpperCase()) + ' Portal';
  // Resolve tenant from API
  fetch(`/api/tenants/resolve?slug=${encodeURIComponent(slug)}`)
    .then(r => r.json())
    .then(data => {
      if (data.ok && data.tenant) {
        document.querySelector('#tenant-name').textContent = data.tenant.name + ' Portal';
        if (data.settings?.clinicName) {
          document.querySelector('#tenant-name').textContent = data.settings.clinicName + ' Portal';
        }
      }
    })
    .catch(() => {});
}

function setTenantAuthPanel(which) {
  document.querySelector('#tenant-login-form').hidden = which !== 'staff';
  document.querySelector('#tenant-patient-login-form').hidden = which !== 'patient';
  document.querySelector('#show-tenant-staff-login').classList.toggle('active', which === 'staff');
  document.querySelector('#show-tenant-patient-login').classList.toggle('active', which === 'patient');
  showTenantError('');
}

document.querySelector('#show-tenant-staff-login')?.addEventListener('click', () => setTenantAuthPanel('staff'));
document.querySelector('#show-tenant-patient-login')?.addEventListener('click', () => setTenantAuthPanel('patient'));

document.querySelector('#login-link-from-register')?.addEventListener('click', (e) => {
  e.preventDefault();
  navigateTo('/admin');
});

/* ── Super Admin Login ── */
loginForm.addEventListener('submit', async (event) => {
  event.preventDefault();
  const el = document.querySelector('#auth-error');
  if (el) el.hidden = true;
  const data = Object.fromEntries(new FormData(event.target));
  const response = await fetch('/api/auth/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(data),
  });
  const body = await response.json();
  if (!response.ok) {
    if (el) { el.textContent = body.error || 'Login failed'; el.hidden = false; }
    return;
  }
  // Super admin login — no clinic/tenant
  if (body.isSuperAdmin) {
    setSession(body.token, '', 'staff');
    showSuperAdmin();
    return;
  }
  setSessionRoles(body.member);
  currentMemberId = body.member?.id || '';
  setSession(body.token, body.tenant.id, 'staff');
  applyRBAC();
  // If logged in at root URL, show super admin
  const path = window.location.pathname.replace(/\/+$/, '') || '/';
  if (path === '/' && (currentRole === 'owner' || currentRole === 'admin')) {
    showSuperAdmin();
  } else {
    await refresh();
  }
});

/* ── Register ── */
registerForm.addEventListener('submit', async (event) => {
  event.preventDefault();
  const el = document.querySelector('#register-error');
  if (el) el.hidden = true;
  const data = Object.fromEntries(new FormData(event.target));
  const response = await fetch('/api/auth/register', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(data),
  });
  const body = await response.json();
  if (!response.ok) {
    if (el) { el.textContent = body.error || 'Registration failed'; el.hidden = false; }
    return;
  }
  setSessionRoles(body.member);
  currentMemberId = body.member?.id || '';
  setSession(body.token, body.tenant.id, 'staff');
  applyRBAC();
  // Navigate to tenant portal after registration
  if (body.tenant?.slug) navigateTo('/' + body.tenant.slug);
  await refresh();
});

/* ── Tenant Staff Login ── */
document.querySelector('#tenant-login-form')?.addEventListener('submit', async (event) => {
  event.preventDefault();
  showTenantError('');
  const data = Object.fromEntries(new FormData(event.target));
  const response = await fetch('/api/auth/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(data),
  });
  const body = await response.json();
  if (!response.ok) {
    showTenantError(body.error || 'Login failed');
    return;
  }
  setSessionRoles(body.member);
  currentMemberId = body.member?.id || '';
  setSession(body.token, body.tenant.id, 'staff');
  applyRBAC();
  await refresh();
});

/* ── Tenant Patient Login ── */
document.querySelector('#tenant-patient-login-form')?.addEventListener('submit', async (event) => {
  event.preventDefault();
  showTenantError('');
  const data = Object.fromEntries(new FormData(event.target));
  const response = await fetch('/api/patient-auth/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ...data, tenantSlug: currentTenantSlug }),
  });
  const body = await response.json();
  if (!response.ok) {
    showTenantError(body.error || 'Patient login failed');
    return;
  }
  setSession(body.token, body.tenant.id, 'patient');
  await refreshPatient();
});

/* ── Patient Activation ── */
let activationToken = '';

function showActivateView(token) {
  activationToken = token;
  document.querySelector('#app-loading')?.remove();
  ['clinic-home-view', 'super-admin-view', 'register-view', 'tenant-view', 'dashboard', 'patient-dashboard'].forEach(id => {
    const el = document.querySelector(`#${id}`);
    if (el) el.hidden = true;
  });
  document.querySelector('#activate-view').hidden = false;
  document.querySelector('#activate-error').hidden = true;
  document.querySelector('#activate-success').style.display = 'none';
}

document.querySelector('#activate-form')?.addEventListener('submit', async (event) => {
  event.preventDefault();
  const el = document.querySelector('#activate-error');
  el.hidden = true;
  const data = Object.fromEntries(new FormData(event.target));
  if (data.password !== data.confirm) {
    el.textContent = 'Passwords do not match'; el.hidden = false; return;
  }
  if (data.password.length < 8) {
    el.textContent = 'Password must be at least 8 characters'; el.hidden = false; return;
  }
  try {
    const resp = await fetch('/api/patient-auth/activate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: activationToken, password: data.password }),
    });
    const body = await resp.json();
    if (!resp.ok) {
      el.textContent = body.error || 'Activation failed'; el.hidden = false; return;
    }
    const tenantSlug = body.tenant?.slug || '';
    document.querySelector('#activate-form').hidden = true;
    document.querySelector('#activate-success').style.display = 'block';
    setTimeout(() => {
      window.location.href = tenantSlug ? `/${tenantSlug}` : '/';
    }, 2000);
  } catch (e) {
    el.textContent = 'Network error'; el.hidden = false;
  }
});

/* ── Forgot / Reset password (staff portal) ── */
let resetPasswordToken = null;

function showResetPasswordView(token) {
  resetPasswordToken = token;
  ['clinic-home-view', 'super-admin-view', 'register-view', 'tenant-view', 'dashboard', 'patient-dashboard'].forEach(id => {
    const el = document.querySelector(`#${id}`); if (el) el.hidden = true;
  });
  const view = document.querySelector('#set-password-view'); if (view) view.hidden = false;
  const err = document.querySelector('#reset-password-error'); if (err) err.hidden = true;
  const ok = document.querySelector('#reset-password-success'); if (ok) ok.style.display = 'none';
}

function showForgotView() {
  ['clinic-home-view', 'super-admin-view', 'tenant-view', 'register-view', 'dashboard', 'patient-dashboard'].forEach(id => {
    const el = document.querySelector(`#${id}`); if (el) el.hidden = true;
  });
  const view = document.querySelector('#forgot-view'); if (view) view.hidden = false;
  const r = document.querySelector('#forgot-result');
  if (r) { r.hidden = true; r.textContent = ''; r.style.color = ''; }
  document.querySelector('#forgot-form')?.reset();
}

document.querySelectorAll('.forgot-open').forEach((btn) =>
  btn.addEventListener('click', showForgotView));

document.querySelector('#forgot-form')?.addEventListener('submit', async (event) => {
  event.preventDefault();
  const el = document.querySelector('#forgot-result');
  const btn = document.querySelector('#forgot-submit');
  const data = Object.fromEntries(new FormData(event.target));
  if (!data.email) return;
  if (btn) btn.disabled = true;
  const generic = 'If that email is registered, a reset link has been sent.';
  try {
    const resp = await fetch('/api/auth/forgot-password', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: String(data.email).trim() }),
    });
    const body = await resp.json();
    el.textContent = body?.message || generic;
    el.style.color = '#16a34a'; el.hidden = false;
  } catch {
    el.textContent = generic; el.style.color = '#16a34a'; el.hidden = false;
  } finally {
    if (btn) btn.disabled = false;
  }
});

document.querySelector('#reset-password-form')?.addEventListener('submit', async (event) => {
  event.preventDefault();
  const err = document.querySelector('#reset-password-error');
  err.hidden = true;
  const data = Object.fromEntries(new FormData(event.target));
  if (data.password !== data.confirm) { err.textContent = 'Passwords do not match'; err.hidden = false; return; }
  if (data.password.length < 8) { err.textContent = 'Password must be at least 8 characters'; err.hidden = false; return; }
  try {
    const resp = await fetch('/api/auth/reset-password', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: resetPasswordToken, password: String(data.password) }),
    });
    const body = await resp.json();
    if (!resp.ok) {
      err.textContent = body?.error || 'That reset link is invalid or has expired.'; err.hidden = false; return;
    }
    document.querySelector('#reset-password-form').hidden = true;
    document.querySelector('#reset-password-success').style.display = 'block';
    setTimeout(() => { window.location.href = '/'; }, 2000);
  } catch {
    err.textContent = 'Network error'; err.hidden = false;
  }
});

/* ── Init ── */
handleRoute();
window.addEventListener('popstate', handleRoute);

/* ── Super Admin ── */
async function showSuperAdmin() {
  document.querySelector('#super-admin-view').hidden = true;
  document.querySelector('#register-view').hidden = true;
  document.querySelector('#tenant-view').hidden = true;
  document.querySelector('#dashboard').hidden = false;
  const sa = document.querySelector('#super-admin-workspace');
  sa.hidden = false;
  // Hide clinic workspace content (sidebar + tabs + panels)
  const ws = document.querySelector('#dashboard > .workspace-grid');
  if (ws) ws.hidden = true;
  const dashHeader = document.querySelector('#dashboard > header');
  if (dashHeader) dashHeader.hidden = true;
  
  const grid = document.querySelector('#sa-tenant-grid');
  grid.innerHTML = '<p>Loading clinics...</p>';
  try {
    const resp = await fetch('/api/super-admin/tenants', { headers: headers() });
    const body = await resp.json();
    if (!body.ok || !body.tenants) { grid.innerHTML = '<p>Failed to load clinics</p>'; return; }
    grid.innerHTML = body.tenants.map(t => `
      <article class="card-rich card-clickable" data-sa-tenant="${t.slug}" style="cursor:pointer">
        <h3>${t.clinicName || t.name}</h3>
        <p class="card-meta">${t.status} · ${t.slug}</p>
        <div class="card-details">
          <span>👥 ${t.patientCount} patients</span>
          <span>📅 ${t.appointmentCount} appointments</span>
          <span>💰 ₦${t.revenueKobo.toLocaleString()}</span>
          <span>👤 ${t.staffCount} staff</span>
        </div>
        <div class="sa-tenant-actions" style="display:flex;gap:8px;flex-wrap:wrap;margin-top:14px" data-tenant-actions="${t.id}">
          <button type="button" class="secondary-action sa-tenant-toggle" data-tenant-id="${t.id}" data-tenant-status="${t.status}">${t.status === 'suspended' ? 'Enable' : 'Disable'}</button>
          <button type="button" class="secondary-action sa-tenant-delete" data-tenant-id="${t.id}" data-tenant-slug="${t.slug}">Delete</button>
        </div>
      </article>
    `).join('');
    // Click handler — get tenant access token then navigate
    grid.querySelectorAll('[data-sa-tenant]').forEach(el => {
      el.addEventListener('click', async (event) => {
        if (event.target.closest('.sa-tenant-actions')) return;
        const slug = el.dataset.saTenant;
        try {
          const resp = await fetch('/api/super-admin/tenant-access', {
            method: 'POST', headers: headers(), body: JSON.stringify({ slug })
          });
          const d = await resp.json();
          if (d.ok) {
            localStorage.setItem(TOKEN_KEY, d.token);
            localStorage.setItem(TENANT_KEY, d.tenantId);
            window.location.href = '/' + slug;
          } else {
            alert(d.error || 'Access denied');
          }
        } catch (err) {
          alert('Error: ' + err.message);
        }
      });
    });
    grid.querySelectorAll('.sa-tenant-toggle').forEach(button => {
      button.addEventListener('click', async (event) => {
        event.stopPropagation();
        const tenantId = button.dataset.tenantId;
        const currentStatus = button.dataset.tenantStatus;
        const nextStatus = currentStatus === 'suspended' ? 'active' : 'suspended';
        const action = nextStatus === 'active' ? 'enable' : 'disable';
        if (!window.confirm(`Are you sure you want to ${action} this tenant?`)) return;
        button.disabled = true;
        try {
          const resp = await fetch(`/api/super-admin/tenants/${encodeURIComponent(tenantId)}`, {
            method: 'PATCH', headers: { ...headers(), 'Content-Type': 'application/json' },
            body: JSON.stringify({ status: nextStatus }),
          });
          const body = await resp.json().catch(() => ({}));
          if (!resp.ok || !body.ok) throw new Error(body.error || `Unable to ${action} tenant`);
          await showSuperAdmin();
        } catch (err) {
          button.disabled = false;
          window.alert(err.message || `Unable to ${action} tenant`);
        }
      });
    });
    grid.querySelectorAll('.sa-tenant-delete').forEach(button => {
      button.addEventListener('click', async (event) => {
        event.stopPropagation();
        const tenantId = button.dataset.tenantId;
        const slug = button.dataset.tenantSlug;
        const confirmation = window.prompt(`Permanent deletion. Type the tenant slug to confirm:\n${slug}`);
        if (confirmation !== slug) {
          if (confirmation !== null) window.alert('Deletion cancelled: tenant slug did not match.');
          return;
        }
        button.disabled = true;
        try {
          const resp = await fetch(`/api/super-admin/tenants/${encodeURIComponent(tenantId)}`, {
            method: 'DELETE', headers: { ...headers(), 'Content-Type': 'application/json' },
            body: JSON.stringify({ confirmSlug: slug }),
          });
          const body = await resp.json().catch(() => ({}));
          if (!resp.ok || !body.ok) throw new Error(body.error || 'Unable to delete tenant');
          await showSuperAdmin();
        } catch (err) {
          button.disabled = false;
          window.alert(err.message || 'Unable to delete tenant');
        }
      });
    });
  } catch (e) {
    grid.innerHTML = `<p>Error: ${e.message}</p>`;
  }
}

document.querySelector('#sa-logout')?.addEventListener('click', async () => {
  const proceed = await warnIfUnsyncedThenClear();
  if (!proceed) return;
  clearSession();
});

document.querySelectorAll('.sidebar-item').forEach((tab) => {
  tab.addEventListener('click', () => {
    const tabName = tab.dataset.tab;
    if (!tabName) return;
    document.querySelectorAll('.sidebar-item').forEach((item) => item.classList.remove('active'));
    document.querySelectorAll('.tab-panel').forEach((item) => item.classList.remove('active'));
    document.querySelectorAll('.auth-page').forEach((item) => item.classList.remove('active'));
    tab.classList.add('active');
    document.querySelector('.workspace-grid')?.classList.remove('auth-mode');
    const panel = document.querySelector(`#${tabName}`);
    if (panel) {
      panel.classList.add('active');
      console.log(`🔍 Tab "${tabName}": panel classList=${panel.className}, display=${getComputedStyle(panel).display}, innerHTML length=${panel.innerHTML.length}`);
    } else {
      console.error(`⚠️ Panel #${tabName} not found in DOM`);
    }
    // Persist tab selection
    localStorage.setItem('clinic_active_tab', tabName);
    // Lazy-load tab data
    if (tab.dataset.tab === 'settings') { loadSettings(); loadMessageLog(); }
    if (tab.dataset.tab === 'profile') { loadProfile(); }
    if (tab.dataset.tab === 'reports') { loadReport(); }
    if (tab.dataset.tab === 'ledger') { loadLedger(); }
    if (tab.dataset.tab === 'messaging') { markAllStaffMessagesRead(); }
    if (tab.dataset.tab === 'encounters') { loadWaitingQueue(); renderDoctorQueuePreview(); }
  });
});

/* ── Mobile sidebar toggle ── */
document.querySelector('#sidebar-toggle')?.addEventListener('click', () => {
  document.querySelector('.sidebar')?.classList.toggle('open');
  document.querySelector('#sidebar-overlay')?.classList.toggle('show');
});
document.querySelector('#sidebar-overlay')?.addEventListener('click', () => {
  document.querySelector('.sidebar')?.classList.remove('open');
  document.querySelector('#sidebar-overlay')?.classList.remove('show');
});
// Close sidebar when clicking a tab on mobile
document.querySelectorAll('.sidebar-item').forEach(item => {
  item.addEventListener('click', () => {
    if (window.innerWidth <= 900) {
      document.querySelector('.sidebar')?.classList.remove('open');
      document.querySelector('#sidebar-overlay')?.classList.remove('show');
    }
  });
});

document.querySelectorAll('[data-menu-toggle]').forEach((toggle) => {
  toggle.addEventListener('click', () => {
    const menu = document.querySelector(`#${toggle.dataset.menuToggle}`);
    const expanded = toggle.getAttribute('aria-expanded') !== 'false';
    if (menu) menu.hidden = expanded;
    toggle.setAttribute('aria-expanded', String(!expanded));
    toggle.textContent = `Patients ${expanded ? '▸' : '▾'}`;
  });
});

seed?.addEventListener('click', async () => {
  seed.disabled = true;
  seed.textContent = 'Loading demo...';
  showError('');
  const response = await fetch('/api/demo/celon', { method: 'POST' });
  const body = await response.json();
  snapshot = body.snapshot;
  currentRole = 'owner'; currentRoles = ['owner'];
  currentMemberId = (snapshot.members || []).find(m => m.role === 'owner')?.id || '';
  setSession(body.token, snapshot.tenant.id, 'staff');
  applyRBAC();
  await refresh();
  seed.disabled = false;
  seed.textContent = 'Celon demo loaded';
});

logout?.addEventListener('click', async () => {
  const proceed = await warnIfUnsyncedThenClear();
  if (!proceed) return;
  clearSession();
  seed.textContent = 'Load Celon 2-branch demo';
});

dashboardLogout?.addEventListener('click', async () => {
  const proceed = await warnIfUnsyncedThenClear();
  if (!proceed) return;
  clearSession();
  seed.textContent = 'Load Celon 2-branch demo';
});

patientDashboardLogout?.addEventListener('click', () => {
  clearSession();
});

document.querySelector('#branch-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  const data = Object.fromEntries(new FormData(event.target));
  await fetch('/api/branches', { method: 'POST', headers: headers(), body: JSON.stringify({ tenantId, ...data }) });
  event.target.reset();
  await refresh();
});

document.querySelector('#patient-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  const data = compactFormData(Object.fromEntries(new FormData(event.target)));
  const resultEl = document.querySelector('#patient-form-result');
  const result = await submitOrQueue(event.target, {
    entityType: 'patient',
    endpoint: '/api/patients',
    payload: { tenantId, ...data },
    errorEl: resultEl,
  });
  if (result.ok) { showSuccessToast('Patient added successfully.'); if (resultEl) resultEl.textContent = ''; }
  if (result.queued) showSuccessToast('Patient saved offline. It will sync when internet returns.');
});

document.querySelector('#appointment-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  const data = formDataWithAc(event.target);
  const err = document.querySelector('#appointment-error');
  const patientInput = event.target.querySelector('#appointment-patient-ac .ac-input');
  if (!String(data.patientId || '').trim()) {
    if (err) { err.textContent = 'Please select a patient from the search results before booking the appointment.'; err.classList.add('form-error-visible'); }
    patientInput?.classList.add('is-invalid');
    patientInput?.focus();
    return;
  }
  const serviceSelect = document.querySelector('#appointment-service-select');
  err?.classList.remove('form-error-visible');
  const selectedIds = Array.from(serviceSelect.selectedOptions).map(o => o.value).filter(Boolean);
  const selectedServices = (snapshot.services || []).filter(s => selectedIds.includes(s.id));
  const payload = {
    tenantId,
    ...data,
    serviceName: selectedServices.map(s => s.name).join(' + ') || data.serviceName,
    serviceId: selectedServices.length === 1 ? selectedServices[0].id : undefined,
    doctorMemberId: data.doctorMemberId || undefined,
    startsAt: new Date(data.startsAt).toISOString(),
  };
  const result = await submitOrQueue(event.target, {
    entityType: 'appointment',
    endpoint: '/api/appointments',
    payload,
    errorEl: err,
  });
  if (result.ok) showSuccessToast('Appointment booked successfully.');
  if (result.queued && err) err.textContent = '';
});

document.querySelector('#queue-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  const data = formDataWithAc(event.target);
  const error = document.querySelector('#queue-error');
  const patientInput = event.target.querySelector('#queue-patient-ac .ac-input');
  if (!String(data.patientId || '').trim()) {
    if (error) { error.textContent = 'Please select a patient from the search suggestions before adding them to the queue.'; error.classList.add('form-error-visible'); }
    patientInput?.classList.add('is-invalid');
    patientInput?.focus();
    return;
  }
  const serviceIds = [...document.querySelector('#queue-service-select').selectedOptions].map((option) => option.value).filter(Boolean);
  if (!serviceIds.length) {
    if (error) { error.textContent = 'Please select the service the walk-in patient wants.'; error.classList.add('form-error-visible'); }
    return;
  }
  const response = await fetch('/api/queue', {
    method: 'POST',
    headers: headers(),
    body: JSON.stringify({ tenantId, branchId: data.branchId, patientId: data.patientId, serviceId: serviceIds[0], serviceIds, attendingRole: data.attendingRole || undefined, priority: Number(data.priority || 0) }),
  });
  const body = await response.json().catch(() => ({}));
  if (!response.ok) { if (error) error.textContent = body.error || 'Unable to add patient to the waiting queue.'; return; }
  if (error) { error.textContent = ''; error.classList.remove('form-error-visible'); }
  showSuccessToast('Patient added to the waiting queue.');
  renderPatientAutocomplete('queue-patient-ac', 'patientId', '');
  const queueServiceSelect = document.querySelector('#queue-service-select');
  if (queueServiceSelect) [...queueServiceSelect.options].forEach((option) => { option.selected = false; });
  const queueServiceInput = document.querySelector('#queue-service-search');
  if (queueServiceInput) queueServiceInput.value = '';
  const queueServiceSummary = document.querySelector('#queue-service-selected');
  if (queueServiceSummary) queueServiceSummary.textContent = 'No services selected';
  await loadWaitingQueue();
});

document.querySelector('#queue-form [name="branchId"]').addEventListener('change', loadWaitingQueue);

document.querySelector('#availability-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  const data = Object.fromEntries(new FormData(event.target));
  const params = new URLSearchParams({ branchId: data.branchId, doctorMemberId: data.doctorMemberId, date: data.date });
  const response = await fetch(`/api/availability?${params.toString()}`, { headers: headers() });
  const body = await response.json();
  document.querySelector('#availability-slots').innerHTML = (body.slots || []).map((slot) => {
    const t = new Date(slot.startsAt);
    const time = t.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit', hour12: true });
    const reasonMap = {
      'DOCTOR_NOT_AVAILABLE': 'Doctor not available',
      'APPOINTMENT_CONFLICT': 'Not available',
      'PATIENT_APPOINTMENT_CONFLICT': 'You have another appointment',
      'NO_SCHEDULE': 'No schedule',
    };
    const status = slot.available ? 'available' : (reasonMap[slot.reason] || slot.reason || 'unavailable');
    const style = slot.available ? 'cursor:pointer' : 'opacity:0.5';
    return `<article class="card-clickable" data-slot="${slot.startsAt}" style="${style}"><h3>${time}</h3><p>${status}</p></article>`;
  }).join('') || `<p>${body.error || 'No slots'}</p>`;
  // Add click handler to fill appointment time
  document.querySelectorAll('#availability-slots article[data-slot]').forEach(el => {
    el.addEventListener('click', () => {
      const dt = new Date(el.dataset.slot);
      const local = new Date(dt.getTime() - dt.getTimezoneOffset() * 60000).toISOString().slice(0, 16);
      document.querySelector('[name="startsAt"]').value = local;
      el.scrollIntoView({ behavior: 'smooth' });
    });
  });
});

document.querySelector('#member-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  const form = event.target;
  const data = Object.fromEntries(new FormData(form));
  const addSel = form.querySelector('[name="additionalRoles"]');
  if (addSel) data.additionalRoles = Array.from(addSel.selectedOptions).map((o) => o.value);
  const editId = form.dataset.editId;
  if (editId) {
    // Only send password if it was filled
    if (!data.password) delete data.password;
    const upResp = await fetch(`/api/staff/${editId}/update`, { method: 'POST', headers: headers(), body: JSON.stringify(data) });
    const upResult = await upResp.json().catch(() => ({}));
    if (!upResp.ok || !upResult.ok) { alert('❌ Update failed: ' + (upResult.error || 'Unknown error')); return; }
    delete form.dataset.editId;
    form.querySelector('button').textContent = 'Create Staff';
    document.querySelector('#staff-reset-pw').style.display = 'none';
    alert('✅ Staff updated successfully');
  } else {
    // Create staff: if password provided, create directly; otherwise send invite
    // Clean empty values and validate required fields
    if (!data.role) { alert('Please select a role'); return; }
    if (!data.displayName) { alert('Please enter display name'); return; }
    Object.keys(data).forEach(k => { if (!data[k]) delete data[k]; });
    const resp = await fetch(`/api/tenants/${tenantId}/invite`, { method: 'POST', headers: headers(), body: JSON.stringify(data) });
    const result = await resp.json().catch(() => ({}));
    if (!resp.ok || !result.ok) { alert('❌ Failed: ' + (result.error || 'Unknown error')); return; }
    alert('✅ Staff created successfully');
  }
  form.reset();
  await refresh();
});

/* ── HMO Insurance ── */
async function loadHmoList(patientId) {
  const list = document.querySelector('#hmo-list');
  try {
    const resp = await fetch(`/api/hmo?patientId=${patientId}`, { headers: headers() });
    const body = await resp.json();
    list.innerHTML = (body.insurances || []).map(h => `
      <article class="card-rich">
        <h3>${h.hmoName} ${h.active ? '' : '(disabled)'}</h3>
        <p>${h.hmoNumber || 'No ID'} · ${h.coverageType === 'percentage' ? h.coverageValue + '% coverage' : '₦' + Number(h.coverageValue).toLocaleString() + ' fixed'}</p>
        <div class="card-actions">
          <button data-toggle-hmo="${h.id}" data-active="${!h.active}">${h.active ? 'Disable' : 'Enable'}</button>
          <button data-delete-hmo="${h.id}" style="background:var(--danger)" onclick="fetch('/api/hmo/${h.id}/delete',{method:'POST',headers:{'Authorization':'Bearer '+localStorage.getItem('clinic_jwt')}}).then(r=>r.json()).then(d=>{if(d.ok){window._reloadHmo()}else{alert(d.error)}}).catch(e=>alert(e.message))">Delete</button>
        </div>
      </article>
    `).join('') || '<p>No HMO records for this patient.</p>';
    // Toggle handler only (delete is inline onclick)
    list.querySelectorAll('[data-toggle-hmo]').forEach(btn => {
      btn.onclick = async () => {
        await fetch(`/api/hmo/${btn.dataset.toggleHmo}`, { method: 'PATCH', headers: headers(), body: JSON.stringify({ active: btn.dataset.active === 'true' }) });
        const pid = document.querySelector('#hmo-form [name="patientId"]')?.value;
        if (pid) loadHmoList(pid);
      };
    });
  } catch { list.innerHTML = '<p>Failed to load HMO records.</p>'; }
}

// Global helper for inline delete onclick (module scripts can't access module functions from global scope)
window._reloadHmo = function() {
  const pid = document.querySelector('#hmo-form [name="patientId"]')?.value;
  if (pid) loadHmoList(pid);
};

document.addEventListener('submit', async (e) => {
  const form = e.target.closest('#hmo-form');
  if (!form) return;
  e.preventDefault();
  const data = Object.fromEntries(new FormData(form));
  await fetch('/api/hmo', {
    method: 'POST', headers: headers(),
    body: JSON.stringify({ patientId: data.patientId, hmoName: data.hmoName, hmoNumber: data.hmoNumber || undefined, coverageType: data.coverageType, coverageValue: Number(data.coverageValue) }),
  });
  form.reset();
  loadHmoList(data.patientId);
});

/* ── HMO toggle delegated click handler ── */
document.querySelector('#patient-detail-body')?.addEventListener('click', async (e) => {
  const toggle = e.target.closest('[data-toggle-hmo]');
  if (!toggle) return;
  await fetch(`/api/hmo/${toggle.dataset.toggleHmo}`, { method: 'PATCH', headers: headers(), body: JSON.stringify({ active: toggle.dataset.active === 'true' }) });
  const pid = document.querySelector('#hmo-form [name="patientId"]')?.value;
  if (pid) loadHmoList(pid);
});

document.querySelector('#service-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  const data = Object.fromEntries(new FormData(event.target));
  const editId = event.target.dataset.editId;
  const url = editId ? `/api/services/${editId}` : '/api/services';
  const method = editId ? 'PATCH' : 'POST';
  await fetch(url, {
    method,
    headers: headers(),
    body: JSON.stringify({ tenantId, name: data.name, durationMinutes: Number(data.durationMinutes), priceKobo: Number(data.price) }),
  });
  event.target.reset();
  delete event.target.dataset.editId;
  event.target.querySelector('button').textContent = 'Add service';
  await refresh();
});

document.querySelector('#calendar-filter').addEventListener('submit', async (event) => {
  event.preventDefault();
  const data = Object.fromEntries(new FormData(event.target));
  const params = new URLSearchParams();
  if (data.branchId) params.set('branchId', data.branchId);
  if (data.doctorMemberId) params.set('doctorMemberId', data.doctorMemberId);
  if (data.status) params.set('status', data.status);
  if (data.from) params.set('from', new Date(data.from).toISOString());
  if (data.to) params.set('to', new Date(`${data.to}T23:59:59.000Z`).toISOString());
  const response = await fetch(`/api/appointments?${params.toString()}`, { headers: headers() });
  const body = await response.json();
  const list = body.appointments || [];
  document.querySelector('#calendar-list').innerHTML = list.map((appt) => {
    const branch = snapshot.branches.find((item) => item.id === appt.branchId);
    const patient = snapshot.patients.find((item) => item.id === appt.patientId);
    return `<article class="card-rich appointment-card" data-appointment-id="${appt.id}"><h3>${escapeHtml(appt.serviceName)}</h3><p>${escapeHtml(patient?.firstName || 'Patient')} at ${escapeHtml(branch?.name || 'Branch')} · <span class="badge badge-${escapeHtml(appt.status)}">${escapeHtml(appt.status)}</span></p><small>${new Date(appt.startsAt).toLocaleString()}</small><div class="card-actions"><button type="button" class="secondary-action" data-edit-appointment="${appt.id}">Edit</button>${!['cancelled','completed','no_show'].includes(appt.status) ? `<button type="button" class="delete-btn" data-cancel-appointment="${appt.id}">Delete</button>` : ''}</div></article>`;
  }).join('');
});

document.addEventListener('click', async (event) => {
  const editAppointment = event.target.closest('[data-edit-appointment]');
  if (editAppointment) {
    const appointment = (snapshot.appointments || []).find((item) => item.id === editAppointment.dataset.editAppointment);
    if (!appointment) return;
    const serviceName = prompt('Service:', appointment.serviceName);
    if (serviceName === null) return;
    const startsAt = prompt('Appointment date/time (ISO format):', appointment.startsAt);
    if (startsAt === null) return;
    const response = await fetch(`/api/appointments/${appointment.id}`, { method: 'PATCH', headers: headers(), body: JSON.stringify({ serviceName: serviceName.trim(), startsAt }) });
    const body = await response.json().catch(() => ({}));
    if (!response.ok) { showErrorToast(body.error || 'Unable to update appointment.'); return; }
    showSuccessToast('Appointment updated.');
    await refresh();
    return;
  }
  const cancelAppointment = event.target.closest('[data-cancel-appointment]');
  if (cancelAppointment) {
    if (!confirm('Delete this appointment? It will be cancelled and kept in history.')) return;
    const response = await fetch(`/api/appointments/${cancelAppointment.dataset.cancelAppointment}/transition`, { method: 'POST', headers: headers(), body: JSON.stringify({ status: 'cancelled' }) });
    const body = await response.json().catch(() => ({}));
    if (!response.ok) { showErrorToast(body.error || 'Unable to cancel appointment.'); return; }
    showSuccessToast('Appointment cancelled.');
    await refresh();
  }
});

document.querySelector('#schedule-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  const data = Object.fromEntries(new FormData(event.target));
  await fetch('/api/doctor-schedules', {
    method: 'POST',
    headers: headers(),
    body: JSON.stringify({
      tenantId,
      branchId: data.branchId,
      doctorMemberId: data.doctorMemberId,
      weekday: Number(data.weekday),
      startsAt: data.startsAt,
      endsAt: data.endsAt,
      slotMinutes: Number(data.slotMinutes),
    }),
  });
  event.target.reset();
  await refresh();
});

document.querySelector('#encounter-form').addEventListener('submit', (event) => {
  event.preventDefault();
  return saveConsultation(event.target, false);
});

document.querySelector('#consult-complete-btn')?.addEventListener('click', () => {
  saveConsultation(document.querySelector('#encounter-form'), true);
});

document.querySelector('#consult-appointment-form')?.addEventListener('submit', async (e) => {
  e.preventDefault();
  const data = Object.fromEntries(new FormData(e.target).entries());
  const patientId = document.querySelector('#encounter-patient-ac .ac-hidden')?.value || '';
  if (!patientId) { showErrorToast('Select a patient before booking their next appointment.'); return; }
  const branchId = document.querySelector('#encounter-form [name=branchId]')?.value || '';
  const isDoctorRole = ['doctor','radiologist','therapist','lab_technician'].some((r) => currentRoles.includes(r));
  const doctorMemberId = isDoctorRole ? currentMemberId : (document.querySelector('#encounter-form [name=doctorMemberId]')?.value || undefined);
  if (!data.startsAt) { showErrorToast('Choose a date and time for the appointment.'); return; }
  const msg = document.querySelector('#consult-appointment-msg');
  const resp = await fetch('/api/appointments', { method: 'POST', headers: headers(), body: JSON.stringify({ tenantId, branchId, patientId, doctorMemberId, serviceName: data.serviceName || undefined, startsAt: new Date(data.startsAt).toISOString() }) });
  const body = await resp.json().catch(() => ({}));
  if (!resp.ok) { if (msg) msg.textContent = body.error || 'Could not book appointment.'; showErrorToast(body.error || 'Could not book appointment.'); return; }
  if (msg) msg.textContent = '';
  e.target.reset();
  showSuccessToast('Appointment booked.');
  await refresh();
  renderConsultAppointments(patientId);
});

function renderConsultAppointments(patientId) {
  const list = document.querySelector('#consult-appointment-list');
  if (!list) return;
  if (!patientId) { list.innerHTML = ''; return; }
  const upcoming = (snapshot.appointments || []).filter(a => a.patientId === patientId && !['cancelled','no_show'].includes(a.status)).sort((a, b) => new Date(a.startsAt) - new Date(b.startsAt));
  list.innerHTML = upcoming.length ? upcoming.map(a => {
    const branch = (snapshot.branches || []).find(b => b.id === a.branchId);
    const doctor = (snapshot.members || []).find(m => m.id === a.doctorMemberId);
    return `<article class="card-rich appointment-card"><h3>${escapeHtml(a.serviceName || 'Appointment')}</h3><p>${new Date(a.startsAt).toLocaleString()}${branch ? ' · ' + escapeHtml(branch.name) : ''}${doctor ? ' · ' + escapeHtml(doctor.displayName || doctor.email) : ''}</p><p class="card-meta"><span class="badge badge-${a.status}">${a.status}</span></p></article>`;
  }).join('') : '<p class="detail-empty">No upcoming appointments for this patient.</p>';
}

function renderPatientReferrals(patientId) {
  const list = document.querySelector('#patient-referral-history');
  if (!list) return;
  if (!patientId) { list.innerHTML = ''; list.hidden = true; return; }
  const refs = (snapshot.referrals || []).filter(r => r.patientId === patientId);
  list.hidden = !refs.length;
  list.innerHTML = refs.length ? refs.map(r => {
    const toDoc = (snapshot.members || []).find(m => m.id === r.toDoctorMemberId);
    const who = r.referralType === 'external_clinic' ? (r.externalClinicName || 'External clinic') : (r.toRole || 'Internal');
    const done = r.status === 'completed' ? ` — ✅ ${r.completionNote || 'done'}` : ` (${r.status})`;
    return `<article class="card-rich"><h3>Referral → ${escapeHtml(who)}</h3><p class="card-meta">${escapeHtml(r.reason || '')}${done}${toDoc ? ' · ' + escapeHtml(toDoc.displayName || toDoc.email) : ''}</p></article>`;
  }).join('') : '';
}

async function saveConsultation(form, complete) {
  const data = formDataWithAc(form);
  const patientId = String(data.patientId || '').trim();
  if (!patientId) {
    showErrorToast('Select a patient before starting the consultation.');
    document.querySelector('#encounter-patient-ac .ac-input')?.focus();
    return;
  }
  // Auto-assign doctor: if current user is a doctor/radiologist, use their member ID; otherwise use dropdown selection
  const isDoctorRole = ['doctor','radiologist','therapist','lab_technician'].some((r) => currentRoles.includes(r));
  const doctorMemberId = isDoctorRole ? currentMemberId : (data.doctorMemberId || undefined);
  const specialistPayload = buildSpecialistPayload();
  const result = await submitOrQueue(form, {
    entityType: 'encounter',
    endpoint: '/api/encounters',
    payload: {
      tenantId,
      branchId: data.branchId,
      patientId,
      appointmentId: data.appointmentId || undefined,
      doctorMemberId,
      reason: data.reason,
      diagnosis: data.diagnosis,
      clinicalNotes: [data.clinicalNotes, data.chartNotes ? `Chart notes: ${data.chartNotes}` : ''].filter(Boolean).join('\n\n'),
      vitals: { bloodPressure: data.bloodPressure || undefined, temperatureC: data.temperatureC ? Number(data.temperatureC) : undefined },
      specialistData: specialistPayload,
      treatmentPlan: consultationTreatmentItems.map((it) => ({ description: it.description, done: !!it.done })),
      discountNote: data.discountNote || undefined,
    },
  });
  if (result.ok) {
    const encounterId = result.body?.encounter?.id;
    let successMessage = complete ? 'Consultation marked complete.' : 'Consultation saved.';
    if (consultationRxItems.length && encounterId) {
      const rxResponse = await fetch('/api/prescriptions', { method: 'POST', headers: headers(), body: JSON.stringify({ tenantId, encounterId, patientId, notes: consultationRxItems.map((it) => it.instructions).filter(Boolean).join(' | ') || undefined, items: consultationRxItems }) });
      const rxBody = await rxResponse.json().catch(() => ({}));
      if (!rxResponse.ok) showErrorToast('Consultation saved, but the prescription could not be saved.');
      else {
        const issueResponse = await fetch(`/api/prescriptions/${rxBody.prescription?.id}/issue`, { method: 'POST', headers: headers(), body: '{}' });
        if (!issueResponse.ok) showErrorToast('Consultation saved, but the prescription could not be issued to Pharmacy.');
        else if (!complete) successMessage = `Consultation and ${consultationRxItems.length} prescription item${consultationRxItems.length === 1 ? '' : 's'} sent to Pharmacy.`;
      }
    }
    // Complete = sign the newly saved draft so it becomes read-only afterwards.
    if (complete && encounterId) {
      const signResp = await fetch(`/api/encounters/${encounterId}/sign`, { method: 'POST', headers: headers(), body: '{}' });
      if (signResp.ok) {
        if (activeQueueEntryId) { await fetch(`/api/queue/${activeQueueEntryId}/status`, { method: 'PATCH', headers: headers(), body: JSON.stringify({ status: 'completed', consultationId: encounterId }) }); activeQueueEntryId = ''; }
      } else {
        const sb = await signResp.json().catch(() => ({}));
        showErrorToast(sb.error || 'Consultation saved, but could not be marked complete.');
        successMessage = 'Consultation saved (complete signing failed).';
      }
    } else if (activeQueueEntryId && encounterId) {
      await fetch(`/api/queue/${activeQueueEntryId}/status`, { method: 'PATCH', headers: headers(), body: JSON.stringify({ status: 'in_progress', consultationId: encounterId }) });
    }
    consultationRxItems = [];
    renderConsultRxItems();
    consultationTreatmentItems = [];
    renderConsultTreatmentItems();
    clearConsultDraft();
    showSuccessToast(successMessage);
    const dn = document.querySelector('#encounter-form [name=discountNote]');
    if (dn) dn.value = '';
    renderPatientAutocomplete('encounter-patient-ac', 'patientId', patientId);
    renderEncounterHistory(patientId);
  }
  // Reset specialist chart after submission
  currentEncounterSpecialistData = {};
  currentEncounterSpecialistType = '';
  const diagramSelect = document.querySelector('#diagram-type');
  if (diagramSelect) { diagramSelect.value = ''; document.querySelector('#diagram-render-area').innerHTML = ''; }
}

document.querySelector('#prescription-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  const data = formDataWithAc(event.target);
  // Inventory-linked item is sent as inventoryItemId on the prescription item.
  const invItemId = document.querySelector('#prescription-inventory-item-id')?.value || undefined;
  const result = await submitOrQueue(event.target, {
    entityType: 'prescription',
    endpoint: '/api/prescriptions',
    payload: {
      tenantId,
      encounterId: data.encounterId || undefined,
      patientId: data.patientId || undefined,
      notes: data.instructions || undefined,
      items: [{ medication: data.medication, dosage: data.dosage, frequency: data.frequency, duration: data.duration, instructions: data.instructions, inventoryItemId: invItemId }],
    },
  });
  if (result && result.ok) {
    showSuccessToast('Prescription saved.');
    document.querySelector('#prescription-inv-picker').value = '';
    document.querySelector('#prescription-inv-results').hidden = true;
    document.querySelector('#prescription-inventory-item-id').value = '';
  }
});

// ── Prescription: pick an in-inventory item (auto-fills medication + links the item).
//    Free-text still works if the item is not in inventory (inventoryItemId stays empty).
document.querySelector('#prescription-inv-picker')?.addEventListener('input', async () => {
  const inp = document.querySelector('#prescription-inv-picker');
  const results = document.querySelector('#prescription-inv-results');
  const q = inp.value.trim().toLowerCase();
  if (!q) { results.hidden = true; results.innerHTML = ''; return; }
  if (_invItems.length === 0) {
    try {
      const d = await (await fetch('/api/inventory', { headers: headers() })).json();
      if (d.ok) _invItems = d.items || [];
    } catch (_) {}
  }
  const matches = _invItems.filter((item) => item.status === 'active' && (item.name || '').toLowerCase().includes(q)).slice(0, 8);
  results.innerHTML = matches.map((item) =>
    `<div class="prescription-inv-item" data-inv-id="${item.id}" data-inv-name="${escapeHtml(item.name)}" data-inv-stock="${item.currentStock}">${escapeHtml(item.name)} <small>· stock ${item.currentStock}${item.unit ? ' ' + escapeHtml(item.unit) : ''}</small></div>`
  ).join('');
  results.hidden = matches.length === 0;
});

document.querySelector('#prescription-inv-results')?.addEventListener('click', (e) => {
  const row = e.target.closest('.prescription-inv-item');
  if (!row) return;
  document.querySelector('#prescription-medication').value = row.dataset.invName;
  document.querySelector('#prescription-inventory-item-id').value = row.dataset.invId;
  document.querySelector('#prescription-inv-picker').value = row.dataset.invName;
  document.querySelector('#prescription-inv-results').innerHTML = '';
  document.querySelector('#prescription-inv-results').hidden = true;
});

document.querySelector('#consult-medication')?.addEventListener('input', async () => {
  const input = document.querySelector('#consult-medication');
  const results = document.querySelector('#consult-rx-results');
  const query = input.value.trim().toLowerCase();
  if (!query) { results.hidden = true; results.innerHTML = ''; return; }
  if (_invItems.length === 0) {
    try { const response = await fetch('/api/inventory', { headers: headers() }); const body = await response.json(); if (body.ok) _invItems = body.items || []; } catch (_) {}
  }
  const matches = _invItems.filter((item) => item.status === 'active' && (item.name || '').toLowerCase().includes(query)).slice(0, 8);
  results.innerHTML = matches.map((item) => `<div class="prescription-inv-item" data-consult-inv-id="${item.id}" data-consult-inv-name="${escapeHtml(item.name)}">${escapeHtml(item.name)} <small>· stock ${item.currentStock}${item.unit ? ' ' + escapeHtml(item.unit) : ''}</small></div>`).join('');
  results.hidden = matches.length === 0;
});
document.querySelector('#consult-rx-results')?.addEventListener('click', (event) => {
  const row = event.target.closest('[data-consult-inv-id]');
  if (!row) return;
  document.querySelector('#consult-medication').value = row.dataset.consultInvName;
  document.querySelector('#consult-inventory-item-id').value = row.dataset.consultInvId;
  document.querySelector('#consult-rx-results').hidden = true;
});

document.querySelector('#invoice-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  const data = formDataWithAc(event.target);
  // Calculate HMO coverage
  let hmoCoverageKobo = 0;
  const hmoSel = document.querySelector('#invoice-hmo-select');
  const hmoOpt = hmoSel.options[hmoSel.selectedIndex];
  if (hmoOpt && hmoOpt.value) {
    const total = Number(data.unitPrice) * Number(data.quantity);
    hmoCoverageKobo = hmoOpt.dataset.type === 'percentage'
      ? Math.round(total * Number(hmoOpt.dataset.value) / 100)
      : Number(hmoOpt.dataset.value);
  }
  // Calculate discount
  const discType = document.querySelector('#discount-type')?.value || 'fixed';
  const discVal = Number(document.querySelector('#discount-value')?.value || 0);
  const subtotal = Number(data.unitPrice) * Number(data.quantity);
  let discountKobo = discType === 'percentage' ? Math.round(subtotal * discVal / 100) : discVal;
  if (discountKobo > subtotal) discountKobo = subtotal;
  await submitOrQueue(event.target, {
    entityType: 'invoice',
    endpoint: '/api/invoices',
    payload: {
      tenantId,
      branchId: data.branchId,
      patientId: data.patientId,
      appointmentId: data.appointmentId || undefined,
      encounterId: data.encounterId || undefined,
      discountKobo,
      hmoInsuranceId: hmoOpt?.value || undefined,
      hmoCoverageKobo,
      lines: [{ description: data.description, quantity: Number(data.quantity), unitPriceKobo: Number(data.unitPrice), inventoryItemId: document.querySelector('#inv-desc')?.dataset?.inventoryItemId || undefined }],
    },
  });
});

document.querySelector('#document-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  const form = event.target;
  const data = formDataWithAc(form);
  const fileInput = form.querySelector('[name="file"]');
  let fileUrl = data.fileUrl || undefined;
  // Upload file first if selected
  if (fileInput?.files?.[0]) {
    const fd = new FormData();
    fd.append('file', fileInput.files[0]);
    const resp = await fetch('/api/upload', { method: 'POST', body: fd });
    const body = await resp.json();
    if (body.ok) fileUrl = body.url;
    else { alert('Upload failed: ' + (body.error || 'unknown')); return; }
  }
  await submitOrQueue(form, {
    entityType: 'patientDocument',
    endpoint: '/api/patient-documents',
    payload: {
      tenantId,
      patientId: data.patientId,
      encounterId: data.encounterId || undefined,
      title: data.title,
      documentType: data.documentType,
      fileUrl,
      notes: data.notes,
    },
  });
});

document.querySelector('#patient-invite-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  const data = formDataWithAc(event.target);
  const response = await fetch('/api/patient-auth/invite', {
    method: 'POST',
    headers: headers(),
    body: JSON.stringify({ tenantId, patientId: data.patientId, email: data.email }),
  });
  const body = await response.json();
  document.querySelector('#activation-token').textContent = body.activationToken
    ? `Dev activation token: ${body.activationToken}`
    : (body.error || '');
  await refresh();
});

document.querySelector('#bulk-invite-btn')?.addEventListener('click', async () => {
  const patients = snapshot?.patients || [];
  const withEmail = patients.filter(p => p.email && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(p.email));
  const alreadyInvited = (snapshot?.patientAccounts || []).filter(a => a.status === 'invited').map(a => a.email);
  const toInvite = withEmail.filter(p => !alreadyInvited.includes(p.email));
  
  if (toInvite.length === 0) {
    document.querySelector('#bulk-invite-result').textContent = 'No patients with valid email to invite.';
    return;
  }
  
  const btn = document.querySelector('#bulk-invite-btn');
  btn.disabled = true;
  btn.textContent = `Inviting ${toInvite.length} patients...`;
  
  try {
    const res = await fetch('/api/patient-auth/bulk-invite', {
      method: 'POST',
      headers: headers(),
      body: JSON.stringify({ tenantId, patientIds: toInvite.map(p => p.id) }),
    });
    const data = await res.json();
    if (data.ok) {
      document.querySelector('#bulk-invite-result').textContent = 
        `✅ ${data.summary.invited} invited, ${data.summary.skipped} skipped`;
      await refresh();
    } else {
      document.querySelector('#bulk-invite-result').textContent = `❌ ${data.error || 'Failed'}`;
    }
  } catch (e) {
    document.querySelector('#bulk-invite-result').textContent = `❌ ${e.message}`;
  }
  btn.disabled = false;
  btn.textContent = 'Bulk invite patients with email';
});

document.querySelector('#notification-filter').addEventListener('submit', async (event) => {
  event.preventDefault();
  const data = Object.fromEntries(new FormData(event.target));
  const params = new URLSearchParams();
  if (data.status) params.set('status', data.status);
  if (data.type) params.set('type', data.type);
  const response = await fetch(`/api/notifications?${params.toString()}`, { headers: headers() });
  const body = await response.json();
  notifications = body.notifications || [];
  render();
});

document.querySelector('#notification-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  const data = Object.fromEntries(new FormData(event.target));
  await fetch('/api/notifications', {
    method: 'POST',
    headers: headers(),
    body: JSON.stringify({
      channel: data.channel,
      type: data.type,
      recipient: data.recipient,
      subject: data.subject || undefined,
      body: data.body,
    }),
  });
  event.target.reset();
  await refresh();
});

document.querySelector('#audit-filter').addEventListener('submit', async (event) => {
  event.preventDefault();
  const data = Object.fromEntries(new FormData(event.target));
  const params = new URLSearchParams();
  if (data.action) params.set('action', data.action);
  if (data.objectType) params.set('objectType', data.objectType);
  const response = await fetch(`/api/audit-logs?${params.toString()}`, { headers: headers() });
  const body = await response.json();
  auditLogs = body.auditLogs || [];
  render();
});

document.addEventListener('click', async (event) => {
  const openTabButton = event.target.closest('[data-open-tab]');
  if (openTabButton) {
    document.querySelector(`.sidebar-item[data-tab="${openTabButton.dataset.openTab}"]`)?.click();
    return;
  }
  const doctorQueueClaim = event.target.closest('[data-doctor-queue-claim]');
  if (doctorQueueClaim) {
    const response = await fetch(`/api/queue/${doctorQueueClaim.dataset.doctorQueueClaim}/claim`, { method: 'POST', headers: headers(), body: '{}' });
    const body = await response.json().catch(() => ({}));
    if (!response.ok) { showErrorToast(body.error || 'Unable to claim this patient.'); return; }
    showSuccessToast('Patient claimed. Open Consultations to start the visit.');
    await loadWaitingQueue();
    const encounterBranch = document.querySelector('#encounter-form [name="branchId"]');
    if (encounterBranch && body.queueEntry?.branchId) encounterBranch.value = body.queueEntry.branchId;
    document.querySelector('.sidebar-item[data-tab="encounters"]')?.click();
    activeQueueEntryId = body.queueEntry?.id || doctorQueueClaim.dataset.doctorQueueClaim || '';
    activeQueueServiceId = body.queueEntry?.serviceId || body.queueEntry?.serviceIds?.[0] || '';
    if (body.queueEntry?.patientId) {
      renderPatientAutocomplete('encounter-patient-ac', 'patientId', body.queueEntry.patientId);
      renderEncounterHistory(body.queueEntry.patientId);
      refreshEncounterContext();
      clearConsultDraft(); // Claiming a new patient starts a fresh consultation draft
    }
    return;
  }
  const chargeRxBtn = event.target.closest('[data-charge-rx]');
  if (chargeRxBtn) { chargePrescription(chargeRxBtn.dataset.chargeRx); return; }
  const signBtn = event.target.closest('[data-sign]');
  const issueBtn = event.target.closest('[data-issue]');
  const issueInvoiceBtn = event.target.closest('[data-issue-invoice]');
  const signId = signBtn?.dataset?.sign;
  const issueId = issueBtn?.dataset?.issue;
  const issueInvoiceId = issueInvoiceBtn?.dataset?.issueInvoice;
  const payId = event.target.dataset?.pay;
  const hmoId = event.target.dataset?.hmoInvoice;
  const sentId = event.target.dataset?.notifSent;
  const failedId = event.target.dataset?.notifFailed;
  const cancelId = event.target.dataset?.notifCancel;
  const dryId = event.target.dataset?.dryRun;
  const resendId = event.target.dataset?.resend;
  const disableId = event.target.dataset?.disableAccount;
  const billingErr = document.querySelector('#billing-error');
  if (signId) {
    const response = await fetch(`/api/encounters/${signId}/sign`, { method: 'POST', headers: headers(), body: '{}' });
    const body = await response.json().catch(() => ({}));
    if (!response.ok) showErrorToast(body.error || 'Unable to complete consultation.');
    else {
      let queueSynced = Boolean(body.queueEntry);
      if (!queueSynced && activeQueueEntryId) {
        const queueResponse = await fetch(`/api/queue/${activeQueueEntryId}/status`, { method: 'PATCH', headers: headers(), body: JSON.stringify({ status: 'completed', consultationId: signId }) });
        queueSynced = queueResponse.ok;
      }
      if (queueSynced) showSuccessToast('Consultation marked complete.');
      else showErrorToast('Consultation marked complete, but the waiting-queue entry could not be completed.');
      activeQueueEntryId = '';
      await refresh();
    }
  }
  if (issueId) await fetch(`/api/prescriptions/${issueId}/issue`, { method: 'POST', headers: headers(), body: '{}' });
  if (issueInvoiceId) {
    const resp = await fetch(`/api/invoices/${issueInvoiceId}/issue`, { method: 'POST', headers: headers(), body: '{}' });
    const body = await resp.json();
    if (billingErr) billingErr.textContent = resp.ok ? '✅ Invoice issued' : (body.error || 'Failed');
    if (resp.ok) await refresh();
  }
  if (payId) {
    const invoice = (snapshot.invoices || []).find(i => i.id === payId);
    if (!invoice) return;
    document.querySelector('#pay-modal-invoice').textContent = `Invoice: ${invoice.invoiceNumber} · Balance: ₦${((invoice.balanceKobo || invoice.totalKobo - invoice.amountPaidKobo)).toLocaleString()}`;
    document.querySelector('#pay-modal-amount').value = 0;
    document.querySelector('#pay-modal').hidden = false;
    document.querySelector('#pay-modal').dataset.invoiceId = payId;
    // Force overlay styling inline
    const pm = document.querySelector('#pay-modal');
    pm.style.cssText = 'position:fixed!important;top:0!important;left:0!important;right:0!important;bottom:0!important;background:rgba(0,0,0,0.7)!important;z-index:99999!important;display:flex!important;align-items:center!important;justify-content:center!important';
    pm.querySelector('.modal-card').style.cssText = 'background:#fff!important;border-radius:12px;padding:24px;min-width:340px;max-width:90vw;box-shadow:0 8px 40px rgba(0,0,0,0.2);position:relative;z-index:100000';
  }
  if (hmoId) {
    // Find the invoice to get patientId
    const invoice = (snapshot.invoices || []).find(i => i.id === hmoId);
    if (!invoice) return;
    // Load patient HMOs
    try {
      const resp = await fetch(`/api/hmo?patientId=${invoice.patientId}`, { headers: headers() });
      const body = await resp.json();
      const sel = document.querySelector('#hmo-modal-select');
      sel.innerHTML = '<option value="">Select HMO</option>' + (body.insurances || []).filter(h => h.active).map(h =>
        `<option value="${h.id}" data-type="${h.coverageType}" data-value="${h.coverageValue}">${h.hmoName} (${h.coverageType === 'percentage' ? h.coverageValue + '%' : '₦' + Number(h.coverageValue).toLocaleString()})</option>`
      ).join('');
    } catch {}
    document.querySelector('#hmo-modal-invoice').textContent = `Invoice: ${invoice.invoiceNumber} · Balance: ₦${((invoice.balanceKobo || invoice.totalKobo - invoice.amountPaidKobo)).toLocaleString()}`;
    document.querySelector('#hmo-modal-amount').value = 0;
    document.querySelector('#hmo-modal').hidden = false;
    document.querySelector('#hmo-modal').dataset.invoiceId = hmoId;
    // Force overlay styling inline
    const hm = document.querySelector('#hmo-modal');
    hm.style.cssText = 'position:fixed!important;top:0!important;left:0!important;right:0!important;bottom:0!important;background:rgba(0,0,0,0.7)!important;z-index:99999!important;display:flex!important;align-items:center!important;justify-content:center!important';
    hm.querySelector('.modal-card').style.cssText = 'background:#fff!important;border-radius:12px;padding:24px;min-width:340px;max-width:90vw;box-shadow:0 8px 40px rgba(0,0,0,0.2);position:relative;z-index:100000';
  }
  if (sentId) await fetch(`/api/notifications/${sentId}/mark-sent`, { method: 'POST', headers: headers(), body: '{}' });
  if (failedId) await fetch(`/api/notifications/${failedId}/mark-failed`, { method: 'POST', headers: headers(), body: JSON.stringify({ error: 'manual fail' }) });
  if (cancelId) await fetch(`/api/notifications/${cancelId}/cancel`, { method: 'POST', headers: headers(), body: '{}' });
  if (dryId) await fetch(`/api/notifications/${dryId}/send-dry-run`, { method: 'POST', headers: headers(), body: '{}' });
  if (resendId) {
    const response = await fetch(`/api/patient-auth/${resendId}/resend-invite`, { method: 'POST', headers: headers(), body: '{}' });
    const body = await response.json();
    document.querySelector('#activation-token').textContent = body.activationToken ? `Dev activation token: ${body.activationToken}` : (body.error || '');
  }
  if (disableId) await fetch(`/api/patient-auth/${disableId}/disable`, { method: 'POST', headers: headers(), body: '{}' });
  if (signId || issueId || issueInvoiceId || payId || sentId || failedId || cancelId || dryId || resendId || disableId) await refresh();
});

/* ── Patient import helpers ── */
function csvEscape(value) {
  const text = String(value ?? '');
  return /[",\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

function parseCsvText(content) {
  const rows = [];
  let cell = '';
  let row = [];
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
  const headers = rows.shift() || [];
  return rows.map((values) => Object.fromEntries(headers.map((header, idx) => [header, values[idx] || ''])));
}

function readFileAsArrayBuffer(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = () => reject(reader.error);
    reader.readAsArrayBuffer(file);
  });
}

function readFileAsText(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result || ''));
    reader.onerror = () => reject(reader.error);
    reader.readAsText(file);
  });
}

function bestImportHeader(field) {
  const aliases = {
    clinicPatientId: ['Existing Patient ID', 'Patient ID', 'Clinic Patient ID', 'Hospital Number', 'File Number', 'Card Number'],
    firstName: ['First Name', 'Firstname', 'Given Name', 'Name'],
    lastName: ['Last Name', 'Surname', 'Family Name'],
    phone: ['Phone', 'Phone Number', 'Mobile', 'Telephone'],
    email: ['Email', 'Email Address'],
    altPhone: ['Alternate Phone', 'Alt Phone', 'Other Phone'],
    dob: ['Date of Birth', 'DOB', 'Birth Date'],
    gender: ['Gender', 'Sex'],
    bloodGroup: ['Blood Group', 'Blood Type'],
    address: ['Address', 'Home Address'],
    city: ['City', 'Town'],
    state: ['State'],
    medicalHistory: ['Medical History', 'History', 'Allergies', 'Notes'],
  };
  return (aliases[field] || []).find((name) => patientImportHeaders.includes(name)) || '';
}

function renderPatientImportMapper() {
  const wrap = document.querySelector('#patient-import-mapping');
  const preview = document.querySelector('#patient-import-preview');
  if (!wrap) return;
  if (!patientImportRows.length) {
    wrap.hidden = true;
    preview.innerHTML = '';
    return;
  }
  wrap.hidden = false;
  const optionHtml = (selected) => `<option value="">Do not import</option>` + patientImportHeaders.map((header) => `<option value="${escapeHtml(header)}" ${header === selected ? 'selected' : ''}>${escapeHtml(header)}</option>`).join('');
  wrap.innerHTML = `
    <h4>Map your file columns</h4>
    <div class="mapping-grid">
      ${PATIENT_IMPORT_FIELDS.map(([field, label]) => `<label><span>${label}</span><select data-import-field="${field}">${optionHtml(bestImportHeader(field))}</select></label>`).join('')}
    </div>
    <button type="button" id="run-patient-import">Import ${patientImportRows.length} rows</button>`;
  const sampleRows = patientImportRows.slice(0, 5);
  preview.innerHTML = `<h4>Preview first ${sampleRows.length} rows</h4><div class="table-scroll"><table class="data-table"><thead><tr>${patientImportHeaders.map((h) => `<th>${escapeHtml(h)}</th>`).join('')}</tr></thead><tbody>${sampleRows.map((row) => `<tr>${patientImportHeaders.map((h) => `<td>${escapeHtml(row[h] || '')}</td>`).join('')}</tr>`).join('')}</tbody></table></div>`;
  /* Populate branch dropdown */
  const branchSelect = document.querySelector('#patient-import-branch');
  if (branchSelect && snapshot) {
    const currentVal = branchSelect.value;
    branchSelect.innerHTML = '<option value="">No branch (unassigned)</option>' +
      (snapshot.branches || []).map((b) => `<option value="${b.id}" ${b.id === currentVal ? 'selected' : ''}>${b.name}</option>`).join('');
  }
}

async function parsePatientImportFile(file) {
  const lower = file.name.toLowerCase();
  if (lower.endsWith('.csv')) {
    patientImportRows = parseCsvText(await readFileAsText(file));
  } else if (lower.endsWith('.xlsx') || lower.endsWith('.xls')) {
    if (!window.XLSX) throw new Error('Excel parser is still loading. Please retry in a moment or upload CSV.');
    const workbook = window.XLSX.read(await readFileAsArrayBuffer(file), { type: 'array' });
    const sheet = workbook.Sheets[workbook.SheetNames[0]];
    patientImportRows = window.XLSX.utils.sheet_to_json(sheet, { defval: '' });
  } else {
    throw new Error('Please upload a CSV or Excel file.');
  }
  patientImportHeaders = Object.keys(patientImportRows[0] || {});
  renderPatientImportMapper();
}

document.querySelector('#download-patient-template')?.addEventListener('click', () => {
  const sample = [
    PATIENT_TEMPLATE_HEADERS,
    ['CELON-001','Ada','Okafor','08011111111','ada@example.com','08099999999','1988-04-21','female','O+','12 Admiralty Way','Lekki','Lagos','No known allergies'],
    ['CELON-002','Bola','Tunde','08022222222','bola@example.com','','1991-09-13','male','A+','Allen Avenue','Ikeja','Lagos','Hypertension'],
  ].map((row) => row.map(csvEscape).join(',')).join('\n');
  const blob = new Blob([sample], { type: 'text/csv;charset=utf-8' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = 'fidean-clinic-patient-import-template.csv';
  a.click();
  URL.revokeObjectURL(a.href);
});

document.querySelector('#download-patient-xlsx-template')?.addEventListener('click', () => {
  const result = document.querySelector('#patient-import-result');
  if (!window.XLSX) {
    result.textContent = 'Excel template tool is still loading. Use CSV now or retry in a moment.';
    return;
  }
  const rows = [
    Object.fromEntries(PATIENT_TEMPLATE_HEADERS.map((h) => [h, ''])),
    { 'Existing Patient ID': 'CELON-001', 'First Name': 'Ada', 'Last Name': 'Okafor', Phone: '08011111111', Email: 'ada@example.com', 'Alternate Phone': '08099999999', 'Date of Birth': '1988-04-21', Gender: 'female', 'Blood Group': 'O+', Address: '12 Admiralty Way', City: 'Lekki', State: 'Lagos', 'Medical History': 'No known allergies' },
    { 'Existing Patient ID': 'CELON-002', 'First Name': 'Bola', 'Last Name': 'Tunde', Phone: '08022222222', Email: 'bola@example.com', 'Date of Birth': '1991-09-13', Gender: 'male', 'Blood Group': 'A+', Address: 'Allen Avenue', City: 'Ikeja', State: 'Lagos', 'Medical History': 'Hypertension' },
  ];
  const sheet = window.XLSX.utils.json_to_sheet(rows, { header: PATIENT_TEMPLATE_HEADERS });
  const book = window.XLSX.utils.book_new();
  window.XLSX.utils.book_append_sheet(book, sheet, 'Patients');
  window.XLSX.writeFile(book, 'fidean-clinic-patient-import-template.xlsx');
});

document.querySelector('#patient-import-file')?.addEventListener('change', async (event) => {
  const result = document.querySelector('#patient-import-result');
  try {
    result.textContent = 'Reading file...';
    const file = event.target.files?.[0];
    if (!file) return;
    await parsePatientImportFile(file);
    result.textContent = `Loaded ${patientImportRows.length} rows. Confirm mapping, then import.`;
  } catch (error) {
    result.textContent = error.message || 'Could not read import file.';
  }
});

/* ── Patient search filtering ── */
document.querySelector('#patient-search-input')?.addEventListener('input', () => {
  if (!snapshot) return;
  const q = document.querySelector('#patient-search-input').value.toLowerCase().trim();
  const list = document.querySelector('#patient-list');
  if (!q) {
    render();
    return;
  }
  list.querySelectorAll('article').forEach(a => {
    const text = a.textContent.toLowerCase();
    a.style.display = text.includes(q) ? '' : 'none';
  });
});

/* ── Patient branch filter (list-only update, no full re-render) ── */
document.querySelector('#patient-branch-filter')?.addEventListener('change', () => {
  if (!snapshot || !document.querySelector('#patient-list')) return;
  const filter = document.querySelector('#patient-branch-filter').value;
  const filtered = filter ? snapshot.patients.filter((p) => p.branchId === filter) : snapshot.patients;
  const esc = (s) => { if (s == null) return ''; return String(s).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;'); };
  document.querySelector('#patient-list').innerHTML = filtered.map((patient) => {
    const branchName = snapshot.branches.find((b) => b.id === patient.branchId)?.name || '';
    return `<article class="card-rich card-clickable" data-patient-id="${patient.id}"><h3>${esc(patient.firstName)} ${esc(patient.lastName)}</h3><p class="card-meta">${patient.clinicPatientId ? 'Clinic ID: ' + esc(patient.clinicPatientId) + ' &middot; ' : ''}${patient.patientCode} &middot; ${esc(patient.phone)}${branchName ? ' <span class="badge badge-active">' + esc(branchName) + '</span>' : ''}</p><div class="card-details">${patient.email ? '<span>&#9993; ' + esc(patient.email) + '</span>' : ''}${patient.dob ? '<span>&#128197; DOB: ' + new Date(patient.dob).toLocaleDateString() + '</span>' : ''}${patient.gender ? '<span>&#9906; ' + esc(patient.gender) + '</span>' : ''}${patient.bloodGroup ? '<span>&#129656; ' + esc(patient.bloodGroup) + '</span>' : ''}${patient.address ? '<span>&#128205; ' + esc(patient.address) + (patient.city ? ', ' + esc(patient.city) : '') + (patient.state ? ', ' + esc(patient.state) : '') + '</span>' : ''}${patient.medicalHistory ? '<small class="card-note">&#128203; ' + esc(patient.medicalHistory.substring(0,80)) + '</small>' : ''}</div></article>`;
  }).join('');
});

/* ── Patient detail view ── */
function renderPatientDetail(patientId) {
  const patient = (snapshot.patients || []).find(p => p.id === patientId);
  if (!patient) return;
  currentPatientId = patientId;
  const pt = document.querySelector('#patients');
  pt.querySelector('.patient-search').hidden = true;
  pt.querySelector('#patient-list').hidden = true;
  const detail = pt.querySelector('#patient-detail');
  detail.hidden = false;

  const header = pt.querySelector('#patient-detail-header');
  header.innerHTML = `<h2>${patient.firstName} ${patient.lastName || ''}</h2>
    <p>${patient.clinicPatientId ? 'Clinic ID: ' + patient.clinicPatientId + ' · ' : ''}${patient.patientCode} · ${patient.phone}${patient.email ? ' · ' + patient.email : ''}</p>`;

  renderPatientSubTab('info', patient);
}

function renderPatientSubTab(subtab, patient) {
  const body = document.querySelector('#patient-detail-body');
  const tabs = document.querySelectorAll('.detail-tab');
  tabs.forEach(t => t.classList.toggle('active', t.dataset.subtab === subtab));

  if (subtab === 'info') {
    body.innerHTML = `<div class="detail-grid">
      <div class="detail-field"><label>Clinic Patient ID</label><input name="clinicPatientId" value="${escapeHtml(patient.clinicPatientId || '')}" /></div>
      <div class="detail-field"><label>System Patient Code</label><span>${escapeHtml(patient.patientCode)}</span></div>
      <div class="detail-field"><label>First Name</label><input name="firstName" value="${escapeHtml(patient.firstName)}" /></div>
      <div class="detail-field"><label>Last Name</label><input name="lastName" value="${escapeHtml(patient.lastName || '')}" /></div>
      <div class="detail-field"><label>Email</label><input name="email" type="email" value="${escapeHtml(patient.email || '')}" /></div>
      <div class="detail-field"><label>Phone</label><input name="phone" value="${escapeHtml(patient.phone)}" /></div>
      <div class="detail-field"><label>Alt Phone</label><input name="altPhone" value="${escapeHtml(patient.altPhone || '')}" /></div>
      <div class="detail-field"><label>Date of Birth</label><input name="dob" type="date" value="${patient.dob ? patient.dob.slice(0,10) : ''}" /></div>
      <div class="detail-field"><label>Gender</label><select name="gender"><option value="">Select</option><option value="male" ${patient.gender === 'male' ? 'selected' : ''}>Male</option><option value="female" ${patient.gender === 'female' ? 'selected' : ''}>Female</option></select></div>
      <div class="detail-field"><label>Blood Group</label><select name="bloodGroup"><option value="">Select</option>${['A+','A-','B+','B-','AB+','AB-','O+','O-'].map(g => `<option value="${g}" ${patient.bloodGroup === g ? 'selected' : ''}>${g}</option>`).join('')}</select></div>
      <div class="detail-field"><label>Address</label><input name="address" value="${escapeHtml(patient.address || '')}" /></div>
      <div class="detail-field"><label>City</label><input name="city" value="${escapeHtml(patient.city || '')}" /></div>
      <div class="detail-field"><label>State</label><input name="state" value="${escapeHtml(patient.state || '')}" /></div>
      <div class="detail-field full"><label>Medical History</label><textarea name="medicalHistory">${escapeHtml(patient.medicalHistory || '')}</textarea></div>
    </div>
    <div class="detail-edit-actions">
      <button class="detail-save-btn" data-save-patient="${patient.id}">Save changes</button>
      <button class="detail-cancel-btn" data-back-to-patients="1">Back</button>
    </div>`;
    return;
  }

  if (subtab === 'hmo') {
    body.innerHTML = `<h3>Insurance (HMO)</h3>
    <form id="hmo-form" class="form" style="margin-bottom:16px">
      <input name="patientId" type="hidden" value="${patient.id}" />
      <input name="hmoName" placeholder="HMO name (e.g. NHIS, AXA)" required />
      <input name="hmoNumber" placeholder="HMO number / ID" />
      <select name="coverageType">
        <option value="percentage">Percentage coverage</option>
        <option value="fixed">Fixed amount (₦)</option>
      </select>
      <input name="coverageValue" type="number" placeholder="Coverage value (e.g. 80 for 80%)" min="0" required />
      <button type="submit">Add HMO</button>
    </form>
    <div id="hmo-list"></div>`;
    loadHmoList(patient.id);
    return;
  }

  let items = [];
  const filterPatient = subtab === 'encounters' ? (snapshot.encounters || []).filter(e => e.patientId === patient.id) :
    subtab === 'prescriptions' ? (snapshot.prescriptions || []).filter(p => p.patientId === patient.id) :
    subtab === 'invoices' ? (snapshot.invoices || []).filter(i => i.patientId === patient.id) :
    (snapshot.patientDocuments || []).filter(d => d.patientId === patient.id);

  if (items.length === 0 && filterPatient.length > 0) items = filterPatient;
  else if (items.length === 0) items = [{ empty: true }];

  if (subtab === 'encounters') {
    body.innerHTML = items.length === 0 || items[0]?.empty
      ? '<p class="detail-empty">No consultations for this patient.</p>'
      : '<div class="detail-sub-list">' + items.map(e =>
        `<div class="detail-sub-item"><h4>${e.reason || 'Consultation'}</h4><p>${e.status === 'signed' ? 'signed' : 'unsigned'}${e.diagnosis ? ' · ' + e.diagnosis : ''}</p><small>${new Date(e.createdAt).toLocaleString()}</small></div>`
      ).join('') + '</div>';
  } else if (subtab === 'prescriptions') {
    body.innerHTML = items.length === 0 || items[0]?.empty
      ? '<p class="detail-empty">No prescriptions for this patient.</p>'
      : '<div class="detail-sub-list">' + items.map(p =>
        `<div class="detail-sub-item"><h4>${p.items?.[0]?.medication || 'Prescription'}</h4><p>${p.status}${p.items?.[0]?.dosage ? ' · ' + p.items[0].dosage : ''}</p><small>${new Date(p.createdAt).toLocaleString()}</small></div>`
      ).join('') + '</div>';
  } else if (subtab === 'invoices') {
    body.innerHTML = items.length === 0 || items[0]?.empty
      ? '<p class="detail-empty">No invoices for this patient.</p>'
      : '<div class="detail-sub-list">' + items.map(i =>
        `<div class="detail-sub-item"><h4>${i.invoiceNumber}</h4><p>₦${i.totalKobo.toLocaleString()} · ${i.status}</p><small>${new Date(i.createdAt).toLocaleString()}</small></div>`
      ).join('') + '</div>';
  } else if (subtab === 'documents') {
    body.innerHTML = items.length === 0 || items[0]?.empty
      ? '<p class="detail-empty">No documents for this patient.</p>'
      : '<div class="detail-sub-list">' + items.map(d =>
        `<div class="detail-sub-item"><h4>${d.title}</h4><p>${d.documentType}${d.fileUrl ? ' · <a href="' + escapeHtml(d.fileUrl) + '" target="_blank">View</a>' : ''}</p><small>${new Date(d.createdAt).toLocaleString()}</small></div>`
      ).join('') + '</div>';
  }
}

function escapeHtml(s) {
  if (!s) return '';
  return String(s).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;');
}
function esc(s) { return escapeHtml(s); }

/* ── Staff detail view ── */
function renderStaffDetail(memberId) {
  const member = (snapshot.members || []).find(m => m.id === memberId);
  if (!member) return;
  const st = document.querySelector('#staff');
  st.querySelector('#member-form').hidden = true;
  st.querySelector('#member-list').hidden = true;
  const detail = st.querySelector('#staff-detail');
  detail.hidden = false;

  const header = st.querySelector('#staff-detail-header');
  header.innerHTML = `<h2>${member.displayName || member.email}</h2>
    <p>${member.role}${member.email ? ' · ' + member.email : ''}</p>`;

  const body = st.querySelector('#staff-detail-body');
  body.innerHTML = `<div class="detail-grid">
    <div class="detail-field"><label>Email</label><span>${escapeHtml(member.email)}</span></div>
    <div class="detail-field"><label>Display Name</label><span>${escapeHtml(member.displayName || '—')}</span></div>
    <div class="detail-field"><label>Role</label><span>${member.role}</span></div>
    <div class="detail-field"><label>Status</label><span>${member.status}</span></div>
    <div class="detail-field"><label>Phone</label><span>${escapeHtml(member.phone || '—')}</span></div>
    <div class="detail-field"><label>Specialization</label><span>${member.specialization ? escapeHtml(member.specialization) : '—'}</span></div>
    <div class="detail-field"><label>Qualifications</label><span>${escapeHtml(member.qualifications || '—')}</span></div>
    <div class="detail-field"><label>License Number</label><span>${escapeHtml(member.licenseNumber || '—')}</span></div>
    <div class="detail-field"><label>Branch IDs</label><span>${(member.branchIds || []).join(', ') || '—'}</span></div>
  </div>
  <div class="detail-edit-actions">
    <button class="detail-cancel-btn" data-back-to-staff="1">Back to staff list</button>
  </div>`;
}

window.deleteMember = function(id) {
  fetch('/api/staff/' + id + '/delete', { method: 'POST', headers: headers(), body: '{}' }).then(r => r.json()).then(d => { if (d.ok) refresh(); else alert(d.error); });
};
window.editMember = function(id) {
  var member = (snapshot.members || []).find(function(m) { return m.id === id; });
  if (!member) return;
  var form = document.querySelector('#member-form');
  var emailEl = form.querySelector('[name="email"]');
  if (emailEl) emailEl.value = member.email || '';
  var nameEl = form.querySelector('[name="displayName"]');
  if (nameEl) nameEl.value = member.displayName || '';
  var phoneEl = form.querySelector('[name="phone"]');
  if (phoneEl) phoneEl.value = member.phone || '';
  var roleEl = form.querySelector('[name="role"]');
  if (roleEl) roleEl.value = member.role || '';
  var specEl = form.querySelector('[name="specialization"]');
  if (specEl) specEl.value = member.specialization || '';
  var qualificationsEl = form.querySelector('[name="qualifications"]');
  if (qualificationsEl) qualificationsEl.value = member.qualifications || '';
  var licenseEl = form.querySelector('[name="licenseNumber"]');
  if (licenseEl) licenseEl.value = member.licenseNumber || '';
  var tagEl = form.querySelector('[name="specialistTag"]');
  if (tagEl) tagEl.value = member.specialistTag || '';
  var addSel = form.querySelector('[name="additionalRoles"]');
  if (addSel) {
    var extras = member.additionalRoles || [];
    Array.prototype.forEach.call(addSel.options, function (op) { op.selected = extras.includes(op.value); });
  }
  form.dataset.editId = member.id;
  var btn = form.querySelector('#staff-submit-btn');
  if (btn) btn.textContent = 'Update Staff';
  form.querySelector('#staff-pw-hint').textContent = 'Fill to change password, leave blank to keep current';
  document.querySelector('#staff-reset-pw').style.display = '';
  document.querySelector('#staff-reset-pw').dataset.resetId = member.id;
  form.scrollIntoView({ behavior: 'smooth' });
};

// Reset password handler
document.querySelector('#staff-reset-pw')?.addEventListener('click', async function() {
  var id = this.dataset.resetId;
  if (!id || !confirm('Reset password for this staff? A new temporary password will be set.')) return;
  var pw = prompt('Enter new temporary password (min 8 chars):', 'temp1234');
  if (!pw || pw.length < 8) { alert('Password must be at least 8 characters'); return; }
  const response = await fetch('/api/staff/' + id + '/update', { method: 'POST', headers: headers(), body: JSON.stringify({ password: pw }) });
  const result = await response.json().catch(() => ({}));
  if (!response.ok || !result.ok) { alert('❌ Password reset failed: ' + (result.error || 'Unknown error')); return; }
  alert('Password reset successfully');
  document.querySelector('#member-form').reset();
  document.querySelector('#staff-submit-btn').textContent = 'Create Staff';
  document.querySelector('#staff-reset-pw').style.display = 'none';
  document.querySelector('#staff-pw-hint').textContent = 'Leave blank to send invite email instead';
  delete document.querySelector('#member-form').dataset.editId;
});

/* ── Detail click handlers ── */
document.addEventListener('click', async (e) => {
  const runImport = e.target.closest('#run-patient-import');
  if (runImport) {
    const result = document.querySelector('#patient-import-result');
    const mapping = {};
    document.querySelectorAll('[data-import-field]').forEach((select) => {
      if (select.value) mapping[select.dataset.importField] = select.value;
    });
    if (!mapping.firstName || !mapping.phone) {
      result.textContent = 'Map First Name and Phone before importing.';
      return;
    }
    const branchId = document.querySelector('#patient-import-branch')?.value;
    if (!branchId) {
      result.textContent = 'Select a Target branch before importing.';
      return;
    }
    runImport.disabled = true;
    result.textContent = 'Importing patients...';
    try {
      const payload = { tenantId, format: 'excel', rows: patientImportRows, mapping, branchId };
      const response = await fetch('/api/patients/bulk-import', {
        method: 'POST',
        headers: headers(),
        body: JSON.stringify(payload),
      });
      const body = await response.json();
      if (!response.ok) throw new Error(body.error || 'Import failed');
      result.textContent = `Imported ${body.summary.imported}/${body.summary.total}. Failed/skipped ${body.summary.failed}.`;
      if (body.errors?.length) {
        document.querySelector('#patient-import-preview').innerHTML += `<div class="import-errors"><h4>Rows needing cleanup</h4>${body.errors.slice(0, 20).map((err) => `<p>Row ${err.row}: ${err.error}${err.details ? ' — ' + escapeHtml(err.details) : ''}</p>`).join('')}</div>`;
      }
      await refresh();
    } catch (error) {
      result.textContent = error.message || 'Import failed';
    } finally {
      runImport.disabled = false;
    }
    return;
  }

  /* ── Branch click-to-edit ── */
  const branchCard = e.target.closest('[data-branch-id]');
  if (branchCard && !e.target.closest('[data-save-branch]') && !e.target.closest('[data-cancel-branch]') && !e.target.closest('[data-delete-branch]')) {
    const branch = (snapshot.branches || []).find((b) => b.id === branchCard.dataset.branchId);
    if (!branch) return;
    const prev = branchCard.innerHTML;
    branchCard.dataset.prevHtml = prev;
    branchCard.classList.add('is-editing');
    branchCard.innerHTML = `<div class="edit-inline inline-card-edit">
      <input name="name" value="${escapeHtml(branch.name)}" placeholder="Branch name" class="edit-input" />
      <input name="address" value="${escapeHtml(branch.address || '')}" placeholder="Address" class="edit-input" />
      <div class="edit-actions inline-edit-actions">
        <button type="button" data-save-branch="${branch.id}" class="save-btn">Save</button>
        <button type="button" data-cancel-branch="${branch.id}" class="cancel-btn">Cancel</button>
        <button type="button" data-delete-branch="${branch.id}" class="delete-btn">Delete</button>
      </div>
    </div>`;
    return;
  }

  const saveBranch = e.target.closest('[data-save-branch]');
  if (saveBranch) {
    const card = saveBranch.closest('[data-branch-id]');
    const inputs = card.querySelectorAll('.edit-inline input');
    const data = {};
    inputs.forEach((input) => { if (input.name) data[input.name] = input.value; });
    await fetch(`/api/branches/${saveBranch.dataset.saveBranch}`, { method: 'PATCH', headers: headers(), body: JSON.stringify(data) });
    await refresh();
    showSuccessToast('Branch updated.');
    return;
  }

  const cancelBranch = e.target.closest('[data-cancel-branch]');
  if (cancelBranch) {
    const card = cancelBranch.closest('[data-branch-id]');
    card.innerHTML = card.dataset.prevHtml || '';
    card.classList.remove('is-editing');
    delete card.dataset.prevHtml;
    return;
  }

  const deleteBranch = e.target.closest('[data-delete-branch]');
  if (deleteBranch) {
    if (!confirm('Delete this branch? This cannot be undone.')) return;
    await fetch(`/api/branches/${deleteBranch.dataset.deleteBranch}`, { method: 'DELETE', headers: headers() });
    await refresh();
    showSuccessToast('Branch deleted.');
    return;
  }

  /* ── Schedule click-to-edit ── */
  const scheduleCard = e.target.closest('[data-schedule-id]');
  if (scheduleCard && !e.target.closest('[data-save-schedule]') && !e.target.closest('[data-cancel-schedule]') && !e.target.closest('[data-delete-schedule]')) {
    const schedule = (snapshot.doctorSchedules || []).find((s) => s.id === scheduleCard.dataset.scheduleId);
    if (!schedule) return;
    const prev = scheduleCard.innerHTML;
    scheduleCard.dataset.prevHtml = prev;
    const days = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
    const weekdayOpts = days.map((d, i) => `<option value="${i}" ${schedule.weekday === i ? 'selected' : ''}>${d}</option>`).join('');
    scheduleCard.classList.add('is-editing');
    scheduleCard.innerHTML = `<div class="edit-inline edit-grid inline-card-edit schedule-edit-grid">
      <select name="weekday" class="edit-input">${weekdayOpts}</select>
      <input name="startsAt" type="time" value="${schedule.startsAt}" class="edit-input" />
      <input name="endsAt" type="time" value="${schedule.endsAt}" class="edit-input" />
      <input name="slotMinutes" type="number" value="${schedule.slotMinutes}" min="5" class="edit-input" />
      <div class="edit-actions inline-edit-actions">
        <button type="button" data-save-schedule="${schedule.id}" class="save-btn">Save</button>
        <button type="button" data-cancel-schedule="${schedule.id}" class="cancel-btn">Cancel</button>
        <button type="button" data-delete-schedule="${schedule.id}" class="delete-btn">Delete</button>
      </div>
    </div>`;
    return;
  }

  const saveSchedule = e.target.closest('[data-save-schedule]');
  if (saveSchedule) {
    const card = saveSchedule.closest('[data-schedule-id]');
    const inputs = card.querySelectorAll('.edit-inline input, .edit-inline select');
    const data = {};
    inputs.forEach((input) => { if (input.name) data[input.name] = input.value; });
    if (data.weekday !== undefined) data.weekday = Number(data.weekday);
    if (data.slotMinutes) data.slotMinutes = Number(data.slotMinutes);
    const response = await fetch(`/api/doctor-schedules/${saveSchedule.dataset.saveSchedule}`, { method: 'PATCH', headers: headers(), body: JSON.stringify(data) });
    if (!response.ok) { const body = await response.json().catch(() => ({})); showErrorToast(body.error || 'Schedule update failed.'); return; }
    await refresh();
    showSuccessToast('Schedule updated.');
    return;
  }

  const cancelSchedule = e.target.closest('[data-cancel-schedule]');
  if (cancelSchedule) {
    const card = cancelSchedule.closest('[data-schedule-id]');
    card.innerHTML = card.dataset.prevHtml || '';
    card.classList.remove('is-editing');
    delete card.dataset.prevHtml;
    return;
  }

  const deleteSchedule = e.target.closest('[data-delete-schedule]');
  if (deleteSchedule) {
    if (!confirm('Delete this schedule slot?')) return;
    const response = await fetch(`/api/doctor-schedules/${deleteSchedule.dataset.deleteSchedule}`, { method: 'DELETE', headers: headers(), body: '{}' });
    if (!response.ok) { const body = await response.json().catch(() => ({})); showErrorToast(body.error || 'Schedule deletion failed.'); return; }
    await refresh();
    showSuccessToast('Schedule deleted.');
    return;
  }

  /* ── Encounter click-to-edit CRUD ── */
  const encounterCard = e.target.closest('[data-encounter-id]');
  if (encounterCard && !e.target.closest('[data-save-encounter]') && !e.target.closest('[data-cancel-encounter]') && !e.target.closest('[data-delete-encounter]') && !e.target.closest('[data-sign]')) {
    const enc = (snapshot.encounters || []).find((s) => s.id === encounterCard.dataset.encounterId);
    if (!enc) return;
    if (enc.status === 'signed') {
      showErrorToast('This consultation is signed and read-only.');
      return;
    }
    const prev = encounterCard.innerHTML;
    encounterCard.dataset.prevHtml = prev;
    encounterCard.classList.add('is-editing');
    encounterCard.innerHTML = `<div class="edit-inline edit-grid encounter-edit-grid" role="group" aria-label="Edit encounter">
      <input name="reason" value="${escapeHtml(enc.reason || '')}" placeholder="Reason" class="edit-input" />
      <input name="diagnosis" value="${escapeHtml(enc.diagnosis || '')}" placeholder="Diagnosis" class="edit-input" />
      <input name="clinicalNotes" value="${escapeHtml(enc.clinicalNotes || '')}" placeholder="Clinical notes" class="edit-input encounter-notes-input" />
      <input name="bloodPressure" value="${escapeHtml(enc.bloodPressure || '')}" placeholder="BP" class="edit-input" />
      <input name="temperatureC" type="number" step="0.1" value="${enc.temperatureC || ''}" placeholder="Temp C" class="edit-input" />
      <div class="edit-actions encounter-edit-actions">
        <button type="button" data-save-encounter="${enc.id}" class="save-btn">Save</button>
        <button type="button" data-cancel-encounter="${enc.id}" class="cancel-btn">Cancel</button>
        <button type="button" data-delete-encounter="${enc.id}" class="delete-btn">Delete</button>
      </div>
    </div>`;
    return;
  }

  const saveEncounter = e.target.closest('[data-save-encounter]');
  if (saveEncounter) {
    const card = saveEncounter.closest('[data-encounter-id]');
    const inputs = card.querySelectorAll('.edit-inline input');
    const data = {};
    inputs.forEach((input) => { if (input.name) data[input.name] = input.value; });
    if (data.temperatureC) data.temperatureC = Number(data.temperatureC);
    await fetch(`/api/encounters/${saveEncounter.dataset.saveEncounter}`, { method: 'PATCH', headers: headers(), body: JSON.stringify(data) });
    await refresh();
    showSuccessToast('Consultation updated.');
    return;
  }

  const cancelEncounter = e.target.closest('[data-cancel-encounter]');
  if (cancelEncounter) {
    const card = cancelEncounter.closest('[data-encounter-id]');
    card.innerHTML = card.dataset.prevHtml || '';
    card.classList.remove('is-editing');
    delete card.dataset.prevHtml;
    return;
  }

  const deleteEncounter = e.target.closest('[data-delete-encounter]');
  if (deleteEncounter) {
    if (!confirm('Delete this consultation?')) return;
    await fetch(`/api/encounters/${deleteEncounter.dataset.deleteEncounter}`, { method: 'DELETE', headers: headers() });
    await refresh();
    showSuccessToast('Consultation deleted.');
    return;
  }

  const patientCard = e.target.closest('[data-patient-id]');
  if (patientCard) {
    renderPatientDetail(patientCard.dataset.patientId);
    return;
  }

  // Member edit
  const editMember = e.target.closest('[data-edit-member]');
  if (editMember) {
    const member = (snapshot.members || []).find(m => m.id === editMember.dataset.editMember);
    if (!member) return;
    const form = document.querySelector('#member-form');
    form.querySelector('[name="displayName"]').value = member.displayName || '';
    form.querySelector('[name="phone"]').value = member.phone || '';
    form.querySelector('[name="role"]').value = member.role || '';
    const spec = form.querySelector('[name="specialization"]');
    if (spec && member.specialization) spec.value = member.specialization;
    form.dataset.editId = member.id;
    form.querySelector('button').textContent = 'Update staff';
    form.scrollIntoView({ behavior: 'smooth' });
    return;
  }

  // Member delete
  const deleteMember = e.target.closest('[data-delete-member]');
  if (deleteMember) {
    const id = deleteMember.dataset.deleteMember;
    fetch(`/api/staff/${id}/delete`, { method: 'POST', headers: headers(), body: '{}' }).then(r => r.json()).then(d => { if (d.ok) refresh(); else alert(d.error); });
    return;
  }

  const memberCard = e.target.closest('[data-member-id]');
  if (memberCard) {
    renderStaffDetail(memberCard.dataset.memberId);
    return;
  }

  if (e.target.closest('#patient-detail-back') || e.target.dataset.backToPatients) {
    const pt = document.querySelector('#patients');
    pt.querySelector('.patient-search').hidden = false;
    pt.querySelector('#patient-list').hidden = false;
    pt.querySelector('#patient-detail').hidden = true;
    return;
  }

  if (e.target.closest('#staff-detail-back') || e.target.dataset.backToStaff) {
    const st = document.querySelector('#staff');
    st.querySelector('#member-form').hidden = false;
    st.querySelector('#member-list').hidden = false;
    st.querySelector('#staff-detail').hidden = true;
    return;
  }

  const saveBtn = e.target.closest('[data-save-patient]');
  if (saveBtn) {
    const patientId = saveBtn.dataset.savePatient;
    const body = document.querySelector('#patient-detail-body');
    const inputs = body.querySelectorAll('input, select, textarea');
    const data = {};
    inputs.forEach(i => { if (i.name && i.value.trim()) data[i.name] = i.value.trim(); });
    await fetch(`/api/patients/${patientId}`, {
      method: 'PATCH',
      headers: headers(),
      body: JSON.stringify(data),
    });
    showSuccessToast('Patient saved successfully ✅');
    alert('✅ Patient saved successfully');
    await refresh();
    renderPatientDetail(patientId);
    return;
  }

  const subTab = e.target.closest('.detail-tab');
  if (subTab) {
    const patient = (snapshot.patients || []).find(p => p.id === currentPatientId);
    if (patient) renderPatientSubTab(subTab.dataset.subtab, patient);
  }

  // Service edit
  const editService = e.target.closest('[data-edit-service]');
  if (editService) {
    const service = (snapshot.services || []).find(s => s.id === editService.dataset.editService);
    if (!service) return;
    const form = document.querySelector('#service-form');
    form.querySelector('[name="name"]').value = service.name;
    form.querySelector('[name="durationMinutes"]').value = service.durationMinutes;
    form.querySelector('[name="price"]').value = service.priceKobo;
    form.dataset.editId = service.id;
    form.querySelector('button').textContent = 'Update service';
    form.scrollIntoView({ behavior: 'smooth' });
    return;
  }

  // Service delete
  const deleteService = e.target.closest('[data-delete-service]');
  if (deleteService) {
    if (!confirm('Delete this service?')) return;
    const response = await fetch(`/api/services/${deleteService.dataset.deleteService}`, { method: 'DELETE', headers: headers(), body: '{}' });
    const body = await response.json().catch(() => ({}));
    if (!response.ok || body.ok === false) {
      alert(body.error || 'Unable to delete this service.');
      return;
    }
    showSuccessToast('Service deleted successfully.');
    await refresh();
    return;
  }

  // Print invoice
  const printBtn = e.target.closest('[data-print-invoice]');
  if (printBtn) {
    const invoice = (snapshot.invoices || []).find(i => i.id === printBtn.dataset.printInvoice);
    const patient = invoice ? (snapshot.patients || []).find(p => p.id === invoice.patientId) : null;
    if (!invoice) return;
    const settings = await fetch('/api/settings', { headers: headers() }).then(r => r.json()).catch(() => ({}));
    let hmoName = '';
    if (invoice.hmoInsuranceId) {
      const hmoResp = await fetch('/api/hmo?patientId=' + invoice.patientId, { headers: headers() }).then(r => r.json()).catch(() => ({}));
      const hmo = (hmoResp.insurances || []).find(h => h.id === invoice.hmoInsuranceId);
      if (hmo) hmoName = hmo.hmoName;
    }
    const printWindow = window.open('', '_blank', 'width=800,height=600');
    printWindow.document.write(`<!DOCTYPE html><html><head><title>Invoice ${invoice.invoiceNumber}</title>
<style>
  @page { margin: 20mm; }
  body { font-family: 'Inter', Arial, sans-serif; color: #1a1a2e; margin: 0; padding: 40px; }
  .header { display: flex; align-items: center; gap: 16px; margin-bottom: 32px; padding-bottom: 16px; border-bottom: 2px solid #6c5ce7; }
  .header img { max-height: 50px; }
  .header h1 { margin: 0; font-size: 1.4rem; color: #1a1a2e; }
  .header small { color: #666; }
  .meta { display: flex; justify-content: space-between; margin-bottom: 24px; }
  .meta div { font-size: .85rem; color: #555; }
  .meta strong { color: #1a1a2e; }
  table { width: 100%; border-collapse: collapse; margin-bottom: 24px; }
  th { background: #f5f3ff; color: #4c1d95; text-align: left; padding: 10px 12px; font-size: .8rem; text-transform: uppercase; }
  td { padding: 10px 12px; border-bottom: 1px solid #eee; font-size: .9rem; }
  .totals { text-align: right; margin-top: 16px; }
  .totals div { margin: 4px 0; font-size: .9rem; }
  .totals .grand { font-size: 1.2rem; font-weight: 900; color: #1a1a2e; margin-top: 8px; padding-top: 8px; border-top: 2px solid #6c5ce7; }
  .footer { margin-top: 40px; text-align: center; font-size: .78rem; color: #999; border-top: 1px solid #eee; padding-top: 16px; }
  @media print { body { padding: 0; } }
</style></head><body>
  <div class="header">
    ${settings.clinicLogoUrl ? `<img src="${settings.clinicLogoUrl}" alt="Logo" />` : `<div style="width:50px;height:50px;background:linear-gradient(135deg,#7c5cfc,#5b3ae8);border-radius:12px"></div>`}
    <div>
      <h1>${settings.clinicName || 'Clinic'}</h1>
      <small>${settings.clinicAddress || ''}</small>
    </div>
  </div>
  <div class="meta">
    <div><strong>Invoice:</strong> ${invoice.invoiceNumber}<br><strong>Date:</strong> ${new Date(invoice.createdAt).toLocaleDateString()}<br><strong>Status:</strong> ${invoice.status}</div>
    <div><strong>Patient:</strong> ${patient ? patient.firstName + ' ' + (patient.lastName || '') : 'N/A'}<br><strong>Phone:</strong> ${patient?.phone || ''}<br>${patient?.email ? '<strong>Email:</strong> ' + patient.email : ''}</div>
  </div>
  <table><thead><tr><th>Item</th><th>Qty</th><th>Price</th><th>Total</th></tr></thead><tbody>
    ${(invoice.lines || []).map(l => `<tr><td>${l.description}</td><td>${l.quantity}</td><td>₦${l.unitPriceKobo.toLocaleString()}</td><td>₦${((l.quantity || 1) * l.unitPriceKobo).toLocaleString()}</td></tr>`).join('')}
  </tbody></table>
  <div class="totals">
    <div>Subtotal: ₦${invoice.subtotalKobo.toLocaleString()}</div>
    ${invoice.discountKobo ? `<div>Discount: -₦${invoice.discountKobo.toLocaleString()}</div>` : ''}
    ${invoice.taxKobo ? `<div>Tax: ₦${invoice.taxKobo.toLocaleString()}</div>` : ''}
    ${invoice.hmoCoverageKobo ? `<div>${hmoName || 'HMO'} covers: -₦${Math.round(invoice.hmoCoverageKobo).toLocaleString()}</div>` : ''}
    <div class="grand">Total: ₦${invoice.totalKobo.toLocaleString()}</div>
    <div style="color:#666">Paid: ₦${invoice.amountPaidKobo.toLocaleString()} · Balance: ₦${Math.max((invoice.totalKobo - (invoice.hmoCoverageKobo || 0) - invoice.amountPaidKobo), 0).toLocaleString()}${(invoice.totalKobo - (invoice.hmoCoverageKobo || 0) - invoice.amountPaidKobo) < 0 ? ' (₦' + Math.abs((invoice.totalKobo - (invoice.hmoCoverageKobo || 0) - invoice.amountPaidKobo)).toLocaleString() + ' overpaid)' : ''}</div>
  </div>
  <div class="footer">Generated by Fidean Clinic OS · ${new Date().toLocaleString()}</div>
</body></html>`);
    printWindow.document.close();
    printWindow.focus();
    setTimeout(() => printWindow.print(), 500);
    return;
  }
});

/* ── Referral type toggle ── */
document.addEventListener('change', (e) => {
  const typeEl = e.target.closest('[name="referralType"]');
  if (!typeEl) return;
  const internalField = document.querySelector('#referral-internal-field');
  const clinicField = document.querySelector('#referral-clinic-field');
  if (internalField && clinicField) {
    internalField.hidden = typeEl.value !== 'internal';
    clinicField.hidden = typeEl.value !== 'external_clinic';
  }
});
/* ── Logo upload with crop/resize ── */
document.querySelector('#logo-file-input')?.addEventListener('change', (e) => {
  const file = e.target.files[0];
  if (!file) return;
  const reader = new FileReader();
  reader.onload = (ev) => {
    const img = new Image();
    img.onload = () => {
      // Crop center square, resize to 512x512
      const size = Math.min(img.width, img.height);
      const offsetX = (img.width - size) / 2;
      const offsetY = (img.height - size) / 2;
      const canvas = document.createElement('canvas');
      canvas.width = 512; canvas.height = 512;
      const ctx = canvas.getContext('2d');
      ctx.drawImage(img, offsetX, offsetY, size, size, 0, 0, 512, 512);
      const dataUrl = canvas.toDataURL('image/jpeg', 0.9);
      document.querySelector('#logo-data-url-input').value = dataUrl;
      document.querySelector('#logo-preview-img').src = dataUrl;
      document.querySelector('#logo-preview-wrap').hidden = false;
    };
    img.src = ev.target.result;
  };
  reader.readAsDataURL(file);
});
/* ── Staff messaging ── */
document.querySelector('#staff-message-form')?.addEventListener('submit', async (e) => {
  e.preventDefault();
  const form = e.target;
  const fd = new FormData(form);
  const data = Object.fromEntries(fd.entries());
  const sel = document.querySelector('#msg-recipient-select');
  const recipientName = (sel && sel.selectedIndex >= 0 ? sel.options[sel.selectedIndex].text : '').trim() || 'recipient';
  try {
    const res = await fetch('/api/staff-messages', { method: 'POST', headers: headers(), body: JSON.stringify(data) });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) {
      const msg = body.error === 'RECIPIENT_NOT_FOUND' ? 'Recipient not found'
        : (body.error ? body.error : 'Failed to send (HTTP ' + res.status + ')');
      showErrorToast(msg);
      return;
    }
    form.reset();
    await refresh();
    showSuccessToast('Message sent to ' + recipientName);
  } catch (err) {
    showErrorToast('Could not send message: ' + (err.message || err));
  }
});

/* ── Private note (doctor-to-doctor reference) + patient record link + feedback reply ── */
function openPrivateNote(patientId) {
  const modal = document.querySelector('#private-note-modal');
  if (!modal) return;
  modal.style.cssText = 'position:fixed!important;top:0!important;left:0!important;right:0!important;bottom:0!important;background:rgba(0,0,0,.7)!important;z-index:99999!important;display:flex!important;align-items:center!important;justify-content:center!important';
  const card = modal.querySelector('.modal-card');
  card.style.cssText = 'background:#fff!important;border-radius:12px;padding:24px;min-width:340px;max-width:90vw;box-shadow:0 8px 40px rgba(0,0,0,.2);position:relative;z-index:100000';
  // Recipient doctors (exclude self)
  const sel = document.querySelector('#pn-recipient-select');
  sel.innerHTML = '<option value="">Select doctor...</option>' + (snapshot.members || [])
    .filter(m => m.id !== currentMemberId && ['doctor','radiologist','therapist','lab_technician','admin','owner'].includes(m.role))
    .map(m => `<option value="${m.id}">${escapeHtml(m.displayName || m.email)}</option>`).join('');
  document.querySelector('#pn-body').value = '';
  renderPatientAutocomplete('pn-patient-ac', 'patientId', patientId || '');
}
document.querySelector('#open-private-note-btn')?.addEventListener('click', () => openPrivateNote(''));
document.querySelector('#pn-cancel')?.addEventListener('click', () => {
  document.querySelector('#private-note-modal').style.cssText = 'display:none!important';
});
document.querySelector('#pn-send')?.addEventListener('click', async () => {
  const recipientMemberId = document.querySelector('#pn-recipient-select').value;
  const patientId = document.querySelector('#pn-patient-ac .ac-hidden')?.value || undefined;
  const body = document.querySelector('#pn-body').value.trim();
  if (!recipientMemberId) { showErrorToast('Pick a recipient doctor.'); return; }
  if (!body) { showErrorToast('Write a note.'); return; }
  const payload = { recipientMemberId, body, patientId };
  if (patientId) payload.subject = 'Private note — patient reference';
  const res = await fetch('/api/staff-messages', { method: 'POST', headers: headers(), body: JSON.stringify(payload) });
  const d = await res.json().catch(() => ({}));
  if (!res.ok || !d.ok) { showErrorToast(d.error || 'Failed to send note'); return; }
  document.querySelector('#private-note-modal').style.cssText = 'display:none!important';
  showSuccessToast('Private note sent.');
  refresh();
});

// View patient record from a message / reply with feedback
document.querySelector('#staff-message-list')?.addEventListener('click', async (e) => {
  const viewBtn = e.target.closest('[data-msg-patient]');
  if (viewBtn) {
    const pid = viewBtn.dataset.patientId;
    if (pid) { renderPatientDetail(pid); return; }
  }
  const replyBtn = e.target.closest('[data-msg-reply]');
  if (replyBtn) {
    const msg = (staffMessages || []).find(m => m.id === replyBtn.dataset.msgReply);
    if (!msg) return;
    openPrivateNote(msg.patientId || '');
    // Pre-fill recipient to the original sender for feedback.
    document.querySelector('#pn-recipient-select').value = msg.senderMemberId || '';
    document.querySelector('#pn-body').placeholder = 'Reply / feedback to sender...';
  }
});

/* Broadcast (WhatsApp / SMS) */
function broadcastCostPerMsg(channel) {
    return channel === 'whatsapp'
    ? (currentSettings?.whatsappCostPerMsg ?? 80)
    : (currentSettings?.smsCostPerMsg ?? 6);
}

function broadcastRecipients() {
  if (!snapshot || !Array.isArray(snapshot.patients)) return [];
  const patients = snapshot.patients.filter((p) => p && p.phone && String(p.phone).trim().length >= 5);
  const filter = document.querySelector('#broadcast-filter')?.value || 'all';

  if (filter === 'department') {
    const dept = (document.querySelector('#broadcast-department')?.value || '').trim().toLowerCase();
    if (!dept) return [];
    const apptPatients = new Set((snapshot.appointments || [])
      .filter((a) => a && a.serviceName && a.serviceName.toLowerCase().includes(dept))
      .map((a) => a.patientId));
    return patients.filter((p) => apptPatients.has(p.id));
  }

  if (filter === 'recent') {
    const days = Math.max(1, Number(document.querySelector('#broadcast-recent-days')?.value) || 30);
    const cutoff = Date.now() - days * 86400 * 1000;
    const recentPatients = new Set((snapshot.encounters || [])
      .filter((enc) => enc && enc.createdAt && new Date(enc.createdAt).getTime() >= cutoff)
      .map((enc) => enc.patientId));
    return patients.filter((p) => recentPatients.has(p.id));
  }

  if (filter === 'specific') {
    const selected = window._specificPatients || {};
    const ids = Object.keys(selected);
    if (ids.length === 0) return [];
    return patients.filter((p) => selected[p.id]);
  }

  return patients; // all
}

function updateBroadcastPreview() {
  const channel = document.querySelector('#broadcast-channel')?.value || 'whatsapp';
  const recipients = broadcastRecipients();
  const costPerMsg = broadcastCostPerMsg(channel);
  const totalCost = recipients.length * costPerMsg;
  document.querySelector('#broadcast-preview').innerHTML =
    `<strong>${recipients.length}</strong> recipient${recipients.length === 1 ? '' : 's'} · Cost: <strong>₦${totalCost.toLocaleString()}</strong> <span style="color:var(--text-tertiary)">(${recipients.length} × ₦${costPerMsg})</span>`;

  const balance = currentSettings?.walletBalance ?? 0;
  const warning = document.querySelector('#broadcast-balance-warning');
  const enabled = !!currentSettings?.messagingEnabled;
  if (!enabled) {
    warning.style.display = 'block';
    warning.textContent = '⚠️ Messaging is disabled. Enable it in Settings → Messaging & Wallet.';
  } else if (balance < totalCost && recipients.length > 0) {
    warning.style.display = 'block';
    warning.textContent = `⚠️ Wallet balance (₦${balance.toLocaleString()}) is less than the estimated cost (₦${totalCost.toLocaleString()}). Top up in Settings → Messaging & Wallet.`;
  } else {
    warning.style.display = 'none';
  }
}

/* ── Specific patients: searchable checkbox picker ── */
window._specificPatients = {};

function buildPatientCheckboxList(query) {
  const container = document.querySelector('#broadcast-patient-checkbox-list');
  if (!container) return;
  const q = (query || '').trim().toLowerCase();
  const allPatients = (snapshot?.patients || []).filter((p) => p && p.phone && String(p.phone).trim().length >= 5);
  const filtered = q
    ? allPatients.filter((p) => (p.firstName + ' ' + (p.lastName || '') + ' ' + (p.phone || '')).toLowerCase().includes(q))
    : allPatients;
  const maxShow = q ? filtered.length : Math.min(filtered.length, 20);
  container.innerHTML = filtered.slice(0, maxShow).map((p) => {
    const name = escapeHtml(p.firstName + ' ' + (p.lastName || ''));
    const phone = escapeHtml(String(p.phone));
    const checked = window._specificPatients[p.id] ? 'checked' : '';
    return `<label style="display:flex;align-items:center;gap:8px;padding:6px 8px;border-radius:6px;cursor:pointer;font-size:.85rem">
      <input type="checkbox" data-patient-id="${p.id}" ${checked} />
      <span>${name} <span style="color:var(--text-tertiary);font-size:.78rem">${phone}</span></span>
    </label>`;
  }).join('');
  if (filtered.length === 0) {
    container.innerHTML = '<p style="padding:12px;text-align:center;color:var(--text-tertiary);font-size:.85rem">No patients match.</p>';
  } else if (!q && filtered.length > 20) {
    container.innerHTML += `<p style="padding:6px 8px;text-align:center;color:var(--text-tertiary);font-size:.78rem">Showing 20 of ${filtered.length} — type to narrow</p>`;
  }
  // Wire checkbox changes to selection state
  container.querySelectorAll('input[type="checkbox"]').forEach((cb) => {
    cb.addEventListener('change', function() {
      if (this.checked) window._specificPatients[this.dataset.patientId] = true;
      else delete window._specificPatients[this.dataset.patientId];
      updateBroadcastPreview();
    });
  });
}

document.querySelector('#broadcast-patient-search')?.addEventListener('input', function() {
  buildPatientCheckboxList(this.value);
});

/* ── Template-specific input fields ── */
function renderTemplateFields() {
  const wrap = document.querySelector('#broadcast-template-fields');
  if (!wrap) return;
  const template = document.querySelector('#broadcast-template')?.value || 'clinic_announcement_msg';
  const channel = document.querySelector('#broadcast-channel')?.value;
  if (channel !== 'whatsapp') { wrap.innerHTML = ''; return; }
  const fieldHtml = {
    clinic_announcement_msg: '',
    clinic_appointment_reminder: `<label>Appointment time
        <input id="template-field-appointment" type="text" placeholder="e.g. 10:00 AM" />
        <small style="color:var(--text-tertiary)">Template: "Your appointment at [Clinic] is tomorrow at {{time}}."</small>
      </label>`,
    clinic_payment_receipt_msg: `<label>Amount (₦)
        <input id="template-field-amount" type="number" min="0" placeholder="e.g. 15000" />
      </label>
      <label>Receipt number
        <input id="template-field-receipt" type="text" placeholder="e.g. INV-2026-001" />
        <small style="color:var(--text-tertiary)">Template: "Thank you for your payment of ₦{{amount}} to [Clinic]. Your receipt number is {{receipt}}."</small>
      </label>`,
    clinic_health_tip_msg: `<label>Health tip
        <input id="template-field-tip" type="text" placeholder="e.g. Drink water regularly" />
        <small style="color:var(--text-tertiary)">Template: "Health tip from [Clinic]: {{tip}}..."</small>
      </label>`,
  }[template] || '';
  wrap.innerHTML = fieldHtml;
  updateTemplatePreview();
}

function buildTemplateParams(patient) {
  const template = document.querySelector('#broadcast-template')?.value || 'clinic_announcement_msg';
  const clinicName = currentSettings?.clinicName || (snapshot?.tenant?.name || 'Fidean Clinic');
  switch (template) {
    case 'clinic_appointment_reminder':
      return [clinicName, document.querySelector('#template-field-appointment')?.value || 'your scheduled time'];
    case 'clinic_payment_receipt_msg':
      return [String(document.querySelector('#template-field-amount')?.value || '0'),
              clinicName,
              document.querySelector('#template-field-receipt')?.value || 'INV-0000'];
    case 'clinic_health_tip_msg':
      return [clinicName, document.querySelector('#template-field-tip')?.value || ''];
    case 'clinic_announcement_msg':
    default:
      return [clinicName, (document.querySelector('#broadcast-body')?.value || '').trim()];
  }
}
function getTemplatePreviewHtml(template, body, clinicName) {
  const name = clinicName || 'Clinic';
  switch (template) {
    case 'clinic_appointment_reminder':
      return `<strong style="color:#374151">📅 Appointment Reminder</strong><br><span style="color:#6b7280">Your appointment at ${escapeHtml(name)} is tomorrow at <strong>{{time}}</strong>.</span><br><span style="color:#6b7280">Reply R to reschedule or C to confirm.</span><br><hr style="margin:6px 0;border:none;border-top:1px dashed #d1d5db"><span style="color:#374151">${escapeHtml(body)}</span>`;
    case 'clinic_payment_receipt_msg':
      return `<strong style="color:#374151">💳 Payment Receipt</strong><br><span style="color:#6b7280">Thank you for your payment of NGN<strong>{{amount}}</strong> to ${escapeHtml(name)}. Your receipt number is <strong>{{receipt}}</strong>.</span><br><span style="color:#6b7280">This confirms your payment has been received.</span><br><hr style="margin:6px 0;border:none;border-top:1px dashed #d1d5db"><span style="color:#374151">${escapeHtml(body)}</span>`;
    case 'clinic_health_tip_msg':
      return `<strong style="color:#374151">🩺 Health Tip</strong><br><span style="color:#6b7280">Health tip from ${escapeHtml(name)}: <strong>{{tip}}</strong></span><br><span style="color:#6b7280">For more health tips and to book an appointment, visit our website.</span><br><hr style="margin:6px 0;border:none;border-top:1px dashed #d1d5db"><span style="color:#374151">${escapeHtml(body)}</span>`;
    case 'clinic_announcement_msg':
    default:
      return `<strong style="color:#374151">📢 Announcement from ${escapeHtml(name)}</strong><br><span style="color:#6b7280">Hello, this is an update from ${escapeHtml(name)}. <strong>{{message}}</strong></span><br><span style="color:#6b7280">For more information, please visit our website or contact us.</span><br><hr style="margin:6px 0;border:none;border-top:1px dashed #d1d5db"><span style="color:#374151">${escapeHtml(body)}</span>`;
  }
}

function updateTemplatePreview() {
  const channel = document.querySelector('#broadcast-channel')?.value;
  const wrap = document.querySelector('#broadcast-template-wrap');
  if (channel !== 'whatsapp') { wrap.style.display = 'none'; return; }
  wrap.style.display = 'block';
  const template = document.querySelector('#broadcast-template')?.value || 'clinic_announcement_msg';
  const body = (document.querySelector('#broadcast-body')?.value || '').trim();
  const clinicName = currentSettings?.clinicName || (snapshot?.tenant?.name || '');
  const preview = document.querySelector('#broadcast-template-preview');
  if (!body) {
    preview.innerHTML = '<span style="color:var(--text-tertiary)">Type a message to see how it wraps in the template.</span>';
    return;
  }
  preview.innerHTML = getTemplatePreviewHtml(template, body, clinicName);
}

/* Wire channel change to template show/hide */
document.querySelector('#broadcast-channel')?.addEventListener('change', function() {
  updateTemplatePreview();
  updateBroadcastPreview();
});

/* Wire template selector + body to preview update */
document.querySelector('#broadcast-template')?.addEventListener('change', () => {
  renderTemplateFields();
  updateTemplatePreview();
});
document.querySelector('#broadcast-body')?.addEventListener('input', updateTemplatePreview);

/* Modify updateBroadcastPreview to also update template preview */
const _origUpdateBroadcastPreview = updateBroadcastPreview;
updateBroadcastPreview = function() {
  updateTemplatePreview();
  _origUpdateBroadcastPreview();
};

document.querySelector('#broadcast-filter')?.addEventListener('change', () => {
  const filter = document.querySelector('#broadcast-filter')?.value;
  document.querySelector('#broadcast-department-wrap').style.display = filter === 'department' ? 'block' : 'none';
  document.querySelector('#broadcast-recent-wrap').style.display = filter === 'recent' ? 'block' : 'none';
  document.querySelector('#broadcast-specific-wrap').style.display = filter === 'specific' ? 'block' : 'none';
  updateBroadcastPreview();
});
['#broadcast-channel', '#broadcast-department', '#broadcast-recent-days', '#broadcast-body'].forEach((sel) => {
  document.querySelector(sel)?.addEventListener('input', updateBroadcastPreview);
  document.querySelector(sel)?.addEventListener('change', updateBroadcastPreview);
});

document.querySelector('#broadcast-send-btn')?.addEventListener('click', async () => {
  const channel = document.querySelector('#broadcast-channel')?.value || 'whatsapp';
  const body = (document.querySelector('#broadcast-body')?.value || '').trim();
  const patients = broadcastRecipients();
  const resultBox = document.querySelector('#broadcast-result');

  if (!body) { showError('Enter a message body first.'); return; }
  if (patients.length === 0) { showError('No recipients match the selected filter.'); return; }
  if (!currentSettings?.messagingEnabled) { showError('Messaging is disabled. Enable it in Settings → Messaging & Wallet.'); return; }
  const totalCost = patients.length * broadcastCostPerMsg(channel);
  if ((currentSettings?.walletBalance ?? 0) < totalCost) {
    showError(`Insufficient wallet balance. Need ₦${totalCost.toLocaleString()}, have ₦${(currentSettings?.walletBalance ?? 0).toLocaleString()}.`);
    return;
  }
  if (!confirm(`Send ${channel === 'whatsapp' ? 'WhatsApp' : 'SMS'} to ${patients.length} patient(s)?\nEstimated cost: ₦${totalCost.toLocaleString()}`)) return;

  const btn = document.querySelector('#broadcast-send-btn');
  btn.disabled = true;
  btn.textContent = 'Preparing...';
  resultBox.innerHTML = '';

  // Build the recipient list once — the server dedupes, validates, paces the
  // burst, and reports per-recipient results, so a 474-blast is safe and the
  // run survives the tab closing.
  const recipients = patients.map(p => ({
    name: (String(p.firstName || '') + ' ' + String(p.lastName || '')).trim(),
    phone: String(p.phone).trim(),
    templateParams: channel === 'whatsapp' ? buildTemplateParams(p) : undefined,
  }));

  const payload = { channel, body, recipients };
  if (channel === 'whatsapp') payload.templateName = document.querySelector('#broadcast-template')?.value || 'clinic_announcement_msg';

  let resp, data = {};
  try {
    resp = await fetch('/api/messages/broadcast', { method: 'POST', headers: headers(), body: JSON.stringify(payload) });
    data = await resp.json().catch(() => ({}));
  } catch (err) {
    btn.disabled = false; btn.textContent = 'Send broadcast';
    showError('Could not start the broadcast: ' + String((err && err.message) || 'network error'));
    return;
  }
  if (!resp.ok || !data.ok) {
    btn.disabled = false; btn.textContent = 'Send broadcast';
    if (data.error === 'INSUFFICIENT_WALLET_BALANCE') {
      const need = Number((data.totals || {}).totalCost || totalCost);
      showError(`Insufficient wallet balance. Need ₦${need.toLocaleString()}, have ₦${(currentSettings?.walletBalance ?? 0).toLocaleString()}.`);
    } else {
      showError(data.error || `Could not start broadcast (HTTP ${resp.status}).`);
    }
    return;
  }

  const totals = data.totals || {};
  if ((totals.dupesRemoved || 0) > 0 || (totals.invalid || 0) > 0) {
    const note = document.createElement('div');
    note.className = 'card-rich';
    note.style.borderLeft = '3px solid #f59e0b';
    note.innerHTML = `<p style="font-size:.8rem;color:var(--text-secondary)">Cleaned before sending: ${totals.invalid || 0} invalid number(s), ${totals.dupesRemoved || 0} duplicate(s). <strong>${totals.total} unique messages</strong> will go out.</p>`;
    resultBox.appendChild(note);
  }

  const jobId = data.jobId;
  let job = { status: 'running', sent: 0, failed: 0, skipped: 0, total: totals.total || patients.length, results: [] };

  // Poll the job on the server until it finishes (survives tab closes).
  while (job.status === 'running') {
    await new Promise(r => setTimeout(r, 1500));
    try {
      const pr = await fetch(`/api/messages/broadcast/${jobId}`, { headers: headers() }).then(r => r.json()).catch(() => ({}));
      if (pr && pr.job) job = pr.job;
    } catch { /* keep polling */ }
    btn.textContent = `Sending ${job.sent}/${(job.total || patients.length)}...`;
  }

  btn.disabled = false;
  btn.textContent = 'Send broadcast';

  const sent = job.sent || 0;
  const failed = job.failed || 0;
  const skipped = job.skipped || 0;
  const perMsg = broadcastCostPerMsg(channel);
  const summary = document.createElement('div');
  summary.className = 'card-rich';
  summary.style.borderLeft = `3px solid ${(failed || skipped) ? '#f59e0b' : '#22c55e'}`;
  summary.innerHTML =
    `<p><strong>Done.</strong> ${sent} sent ✅${failed ? ` · ${failed} failed ❌` : ''}${skipped ? ` · ${skipped} skipped` : ''}</p>` +
    `<p style="font-size:.78rem;color:var(--text-tertiary)">Cost: ₦${(sent * perMsg).toLocaleString()} · New balance ≈ ₦${Math.max(0, (currentSettings?.walletBalance ?? 0) - sent * perMsg).toLocaleString()}</p>`;
  resultBox.prepend(summary);

  // Only the failures — the ones that didn't land, with the reason.
  (job.results || []).filter(r => !r.ok && r.status === 'failed').forEach(r => {
    const item = document.createElement('div');
    item.className = 'card-rich';
    item.style.borderLeft = '3px solid #f87171';
    item.innerHTML = `<p><strong>${escapeHtml(r.name || r.phone)}</strong> <span style="float:right;color:#b91c1c">✗ ${escapeHtml(String(r.error || 'failed'))}</span></p><p style="font-size:.78rem;color:var(--text-tertiary)">${escapeHtml(r.phone)}</p>`;
    resultBox.appendChild(item);
  });
  showSuccessToast(`Broadcast complete: ${sent} sent, ${failed} failed${skipped ? ', ' + skipped + ' skipped' : ''}`);
  await refresh();
});

/* refresh broadcast preview whenever data loads */
function refreshBroadcastPreview() {
  if (document.querySelector('#broadcast-preview')) {
    updateBroadcastPreview();
    // Rebuild patient checkbox list if specific picker is visible
    if (document.querySelector('#broadcast-specific-wrap')?.style?.display === 'block') {
      buildPatientCheckboxList(document.querySelector('#broadcast-patient-search')?.value || '');
    }
  }
}
/* ── Inventory form ── */
document.querySelector('#inventory-form')?.addEventListener('submit', async (e) => {
  e.preventDefault();
  const fd = new FormData(e.target);
  const data = Object.fromEntries(fd.entries());
  data.currentStock = 0;
  data.reorderLevel = parseInt(data.reorderLevel) || 0;
  data.unitCostKobo = parseInt(data.unitCost) || 0;
  data.sellingPriceKobo = parseInt(data.sellingPrice) || 0;
  data.tenantId = tenantId;
  const response = await fetch('/api/inventory', { method: 'POST', headers: headers(), body: JSON.stringify(data) });
  const result = await response.json().catch(() => ({}));
  if (!response.ok || !result.ok) {
    showError(result.error || 'Could not add inventory item.');
    return;
  }
  e.target.reset();
  showSuccessToast('Inventory product added. Use Stock In to receive batches.');
  await refresh();
});

function inventoryFormData(form) {
  const data = Object.fromEntries(new FormData(form).entries());
  ['quantity', 'costPrice'].forEach((key) => { if (data[key] !== undefined && data[key] !== '') data[key] = parseInt(data[key], 10); data.costPriceKobo = data.costPrice; });
  return data;
}

async function postInventoryMovement(data, successPrefix) {
  const itemId = data.itemId;
  delete data.itemId;
  const response = await fetch(`/api/inventory/${itemId}/movement`, { method: 'POST', headers: headers(), body: JSON.stringify(data) });
  const result = await response.json().catch(() => ({}));
  if (!response.ok || !result.ok) {
    showError(result.error || 'Could not record inventory movement.');
    return false;
  }
  showSuccessToast(`${successPrefix}. New stock: ${result.item.currentStock}${result.item.unit ? ' ' + result.item.unit : ''}`);
  await refresh();
  return true;
}

document.querySelector('#inventory-stock-in-form')?.addEventListener('submit', async (e) => {
  e.preventDefault();
  const data = inventoryFormData(e.target);
  data.movementType = 'purchase';
  const ok = await postInventoryMovement(data, 'Stock in recorded');
  if (ok) e.target.reset();
});

document.querySelector('#inventory-stock-out-form')?.addEventListener('submit', async (e) => {
  e.preventDefault();
  const data = inventoryFormData(e.target);
  const ok = await postInventoryMovement(data, data.movementType === 'usage' ? 'Clinical / department use recorded — stock reduced immediately, no invoice created' : 'Manual pharmacy issue recorded — stock reduced immediately, no invoice created');
  if (ok) e.target.reset();
});

document.querySelector('#inventory-adjust-form')?.addEventListener('submit', async (e) => {
  e.preventDefault();
  const data = inventoryFormData(e.target);
  data.movementType = 'adjustment';
  const ok = await postInventoryMovement(data, 'Stock adjustment recorded');
  if (ok) e.target.reset();
});

/* ── HMO Modal handlers ── */
document.querySelector('#hmo-modal-select')?.addEventListener('change', () => {
  const sel = document.querySelector('#hmo-modal-select');
  const opt = sel.options[sel.selectedIndex];
  if (opt && opt.value) {
    const val = Number(opt.dataset.value);
    document.querySelector('#hmo-modal-amount').value = opt.dataset.type === 'fixed' ? val : 0;
  }
});
document.querySelector('#hmo-modal-confirm')?.addEventListener('click', async () => {
  const modal = document.querySelector('#hmo-modal');
  const invoiceId = modal.dataset.invoiceId;
  const sel = document.querySelector('#hmo-modal-select');
  const opt = sel.options[sel.selectedIndex];
  const amount = Number(document.querySelector('#hmo-modal-amount').value);
  if (!opt.value || amount <= 0) { alert('Select an HMO and enter amount'); return; }
  await fetch(`/api/invoices/${invoiceId}`, { method: 'PATCH', headers: headers(), body: JSON.stringify({ hmoCoverageKobo: amount, hmoInsuranceId: opt.value }) });
  modal.hidden = true;
  await refresh();
});
/* ── Ledger filter handlers ── */
document.querySelector('#ledger-refresh')?.addEventListener('click', loadLedger);
document.querySelector('#ledger-type-filter')?.addEventListener('change', loadLedger);
document.querySelector('#ledger-date-from')?.addEventListener('change', loadLedger);
document.querySelector('#ledger-date-to')?.addEventListener('change', loadLedger);

document.querySelector('#hmo-modal-cancel')?.addEventListener('click', () => {
  document.querySelector('#hmo-modal').hidden = true;
});

/* ── Payment Modal handlers ── */
document.querySelector('#pay-modal-confirm')?.addEventListener('click', async () => {
  const modal = document.querySelector('#pay-modal');
  const invoiceId = modal.dataset.invoiceId;
  const amount = Number(document.querySelector('#pay-modal-amount').value);
  if (!amount || amount <= 0) { alert('Enter a valid amount'); return; }
  await fetch(`/api/invoices/${invoiceId}/payment`, { method: 'POST', headers: headers(), body: JSON.stringify({ amountKobo: amount }) });
  modal.hidden = true;
  await refresh();
});
document.querySelector('#pay-modal-cancel')?.addEventListener('click', () => {
  document.querySelector('#pay-modal').hidden = true;
});

document.querySelector('#supplier-form')?.addEventListener('submit', async (e) => {
  e.preventDefault();
  const data = Object.fromEntries(new FormData(e.target).entries());
  data.tenantId = tenantId;
  const response = await fetch('/api/inventory/suppliers', { method: 'POST', headers: headers(), body: JSON.stringify(data) });
  const result = await response.json().catch(() => ({}));
  if (!response.ok || !result.ok) {
    showError(result.error || 'Could not add supplier.');
    return;
  }
  e.target.reset();
  showSuccessToast('Supplier added.');
  await refresh();
});
/* ── Referral form ── */
document.querySelector('#referral-form')?.addEventListener('submit', async (e) => {
  e.preventDefault();
  const fd = new FormData(e.target);
  const data = Object.fromEntries(fd.entries());
  const patientId = document.querySelector('#encounter-patient-ac .ac-hidden')?.value || '';
  if (!patientId) { showErrorToast('Select a patient before creating a referral.'); return; }
  const openEnc = (snapshot.encounters || []).filter(enc => enc.status === 'open' && enc.patientId === patientId).pop();
  const internal = data.referralType === 'internal';
  const payload = {
    tenantId,
    patientId,
    encounterId: openEnc?.id,
    fromDoctorMemberId: currentMemberId || undefined,
    referralType: data.referralType,
    toRole: internal ? (data.toRole || undefined) : undefined,
    toDoctorMemberId: internal ? (data.toDoctorMemberId || undefined) : undefined,
    externalClinicName: (!internal && data.externalClinicName) ? data.externalClinicName : undefined,
    externalClinicContact: data.externalClinicContact || undefined,
    specialty: data.specialty || undefined,
    reason: data.reason,
    notes: data.notes || undefined,
  };
  const resp = await fetch('/api/referrals', { method: 'POST', headers: headers(), body: JSON.stringify(payload) });
  const body = await resp.json().catch(() => ({}));
  if (!resp.ok) { showErrorToast(body.error || 'Could not create referral.'); return; }
  e.target.reset();
  renderReferralMembers();
  showSuccessToast('Referral created.');
  await refresh();
});
/* ── Inventory internal menu ── */
document.querySelector('#inventory-mini-tabs')?.addEventListener('click', (e) => {
  const tab = e.target.closest('[data-inv-panel]');
  if (!tab) return;
  document.querySelectorAll('#inventory-mini-tabs .mini-tab').forEach((item) => item.classList.remove('active'));
  document.querySelectorAll('#inventory .inventory-subpanel').forEach((item) => item.classList.remove('active'));
  tab.classList.add('active');
  document.querySelector(`#${tab.dataset.invPanel}`)?.classList.add('active');
});

/* ── Inventory movement buttons ── */
document.addEventListener('click', async (e) => {
  const receiveId = e.target.closest('[data-inv-receive]')?.dataset?.invReceive;
  const dispenseId = e.target.closest('[data-inv-dispense]')?.dataset?.invDispense;
  const adjustId = e.target.closest('[data-inv-adjust]')?.dataset?.invAdjust;
  const refAcceptId = e.target.closest('[data-ref-accept]')?.dataset?.refAccept;
  const refCancelId = e.target.closest('[data-ref-cancel]')?.dataset?.refCancel;
  const refCompleteId = e.target.closest('[data-ref-complete]')?.dataset?.refComplete;
  if (receiveId || dispenseId || adjustId) {
    const type = receiveId ? 'receive' : dispenseId ? 'dispense' : 'adjust';
    const defaultQty = type === 'adjust' ? '0' : '1';
    const qty = prompt(`Enter quantity for ${type}${type === 'adjust' ? ' (use negative to reduce, positive to increase)' : ''}:`, defaultQty);
    const parsedQty = parseInt(qty || '', 10);
    if (Number.isNaN(parsedQty) || (type !== 'adjust' && parsedQty <= 0) || (type === 'adjust' && parsedQty === 0)) return;
    const id = receiveId || dispenseId || adjustId;
    const response = await fetch(`/api/inventory/${id}/movement`, { method: 'POST', headers: headers(), body: JSON.stringify({ movementType: type, quantity: parsedQty }) });
    const result = await response.json().catch(() => ({}));
    if (!response.ok || !result.ok) {
      showError(result.error || `Could not ${type} inventory item.`);
      return;
    }
    showSuccessToast(`Inventory ${type} recorded. New stock: ${result.item.currentStock}${result.item.unit ? ' ' + result.item.unit : ''}`);
    await refresh();
  }
  if (refAcceptId) {
    await fetch(`/api/referrals/${refAcceptId}`, { method: 'PATCH', headers: headers(), body: JSON.stringify({ status: 'accepted' }) });
    await refresh();
  }
  if (refCancelId) {
    await fetch(`/api/referrals/${refCancelId}`, { method: 'PATCH', headers: headers(), body: JSON.stringify({ status: 'cancelled' }) });
    await refresh();
  }
  if (refCompleteId) {
    const note = prompt('Enter the outcome / note to record back to the patient record:', '');
    if (note === null) return;
    await fetch(`/api/referrals/${refCompleteId}`, { method: 'PATCH', headers: headers(), body: JSON.stringify({ status: 'completed', completionNote: note }) });
    showSuccessToast('Referral completed and recorded.');
    await refresh();
  }
  const refTaskApptId = e.target.closest('[data-reftask-appt]')?.dataset?.reftaskAppt;
  const refTaskWalkinId = e.target.closest('[data-reftask-walkin]')?.dataset?.reftaskWalkin;
  if (refTaskApptId || refTaskWalkinId) {
    const ref = (snapshot.referrals || []).find((r) => r.id === (refTaskApptId || refTaskWalkinId));
    const patientId = ref?.patientId || '';
    document.querySelector('.sidebar-item[data-tab="appointments"]')?.click();
    if (refTaskApptId) {
      renderPatientAutocomplete('appointment-patient-ac', 'patientId', patientId);
      showSuccessToast('Appointment form opened — patient pre-selected.');
    } else {
      renderPatientAutocomplete('queue-patient-ac', 'patientId', patientId);
      const roleSel = document.querySelector('#queue-attending-role');
      if (roleSel && ref?.toRole) roleSel.value = ref.toRole;
      showSuccessToast('Walk-in form opened — patient and attending role pre-selected.');
    }
  }
  const crReleaseId = e.target.closest('[data-cr-release]')?.dataset?.crRelease;
  const crCloseId = e.target.closest('[data-cr-close]')?.dataset?.crClose;
  const crCancelId = e.target.closest('[data-cr-cancel]')?.dataset?.crCancel;
  if (crReleaseId) {
    const card = e.target.closest('.card-rich');
    const items = [];
    card.querySelectorAll('.cr-rel-qty').forEach((input) => {
      const qty = parseInt(input.value, 10);
      if (qty > 0) items.push({ inventoryItemId: input.dataset.item, qtyReleased: qty });
    });
    if (!items.length) { showError('Enter release quantities first.'); return; }
    const response = await fetch(`/api/clinical-requests/${crReleaseId}/release`, { method: 'POST', headers: headers(), body: JSON.stringify({ items }) });
    const result = await response.json().catch(() => ({}));
    if (!response.ok || !result.ok) { showError(result.error || 'Could not release items.'); return; }
    showSuccessToast('Items released to the requesting team. Stock reduces when usage is recorded.');
    await refresh();
  }
  if (crCloseId) {
    const card = e.target.closest('.card-rich');
    const items = [];
    let valid = true;
    card.querySelectorAll('.cr-close-grid').forEach((grid) => {
      const used = parseInt(grid.querySelector('.cr-use-qty')?.value || '0', 10);
      const ret = parseInt(grid.querySelector('.cr-ret-qty')?.value || '0', 10);
      const waste = parseInt(grid.querySelector('.cr-waste-qty')?.value || '0', 10);
      const itemId = grid.querySelector('.cr-use-qty')?.dataset.item;
      const max = parseInt(grid.querySelector('.cr-use-qty')?.max || '0', 10);
      if (used + ret + waste !== max) { valid = false; return; }
      items.push({ inventoryItemId: itemId, qtyUsed: used, qtyReturned: ret, qtyWasted: waste });
    });
    if (!valid) { showError('Used + returned + wasted must equal released quantity for every item.'); return; }
    if (!items.length) { showError('No close quantities to record.'); return; }
    const response = await fetch(`/api/clinical-requests/${crCloseId}/close`, { method: 'POST', headers: headers(), body: JSON.stringify({ items }) });
    const result = await response.json().catch(() => ({}));
    if (!response.ok || !result.ok) { showError(result.error || 'Could not close clinical request.'); return; }
    showSuccessToast(`Clinical request closed. Invoice ${result.invoice?.invoiceNumber || ''} created (used items only). Stock reduced for used/wasted; returned items restocked.`);
    await refresh();
  }
  if (crCancelId) {
    if (!confirm('Cancel this clinical request?')) return;
    const response = await fetch(`/api/clinical-requests/${crCancelId}/cancel`, { method: 'POST', headers: headers(), body: '{}' });
    const result = await response.json().catch(() => ({}));
    if (!response.ok || !result.ok) { showError(result.error || 'Could not cancel clinical request.'); return; }
    showSuccessToast('Clinical request cancelled.');
    await refresh();
  }
});
/* ── Select populator for messaging recipient + referral doctors ── */
async function populateStaffSelects() {
  // Messaging recipient
  const msgSel = document.querySelector('#msg-recipient-select');
  if (msgSel && snapshot) {
    msgSel.innerHTML = '<option value="">Select recipient...</option>' + (snapshot.members || [])
      .filter(m => m.status === 'active')
      .map(m => `<option value="${m.id}">${m.displayName || m.email} (${m.role})</option>`).join('');
  }
  // Referral role dropdown: primary roles + specialist tags (e.g. Therapist lives as a
  // specialist_tag on a doctor, so surface it here alongside real roles).
  const roleSel = document.querySelector('#referral-role-select');
  if (roleSel && snapshot) {
    const members = (snapshot.members || []).filter((m) => m.status === 'active');
    const roles = [...new Set(members.map((m) => m.role))].filter(Boolean).sort();
    const tags = [...new Set(members.map((m) => (m.specialistTag || '').trim()).filter(Boolean))].sort();
    roleSel.innerHTML = '<option value="">Select role to attend...</option>'
      + roles.map((r) => `<option value="${r}">${r}</option>`).join('')
      + tags.map((t) => `<option value="${t}">${t} (specialist)</option>`).join('');
  }
  renderReferralMembers();
}

function renderReferralMembers() {
  const memberSel = document.querySelector('#referral-member-select');
  const roleSel = document.querySelector('#referral-role-select');
  if (!memberSel || !snapshot) return;
  const role = roleSel?.value || '';
  const opts = (snapshot.members || [])
    .filter(m => m.status === 'active' && (!role || m.role === role || (m.additionalRoles || []).includes(role) || (m.specialistTag || '').trim() === role))
    .map(m => `<option value="${m.id}">${m.displayName || m.email} (${m.role}${m.specialistTag ? ' · ' + m.specialistTag : ''})</option>`);
  memberSel.innerHTML = '<option value="">Select staff member...</option>' + opts.join('');
}
document.querySelector('#referral-role-select')?.addEventListener('change', renderReferralMembers);
// Call from render() after snapshot renders
// Inject call at end of render()
/* ── End new handlers ── */

/* ── Profile (self-service) ── */
async function loadProfile() {
  try {
    const resp = await fetch('/api/auth/me', { headers: headers() });
    const body = await resp.json();
    if (!resp.ok || !body.member) {
      showErrorToast((body && body.error) || 'Could not load profile');
      return;
    }
    const m = body.member;
    const roles = [m.role, ...(m.additionalRoles || [])].filter(Boolean).join(', ');
    const branches = (m.branchIds && m.branchIds.length) ? m.branchIds.join(', ') : 'All branches';
    const summary = document.querySelector('#profile-summary');
    if (summary) {
      summary.innerHTML = `<strong>${escapeHtml(m.displayName || m.email)}</strong> · ${escapeHtml(roles)}<br>Email: ${escapeHtml(m.email)} · Branches: ${escapeHtml(branches)}`;
    }
    const set = (name, val) => {
      const el = document.querySelector(`#profile-form [name="${name}"]`);
      if (el) el.value = val || '';
    };
    set('displayName', m.displayName); set('phone', m.phone);
    set('specialization', m.specialization); set('qualifications', m.qualifications); set('licenseNumber', m.licenseNumber);
  } catch (e) {
    showErrorToast('Could not load profile');
  }
}

document.querySelector('#profile-form')?.addEventListener('submit', async (event) => {
  event.preventDefault();
  const f = event.currentTarget;
  const fd = new FormData(f);
  const data = {
    displayName: String(fd.get('displayName') || '').trim(),
    phone: String(fd.get('phone') || '').trim(),
    specialization: String(fd.get('specialization') || '').trim(),
    qualifications: String(fd.get('qualifications') || '').trim(),
    licenseNumber: String(fd.get('licenseNumber') || '').trim(),
  };
  try {
    const resp = await fetch('/api/auth/profile', { method: 'POST', headers: headers(), body: JSON.stringify(data) });
    const body = await resp.json();
    if (!resp.ok) { showErrorToast((body && body.error) || 'Could not save profile'); return; }
    showSuccessToast('Profile saved');
    if (data.displayName) {
      const t = document.querySelector('#topbar-clinic-name');
      if (t && t.textContent.startsWith(data.displayName)) { /* keep */ }
    }
  } catch (e) {
    showErrorToast('Could not save profile');
  }
});

document.querySelector('#change-password-form')?.addEventListener('submit', async (event) => {
  event.preventDefault();
  const f = event.currentTarget;
  const fd = new FormData(f);
  const current = String(fd.get('currentPassword') || '');
  const next = String(fd.get('newPassword') || '');
  const confirm = String(fd.get('confirmPassword') || '');
  if (next !== confirm) { showErrorToast('New passwords do not match'); return; }
  try {
    const resp = await fetch('/api/auth/change-password', {
      method: 'POST', headers: headers(),
      body: JSON.stringify({ currentPassword: current, newPassword: next }),
    });
    const body = await resp.json();
    if (!resp.ok) { showErrorToast((body && body.error) || 'Could not change password'); return; }
    showSuccessToast('Password changed successfully');
    f.reset();
  } catch (e) {
    showErrorToast('Could not change password');
  }
});

/* ── Settings ── */
async function saveSettingsForm(formEl, buttonText) {
  const fd = new FormData(formEl);
  const data = Object.fromEntries(fd.entries());
  // Handle checkboxes: if checked, value is "on", convert to boolean
  formEl.querySelectorAll('input[type="checkbox"]').forEach(cb => {
    data[cb.name] = cb.checked;
  });
  // Merge with existing settings so we don't lose other fields
  const existing = await fetch('/api/settings', { headers: headers() }).then(r => r.json()).catch(() => ({}));
  const merged = { ...existing, ...data };
  await fetch('/api/settings', { method: 'PUT', headers: headers(), body: JSON.stringify(merged) });
  const btn = formEl.querySelector('button');
  const original = btn.textContent;
  btn.textContent = 'Saved ✓';
  setTimeout(() => btn.textContent = original, 2000);
}

['#settings-form', '#paystack-form', '#bank-form', '#smtp-form'].forEach(id => {
  document.querySelector(id)?.addEventListener('submit', async (e) => {
    e.preventDefault();
    await saveSettingsForm(e.target);
  });
});

/* ── Ledger ── */
async function loadLedger() {
  const inv = snapshot.invoices || [];
  const pay = snapshot.paystackTransactions || [];
  const typeFilter = document.querySelector('#ledger-type-filter')?.value || '';
  const fromDate = document.querySelector('#ledger-date-from')?.value;
  const toDate = document.querySelector('#ledger-date-to')?.value;
  const entries = [];
  inv.forEach(i => {
    if (typeFilter === 'payment' || typeFilter === 'expense') return;
    const d = new Date(i.createdAt).toISOString().slice(0,10);
    if (fromDate && d < fromDate) return;
    if (toDate && d > toDate) return;
    entries.push({ date: d, type: 'Invoice', ref: i.invoiceNumber, desc: (i.lines||[]).map(l=>l.description).join(', '), total: i.totalKobo, hmo: i.hmoCoverageKobo || 0, paid: i.amountPaidKobo || 0 });
  });
  (pay || []).forEach(p => {
    if (typeFilter === 'invoice' || typeFilter === 'expense') return;
    const d = new Date(p.createdAt).toISOString().slice(0,10);
    if (fromDate && d < fromDate) return;
    if (toDate && d > toDate) return;
    entries.push({ date: d, type: 'Payment', ref: p.reference || p.id, desc: 'Paystack ' + (p.status || 'txn'), total: 0, hmo: 0, paid: p.amountKobo || 0 });
  });
  // Wallet transactions (expenses)
  const wt = (snapshot.walletTransactions || []).filter(t => t.type === 'debit');
  wt.forEach(t => {
    if (typeFilter === 'invoice' || typeFilter === 'payment') return;
    const d = new Date(t.createdAt).toISOString().slice(0,10);
    if (fromDate && d < fromDate) return;
    if (toDate && d > toDate) return;
    entries.push({ date: d, type: 'Expense', ref: t.reason || 'debit', desc: t.description || '', total: 0, hmo: 0, paid: -t.amount });
  });
  entries.sort((a,b) => a.date.localeCompare(b.date) || a.ref.localeCompare(b.ref));
  const totalRevenue = entries.reduce((s,e) => s + e.paid, 0);
  const totalHmo = entries.reduce((s,e) => s + e.hmo, 0);
  const totalInvoiced = entries.reduce((s,e) => s + e.total, 0);
  document.querySelector('#ledger-summary').innerHTML = `
    <article class="stat"><strong>₦${totalInvoiced.toLocaleString()}</strong><span>Invoiced</span></article>
    <article class="stat"><strong>₦${totalHmo.toLocaleString()}</strong><span>HMO covers</span></article>
    <article class="stat"><strong>₦${totalRevenue.toLocaleString()}</strong><span>Collected</span></article>
    <article class="stat"><strong>${entries.length}</strong><span>Entries</span></article>`;
  document.querySelector('#ledger-list').innerHTML = entries.length
    ? entries.map(e => `<article class="card-rich" style="padding:10px 14px"><div style="display:flex;justify-content:space-between;align-items:center"><div><strong style="font-size:13px">${e.ref}</strong><br><span style="font-size:11px;color:var(--text-tertiary)">${e.date} · ${e.type} · ${e.desc}</span></div><div style="text-align:right"><span style="font-size:13px;font-weight:600">₦${e.paid.toLocaleString()}</span>${e.hmo ? `<br><span style="font-size:11px;color:var(--success)">HMO: -₦${e.hmo.toLocaleString()}</span>` : ''}</div></div></article>`).join('')
    : '<p class="hint" style="text-align:center;padding:24px">No ledger entries found.</p>';
}

async function loadSettings() {
  try {
    const resp = await fetch('/api/settings', { headers: headers() });
    const data = await resp.json();
    if (data && Object.keys(data).length > 0) {
      ['settings-form', 'paystack-form', 'bank-form', 'smtp-form'].forEach(formId => {
        const form = document.querySelector(`#${formId}`);
        if (!form) return;
        Object.keys(data).forEach(k => {
          const input = form.querySelector(`[name="${k}"]`);
          if (!input) return;
          if (input.type === 'checkbox') {
            input.checked = !!data[k];
          } else if (data[k] !== undefined && data[k] !== null && data[k] !== '') {
            input.value = data[k];
          }
        });
      });
      // Messaging & Wallet
      const msgEnabled = document.querySelector('#messaging-enabled');
      if (msgEnabled) msgEnabled.checked = !!data.messagingEnabled;
      const senderIdInput = document.querySelector('#sms-sender-id');
      if (senderIdInput) senderIdInput.value = data.smsSenderId || '';
      const balDisp = document.querySelector('#wallet-balance-display');
      if (balDisp) balDisp.textContent = (data.walletBalance ?? 0).toLocaleString();
      currentSettings = data;
    }
  } catch {}
}

/* ── Messaging settings save ── */
document.querySelector('#messaging-enabled')?.addEventListener('change', async (e) => {
  await fetch('/api/settings', {
    method: 'PUT', headers: headers(), body: JSON.stringify({ messagingEnabled: e.target.checked })
  }).then(r => r.json()).then(d => { if (d && d.tenantId) showSuccessToast('Messaging ' + (e.target.checked ? 'enabled' : 'disabled')); }).catch(() => {});
});

/* ── Wallet top-up ── */
document.querySelector('#wallet-topup-btn')?.addEventListener('click', () => {
  const modal = document.querySelector('#wallet-topup-modal');
  if (!modal) return;
  modal.style.cssText = 'position:fixed!important;top:0!important;left:0!important;right:0!important;bottom:0!important;background:rgba(0,0,0,0.7)!important;z-index:99999!important;display:flex!important;align-items:center!important;justify-content:center!important';
  modal.querySelector('.modal-card').style.cssText = 'background:#fff!important;border-radius:12px;padding:24px;min-width:340px;max-width:90vw;box-shadow:0 8px 40px rgba(0,0,0,0.2);position:relative;z-index:100000';
  document.querySelector('#wallet-topup-amount').value = 5000;
});

/* ── Wallet transactions link ── */
document.querySelector('#wallet-transactions-link')?.addEventListener('click', (e) => {
  e.preventDefault();
  // Switch to Ledger tab with Expense filter
  document.querySelectorAll('.sidebar-item').forEach(item => item.classList.remove('active'));
  document.querySelectorAll('.tab-panel').forEach(item => item.classList.remove('active'));
  document.querySelector('[data-tab="ledger"]')?.classList.add('active');
  document.querySelector('#ledger')?.classList.add('active');
  document.querySelector('#ledger-type-filter').value = 'expense';
  localStorage.setItem('clinic_active_tab', 'ledger');
  loadLedger();
});

/* ── SMS Sender ID save ── */
document.querySelector('#sms-sender-id')?.addEventListener('change', async (e) => {
  const v = e.target.value.trim();
  await fetch('/api/settings', {
    method: 'PUT', headers: headers(), body: JSON.stringify({ smsSenderId: v || undefined })
  }).then(r => r.json()).then(d => { if (d && d.tenantId) showSuccessToast('Sender ID saved'); }).catch(() => {});
});

/* ── Notification Templates ── */
let currentSettings = {};

document.querySelector('#template-form')?.addEventListener('submit', async (e) => {
  e.preventDefault();
  const fd = new FormData(e.target);
  const key = fd.get('templateKey');
  const body = fd.get('templateBody');
  try {
    const resp = await fetch('/api/settings', { headers: headers() });
    currentSettings = await resp.json();
    currentSettings.notificationTemplates = currentSettings.notificationTemplates || {};
    currentSettings.notificationTemplates[key] = body;
    await fetch('/api/settings', { method: 'PUT', headers: headers(), body: JSON.stringify(currentSettings) });
    renderTemplates();
  } catch {}
});

function renderTemplates() {
  const templates = currentSettings.notificationTemplates || {};
  const container = document.querySelector('#template-preview');
  const keys = Object.keys(templates);
  if (keys.length === 0) {
    container.innerHTML = '<p class="detail-empty">No templates saved yet.</p>';
    return;
  }
  container.innerHTML = keys.map(k =>
    `<div class="card-rich"><small style="color:var(--text-quaternary);text-transform:uppercase;letter-spacing:.05em">${k.replace(/_/g,' ')}</small><p style="font-size:.82rem;color:var(--text-secondary);margin:4px 0 0">${escapeHtml(templates[k]).substring(0, 120)}${templates[k].length > 120 ? '…' : ''}</p></div>`
  ).join('');
}

/* ── Message Log ── */
async function loadMessageLog() {
  try {
    const resp = await fetch('/api/messages', { headers: headers() });
    const msgs = await resp.json();
    const container = document.querySelector('#message-log-list');
    if (!msgs || msgs.length === 0) {
      container.innerHTML = '<p class="detail-empty">No messages sent yet.</p>';
      return;
    }
    container.innerHTML = msgs.map(m =>
      `<div class="card-rich"><h4 style="margin:0 0 2px;font-size:.85rem;">${escapeHtml(m.subject || m.channel)}</h4><p style="margin:0;font-size:.78rem;color:var(--text-tertiary)">${m.channel} → ${escapeHtml(m.recipient)} · ${m.status}${m.sentAt ? ' · ' + new Date(m.sentAt).toLocaleString() : ''}</p></div>`
    ).join('');
  } catch {}
}

/* ── Reports ── */
document.querySelector('#report-filter')?.addEventListener('submit', async (e) => {
  e.preventDefault();
  await loadReport();
});

document.querySelector('#export-csv')?.addEventListener('click', async () => {
  const from = document.querySelector('#report-filter [name="from"]').value;
  const to = document.querySelector('#report-filter [name="to"]').value;
  const qs = new URLSearchParams();
  if (from) qs.set('from', from);
  if (to) qs.set('to', to);
  const resp = await fetch(`/api/reports/revenue?${qs}`, { headers: headers() });
  const report = await resp.json();
  if (!report.daily || report.daily.length === 0) return;
  let csv = 'Date,Revenue (NGN),Transactions\n';
  csv += report.daily.map(d => `${d.date},${(d.totalKobo).toFixed(2)},${d.count}`).join('\n');
  csv += `\n\nTotal,${(report.totalRevenueKobo).toFixed(2)},${report.totalInvoices}`;
  const blob = new Blob([csv], { type: 'text/csv' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url; a.download = 'revenue-report.csv'; a.click();
  URL.revokeObjectURL(url);
});

/* ── Data backup export ── */
async function exportData(format) {
  const result = document.querySelector('#export-result');
  result.textContent = 'Exporting...';
  try {
    const resp = await fetch(`/api/backup/json`, { headers: headers() });
    const body = await resp.json();
    if (!body.ok) { result.textContent = 'Export failed'; return; }
    
    if (format === 'csv') {
      const data = body.data;
      let csv = '=== PATIENTS ===\nFirst Name,Last Name,Phone,Email,Gender,DOB,Blood Group,Address,City\n';
      csv += (data.patients || []).map(p => 
        `"${p.firstName}","${p.lastName || ''}","${p.phone}","${p.email || ''}","${p.gender || ''}","${p.dob || ''}","${p.bloodGroup || ''}","${p.address || ''}","${p.city || ''}"`
      ).join('\n');
      csv += '\n\n=== APPOINTMENTS ===\nService,Status,Date,Branch\n';
      csv += (data.appointments || []).map(a => 
        `"${a.serviceName}","${a.status}","${a.startsAt}","${a.branchId}"`
      ).join('\n');
      downloadBlob(csv, `clinic-backup-${new Date().toISOString().slice(0,10)}.csv`, 'text/csv');
    } else {
      downloadBlob(JSON.stringify(body.data, null, 2), `clinic-backup-${new Date().toISOString().slice(0,10)}.json`, 'application/json');
    }
    result.textContent = `✅ Exported ${(body.data.patients || []).length} patients, ${(body.data.appointments || []).length} appointments, ${(body.data.encounters || []).length} encounters, ${(body.data.invoices || []).length} invoices, ${(body.data.services || []).length} services, ${(body.data.members || []).length} staff, ${(body.data.hmoInsurances || []).length} HMOs, ${(body.data.referrals || []).length} referrals`;
  } catch (e) {
    result.textContent = `❌ ${e.message}`;
  }
}

function downloadBlob(content, filename, type) {
  const blob = new Blob([content], { type });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url; a.download = filename; a.click();
  URL.revokeObjectURL(url);
}

document.querySelector('#export-json-btn')?.addEventListener('click', () => exportData('json'));
document.querySelector('#export-csv-btn')?.addEventListener('click', () => exportData('csv'));

async function loadReport() {
  const from = document.querySelector('#report-filter [name="from"]').value;
  const to = document.querySelector('#report-filter [name="to"]').value;
  const qs = new URLSearchParams();
  if (from) qs.set('from', from);
  if (to) qs.set('to', to);
  try {
    const resp = await fetch(`/api/reports/revenue?${qs}`, { headers: headers() });
    const report = await resp.json();
    if (!report) return;

    // Summary cards
    const revenueKobo = report.totalRevenueKobo || 0;
    const withDefault = (v, d=0) => (v ?? d);
    document.querySelector('#report-summary').innerHTML = [
      { label: 'Total Revenue', value: `₦${(withDefault(revenueKobo)).toLocaleString()}` },
      { label: 'Total Invoices', value: withDefault(report.totalInvoices) },
      { label: 'Paid', value: withDefault(report.paidInvoices) },
      { label: 'Unpaid', value: withDefault(report.unpaidInvoices) },
    ].map(s => `<div class="report-stat-card"><strong>${s.value}</strong><span>${s.label}</span></div>`).join('');

    // Chart bars
    const daily = report.daily || [];
    if (daily.length === 0) {
      document.querySelector('#report-chart').innerHTML = '<p class="detail-empty">No revenue data for this period.</p>';
      document.querySelector('#report-tbody').innerHTML = '<tr><td colspan="3" class="detail-empty">No data</td></tr>';
      return;
    }
    const maxVal = Math.max(...daily.map(d => d.totalKobo), 1);
    document.querySelector('#report-chart').innerHTML = daily.map(d =>
      `<div class="bar" style="height:${Math.max((d.totalKobo / maxVal) * 180, 4)}px">
        <span class="bar-tooltip">₦${d.totalKobo.toLocaleString()} · ${d.count} txns</span>
        <span class="bar-label">${new Date(d.date + 'T00:00:00').toLocaleDateString(undefined, { month: 'short', day: 'numeric' })}</span>
      </div>`
    ).join('');

    // Table
    document.querySelector('#report-tbody').innerHTML = daily.map(d =>
      `<tr><td>${new Date(d.date + 'T00:00:00').toLocaleDateString()}</td><td>₦${d.totalKobo.toLocaleString()}</td><td>${d.count}</td></tr>`
    ).join('');
  } catch {}
}

/* ── Paystack payment in billing ── */
document.addEventListener('click', async (e) => {
  const payBtn = e.target.closest('[data-paystack]');
  const patientPayBtn = e.target.closest('[data-patient-paystack]');
  const invoiceId = payBtn?.dataset?.paystack || patientPayBtn?.dataset?.patientPaystack;
  if (payBtn || patientPayBtn) {
    try {
      const resp = await fetch('/api/payments/initialize', {
        method: 'POST', headers: headers(),
        body: JSON.stringify({ invoiceId }),
      });
      const data = await resp.json();
      if (!resp.ok) {
        alert(data.error || 'Payment initialization failed');
        return;
      }
      if (data.authorizationUrl) {
        window.location.href = data.authorizationUrl;
        return;
      }
      if (data.reference) {
        alert(`Payment ref: ${data.reference}\nAmount: ₦${(data.amountKobo || 0).toLocaleString()}\nRedirect URL: ${data.authorizationUrl || 'NONE'}`);
        if (data.authorizationUrl) {
          window.location.href = data.authorizationUrl;
        }
        await refresh();
      }
    } catch (err) {
      alert('Payment initialization failed');
    }
  }
});

loadFromToken();
bindOfflineControls();
if ('serviceWorker' in navigator) {
  // TASK-039: register with updateViaCache:'none' so the SW script byte-for-byte
  // check always fetches the latest worker (never a stale 14400s-cached shell).
  navigator.serviceWorker.register('/sw.js', { updateViaCache: 'none' }).catch(() => {});
}
window.addEventListener('online', async () => {
  try {
    await syncNow(headers);
    await refresh();
  } catch {
    await renderOfflinePanel({ headers, onRefreshed: refresh });
  }
});
if ('serviceWorker' in navigator && 'sync' in window.ServiceWorkerRegistration.prototype) {
  navigator.serviceWorker.ready.then((reg) => reg.sync.register('clinic-sync')).catch(() => {});
}

async function submitOrQueue(form, { entityType, endpoint, payload, errorEl }) {
  const notice = document.querySelector('#offline-notice');
  try {
    if (isBrowserOffline()) throw new Error('offline');
    const response = await fetch(endpoint, { method: 'POST', headers: headers(), body: JSON.stringify(payload) });
    const body = await response.json().catch(() => ({}));
    if (!response.ok) {
      const err = new Error(body.error || 'Request failed');
      err.clientError = response.status < 500;
      if (errorEl) errorEl.textContent = err.message;
      throw err;
    }
    if (notice) notice.textContent = '';
    if (errorEl) errorEl.textContent = '';
    form.reset();
    await refresh();
    return { ok: true, body };
  } catch (error) {
    if (error.clientError) return { ok: false };
    await queueCreate({ tenantId, entityType, payload, endpoint });
    if (notice) notice.textContent = 'Saved offline. It will sync when internet returns.';
    form.reset();
    await renderOfflinePanel({ headers, onRefreshed: refresh });
    return { queued: true };
  }
}
