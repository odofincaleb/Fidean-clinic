import 'dotenv/config';
import bcrypt from 'bcryptjs';
import { getClinicRepository } from '../repositories/index.js';

// Seed staging demo logins (pharmacist + doctor) with working passwords, plus a
// ready-to-dispense prescription for the pharmacist to click through.
const repo = getClinicRepository();

// Find the tenant by slug.
const tenants = await repo.listTenants();
const tenant = tenants.find((t) => t.slug === 'pharmatest');
if (!tenant) throw new Error('pharmatest tenant not found');

console.log('tenant:', tenant.id, tenant.slug);

const PASSWORD = process.env.SEED_PASSWORD || 'PharmDemo123!';

// Branches + members
const branches = await repo.listBranches(tenant.id);
const branch = branches[0];
console.log('branch:', branch.id, branch.name);

async function ensureLogin(email, role, displayName) {
  const existing = await repo.findMembershipByEmail(tenant.id, email);
  let member = existing;
  if (!member) {
    member = await repo.addMember({ tenantId: tenant.id, email, role, displayName });
  }
  let user = await repo.findUserByEmail(email);
  if (!user) {
    const passwordHash = await bcrypt.hash(PASSWORD, 10);
    user = await repo.createUser({ email, passwordHash, displayName });
  }
  // Link user to membership if not already
  const current = await repo.getMember(member.id);
  if (!current || !current.userId) {
    await repo.linkUserToMembership(member.id, user.id);
  }
  await repo.updateMember(member.id, { status: 'active' });
  const saved = await repo.getMember(member.id);
  console.log(`login ready: ${email} / ${PASSWORD} (role=${saved?.role}, active=${saved?.status})`);
  return saved;
}

const pharmacist = await ensureLogin('pharm@pharmatest.com', 'pharmacist', 'Demo Pharmacist');
const doctor = await ensureLogin('doctor2@pharmatest.com', 'doctor', 'Demo Doctor');

// Ensure a patient exists
const patients = await repo.listPatients(tenant.id);
let patient = patients[0];
if (!patient) {
  patient = await repo.createPatient({ tenantId: tenant.id, firstName: 'Kelechi', lastName: 'Okoro', phone: '+2348021234567' });
}
console.log('patient:', patient.id, patient.firstName);

// Ensure inventory item
const items = await repo.listInventoryItems(tenant.id);
let paracetamol = items.find((i) => i.name.toLowerCase().includes('paracetamol'));
if (!paracetamol) {
  paracetamol = await repo.createInventoryItem({
    tenantId: tenant.id,
    name: 'Paracetamol 500mg',
    currentStock: 40,
    reorderLevel: 5,
    unitCostKobo: 5000,
    sellingPriceKobo: 10000,
  });
}
console.log('inventory:', paracetamol.id, `${paracetamol.name} stock=${paracetamol.currentStock}`);

let amoxicillin = items.find((i) => i.name.toLowerCase().includes('amoxil'));
if (!amoxicillin) {
  amoxicillin = await repo.createInventoryItem({
    tenantId: tenant.id,
    name: 'Amoxicillin 500mg',
    currentStock: 25,
    reorderLevel: 5,
    unitCostKobo: 8000,
    sellingPriceKobo: 15000,
  });
}
console.log('inventory:', amoxicillin.id, `${amoxicillin.name} stock=${amoxicillin.currentStock}`);

// Open encounter + issued prescription ready to dispense (partial qty for demo)
const encounter = await repo.createEncounter({
  tenantId: tenant.id,
  branchId: branch.id,
  patientId: patient.id,
  doctorMemberId: doctor.id,
  reason: 'Malaria symptoms',
  diagnosis: 'Uncomplicated malaria',
  clinicalNotes: 'Demo prescription ready to dispense in Pharmacy.',
});
const rx = await repo.createPrescription({
  tenantId: tenant.id,
  encounterId: encounter.id,
  patientId: patient.id,
  doctorMemberId: doctor.id,
  items: [
    { medication: 'Paracetamol 500mg', quantity: 10, dosage: '1 tablet 8hrly', frequency: '8 hourly', duration: '5 days', inventoryItemId: paracetamol.id },
    { medication: 'Amoxicillin 500mg', quantity: 7, dosage: '1 capsule 12hrly', frequency: '12 hourly', duration: '7 days', inventoryItemId: amoxicillin.id },
  ],
});
const issued = await repo.issuePrescription(rx.id);
console.log('prescription:', rx.id, 'status=', issued.status, 'items=', issued.items.length);

await repo.close();
console.log('SEED DONE');
