/**
 * Driver subscription plan invoices: every plan purchase and top-up records its TI-series tax invoice in
 * crm_plan_invoices, with its place of supply from the driver's base city (an unlisted city waits for staff),
 * and the GSTR-1 register reports it. Migration 49's backfill recovers invoices recorded only in ledger notes.
 * Runs against a disposable database whose name ends in _test (migrations up to 49):
 *
 *   DATABASE_URL=postgresql://localhost/biharcabs_crm_test npx tsx --test src/tests/plan-invoices.integration.ts
 */
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert';
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { query, withTransaction, getDbPool } from '../lib/db';
import { hashPassword } from '../lib/auth';
import { activateDriverPlanFromPayment } from '../lib/driver-plans';
import { listDocumentsAwaitingPlaceOfSupply, setDocumentPlaceOfSupply } from '../lib/place-of-supply';
import { formatReportAsCsv, getGstr1Register, resolveDateRange } from '../lib/financial-reports';

const dbName = new URL(process.env.DATABASE_URL || 'postgresql://x/none').pathname.slice(1);
if (!dbName.endsWith('_test')) throw new Error(`Refusing to run: ${dbName} is not a _test database.`);

const RUN = crypto.randomBytes(3).toString('hex');
const UNLISTED_CITY = `Plantown${RUN}`;
let seq = 0;
let adminId = 0;
let planId = 0;
const PLAN_CODE = `PT${RUN}`.toUpperCase();
const PLAN_NAME = `Plan test ${RUN}`;

async function newDriver(baseCity: string | null, name: string) {
  const phone = `9158${String(Date.now()).slice(-6)}${String(seq++).padStart(2, '0')}`;
  return Number((await query(
    `INSERT INTO crm_drivers (phone, whatsapp_phone, full_name, base_city, onboarding_status, rating, total_trips_completed)
     VALUES ($1, $1, $2, $3, 'APPROVED_ACTIVE', 4.5, 10) RETURNING id`, [phone, name, baseCity]
  )).rows[0].id);
}

/** A pending plan row for the driver, activated as the Razorpay webhook would after an exact payment. */
async function buyPlan(driverId: number, amountPaid: number) {
  const dp = await query(
    `INSERT INTO crm_driver_plans (driver_id, plan_id, plan_code, plan_name, allowed_trip_types, status)
     VALUES ($1, $2, $3, $4, ARRAY['LOCAL'], 'PENDING_PAYMENT') RETURNING id`,
    [driverId, planId, PLAN_CODE, PLAN_NAME]
  );
  const ref = `pay_${RUN}_${seq++}`;
  const result = await withTransaction((client) => activateDriverPlanFromPayment(client, Number(dp.rows[0].id), amountPaid, ref));
  const invoice = (await query(`SELECT * FROM crm_plan_invoices WHERE invoice_number = $1`, [result.invoiceNumber])).rows[0];
  return { result, invoice, ref };
}

const num = (v: any) => Number(v);

before(async () => {
  const { hash, salt } = hashPassword(crypto.randomBytes(12).toString('hex'));
  adminId = Number((await query(
    `INSERT INTO crm_admin_users (email, password_hash, salt, full_name, role, is_active) VALUES ($1, $2, $3, 'Plan Tester', 'FINANCE_MANAGER', false) RETURNING id`,
    [`plan-${RUN}@example.test`, hash, salt]
  )).rows[0].id);
  planId = Number((await query(
    `INSERT INTO crm_subscription_plans (code, name, price_incl_gst, gst_pct, allowed_trip_types, is_active)
     VALUES ($1, $2, 1180, 18, ARRAY['LOCAL'], false) RETURNING id`, [PLAN_CODE, PLAN_NAME]
  )).rows[0].id);
});
after(async () => {
  await getDbPool().end();
});

describe('plan invoices', () => {
  let patnaDriver = 0;
  let purchase: Awaited<ReturnType<typeof buyPlan>>;
  let topUp: Awaited<ReturnType<typeof buyPlan>>;
  let unlisted: Awaited<ReturnType<typeof buyPlan>>;

  it('a purchase records its TI invoice with the GST split for the driver\'s base city', async () => {
    patnaDriver = await newDriver('Patna', `Plan Driver ${RUN}`);
    purchase = await buyPlan(patnaDriver, 1180);
    const i = purchase.invoice;
    assert.ok(i, 'invoice row written');
    assert.match(i.invoice_number, /^TI\d{4}\d{6}$/);
    assert.strictEqual((await query(`SELECT 1 FROM crm_invoices WHERE invoice_number = $1`, [i.invoice_number])).rowCount, 0, 'not a ride invoice');
    assert.strictEqual(i.purchase_type, 'PURCHASE');
    assert.strictEqual(num(i.driver_plan_id), purchase.result.activePlanId);
    assert.strictEqual(i.plan_name, PLAN_NAME);
    assert.strictEqual(i.payment_reference, purchase.ref);
    assert.strictEqual(num(i.gst_pct), 18);
    assert.strictEqual(num(i.taxable_value), 1000);
    assert.strictEqual(num(i.tax_amount), 180);
    assert.strictEqual(num(i.total_amount), 1180);
    assert.strictEqual(i.place_of_supply_code, '10');
    assert.strictEqual(i.place_of_supply_basis, 'DRIVER_BASE_CITY');
    assert.deepStrictEqual([num(i.cgst_amount), num(i.sgst_amount), num(i.igst_amount)], [90, 90, 0]);
  });

  it('a top-up gets its own invoice on the live plan', async () => {
    topUp = await buyPlan(patnaDriver, 590);
    const i = topUp.invoice;
    assert.ok(i, 'top-up invoice row written');
    assert.notStrictEqual(i.invoice_number, purchase.invoice.invoice_number);
    assert.strictEqual(i.purchase_type, 'TOPUP');
    assert.strictEqual(num(i.driver_plan_id), purchase.result.activePlanId, 'belongs to the plan that was topped up');
    assert.deepStrictEqual([num(i.taxable_value), num(i.tax_amount), num(i.total_amount)], [500, 90, 590]);
    assert.deepStrictEqual([num(i.cgst_amount), num(i.sgst_amount), num(i.igst_amount)], [45, 45, 0]);
  });

  it('an unlisted base city is not guessed: the invoice waits, and staff choose the state', async () => {
    const d = await newDriver(UNLISTED_CITY, `Far Driver ${RUN}`);
    unlisted = await buyPlan(d, 1180);
    assert.strictEqual(unlisted.invoice.place_of_supply_code, null);
    assert.strictEqual(unlisted.invoice.cgst_amount, null);

    // The list shows the 200 oldest waiting documents; the shared test database may hold more, so date this one first.
    await query(`UPDATE crm_plan_invoices SET created_at = '2000-01-01T00:00:00+05:30' WHERE id = $1`, [unlisted.invoice.id]);
    const waiting = (await listDocumentsAwaitingPlaceOfSupply()).find((x) => x.kind === 'PI' && x.id === num(unlisted.invoice.id));
    assert.ok(waiting, 'listed for staff');
    assert.strictEqual(waiting!.bookingCode, null);
    assert.strictEqual(waiting!.driverName, `Far Driver ${RUN}`);
    assert.strictEqual(waiting!.pickupCity, UNLISTED_CITY);
    assert.strictEqual(waiting!.tax, 180);

    const set = await setDocumentPlaceOfSupply({ kind: 'PI', id: num(unlisted.invoice.id), stateCode: '19', rememberCity: false, adminId });
    assert.deepStrictEqual(set.split, { supplyType: 'INTER_STATE', cgst: 0, sgst: 0, igst: 180 });
    const after = (await query(`SELECT * FROM crm_plan_invoices WHERE id = $1`, [unlisted.invoice.id])).rows[0];
    assert.strictEqual(after.place_of_supply_code, '19');
    assert.strictEqual(after.place_of_supply_basis, 'STAFF');
    assert.strictEqual(num(after.place_of_supply_set_by), adminId);
    await assert.rejects(
      setDocumentPlaceOfSupply({ kind: 'PI', id: num(unlisted.invoice.id), stateCode: '10', rememberCity: false, adminId }),
      /already has its place of supply/
    );
  });

  it('the GSTR-1 register and its CSV include plan invoices, with the plan SAC left PENDING until set', async () => {
    const report = await getGstr1Register(resolveDateRange(null, null));
    const mine = report.rows.filter((r) => [purchase.invoice.invoice_number, topUp.invoice.invoice_number].includes(r.invoice_number));
    assert.strictEqual(mine.length, 2);
    const old = await getGstr1Register({ from: '2000-01-01', to: '2000-01-01' });
    assert.ok(old.rows.some((r) => r.invoice_number === unlisted.invoice.invoice_number && r.place_of_supply_code === '19' && r.igst_amount === 180),
      'filtered by invoice date, with the state staff chose');
    for (const r of mine) {
      assert.strictEqual(r.document_type, 'DRIVER_PLAN');
      assert.strictEqual(r.supply_type, 'B2C');
      assert.strictEqual(r.booking_code, '');
      assert.strictEqual(r.hsn_sac, 'PENDING', 'never the ride SAC');
    }
    const p = mine.find((r) => r.invoice_number === purchase.invoice.invoice_number)!;
    assert.strictEqual(p.customer_name, `Plan Driver ${RUN}`);
    assert.strictEqual(p.origin_city, 'Patna');
    assert.deepStrictEqual([p.taxable_value, p.cgst_amount, p.sgst_amount, p.igst_amount, p.total_tax, p.invoice_total], [1000, 90, 90, 0, 180, 1180]);
    assert.ok(report.summary.plan_invoice_count >= 2);

    const csv = formatReportAsCsv('gstr1', report).csv;
    const lines = csv.split('\r\n');
    const header = lines[0];
    assert.ok(header.startsWith('Invoice Number,Invoice Date,Booking Code,'), 'existing columns unchanged');
    assert.ok(header.endsWith('Invoice Total (INR),Document Type,"Platform Charge, no GST (INR)"'), 'new columns appended');
    const line = lines.find((l) => l.startsWith(purchase.invoice.invoice_number))!;
    assert.ok(line.endsWith('Driver plan,0'), 'a plan invoice has no platform charge');
  });

  it('migration 49 recovers an invoice recorded only in the ledger notes, exactly', async () => {
    const before = topUp.invoice;
    await query(`DELETE FROM crm_plan_invoices WHERE id = $1`, [before.id]);
    const sql = fs.readFileSync(path.join(__dirname, '../../../crm-design/49_plan_invoices.sql'), 'utf8');
    await query(sql);
    const r = (await query(`SELECT * FROM crm_plan_invoices WHERE invoice_number = $1`, [before.invoice_number])).rows[0];
    assert.ok(r, 'recovered');
    for (const k of ['driver_plan_id', 'driver_id', 'plan_name', 'purchase_type', 'payment_reference', 'gst_pct', 'taxable_value',
      'tax_amount', 'total_amount', 'place_of_supply_code', 'place_of_supply_basis', 'cgst_amount', 'sgst_amount', 'igst_amount']) {
      assert.strictEqual(String(r[k]), String(before[k]), k);
    }
    // Running it again changes nothing.
    const count = async () => Number((await query(`SELECT COUNT(*) FROM crm_plan_invoices`)).rows[0].count);
    const n = await count();
    await query(sql);
    assert.strictEqual(await count(), n);
  });
});
