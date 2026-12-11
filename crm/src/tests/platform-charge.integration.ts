/**
 * The ride's flat platform charge on the tax invoice: billed on its own line without GST, outside the
 * taxable value, so the taxable value carries exactly the ride GST rate (owner decision 11 Dec 2026, pending
 * BiharCabs' CA). Runs against a disposable database whose name ends in _test (migrations up to 51):
 *
 *   DATABASE_URL=postgresql://localhost/biharcabs_crm_test npx tsx --test src/tests/platform-charge.integration.ts
 */
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert';
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import zlib from 'zlib';
import { query, getDbPool } from '../lib/db';
import { getAllSettings, getSplitRules, updateSetting } from '../lib/settings';
import { splitPreGstFare } from '../lib/fare-split';
import { completeTripAndSettle } from '../lib/billing';
import { gstDocumentPdf } from '../lib/gst-pdf';
import { formatReportAsCsv, getGstr1Register, resolveDateRange } from '../lib/financial-reports';

const dbName = new URL(process.env.DATABASE_URL || 'postgresql://x/none').pathname.slice(1);
if (!dbName.endsWith('_test')) throw new Error(`Refusing to run: ${dbName} is not a _test database.`);

const RUN = crypto.randomBytes(3).toString('hex');
const GSTIN_BIHAR = '10ABCDE1234F1Z5'; // well formed, not a real registration
let seq = 0;
let driverId = 0;
let originalCompany: any;

/** A Patna ride priced by the booking formula from a pre-GST fare, settled with the fare paid in cash. */
async function settle(preGstFare: number, tollParking = 0) {
  const rules = await getSplitRules();
  const s = splitPreGstFare(preGstFare, rules);
  const cu = await query(`INSERT INTO crm_customers (phone, full_name) VALUES ($1, 'Fee Customer') RETURNING id`,
    [`9157${String(Date.now()).slice(-6)}${String(seq++).padStart(2, '0')}`]);
  const b = await query(
    `INSERT INTO crm_bookings (booking_code, customer_id, assigned_driver_id, trip_type, origin_city, destination_city, pickup_address, pickup_date, pickup_time,
       wp_vehicle_code, customer_total_fare, ride_gst_amount, tech_fee_amount, platform_commission_amount, driver_payout_amount, commission_amount,
       applied_gst_pct, applied_commission_pct, booking_status)
     VALUES ($1, $2, $3, 'oneway', 'Patna', 'Gaya', 'Main Road', CURRENT_DATE, '10:00', 'sedan', $4, $5, $6, $7, $8, $9, $10, $11, 'TRIP_IN_PROGRESS') RETURNING id`,
    [`BC-F${RUN}${seq++}`, cu.rows[0].id, driverId, s.customerTotalFare, s.rideGstAmount, s.techFeeAmount, s.platformCommission,
      s.driverGrossEarnings, s.totalCompanyDuesZ, rules.ride_fare_gst_pct, rules.platform_commission_pct]
  );
  const total = s.customerTotalFare + tollParking;
  await completeTripAndSettle({ bookingId: Number(b.rows[0].id), tollParking, cashCollectedByDriver: total });
  const invoice = (await query(`SELECT * FROM crm_invoices WHERE booking_id = $1`, [b.rows[0].id])).rows[0];
  return { split: s, rules, invoice, bookingId: Number(b.rows[0].id) };
}

/** The text a pdfkit PDF draws: its content streams inflated, hex strings decoded. */
function pdfText(buffer: Buffer): string {
  const raw = buffer.toString('latin1');
  let out = '';
  for (const m of raw.matchAll(/stream\r?\n([\s\S]*?)\r?\nendstream/g)) {
    let content: string;
    try { content = zlib.inflateSync(Buffer.from(m[1], 'latin1')).toString('latin1'); } catch { continue; }
    for (const h of content.matchAll(/<([0-9a-fA-F]+)>/g)) out += Buffer.from(h[1], 'hex').toString('latin1');
    for (const t of content.matchAll(/\(((?:\\.|[^\\)])*)\)/g)) out += t[1];
    out += '\n';
  }
  return out;
}

const n = (v: any) => Number(v);

before(async () => {
  originalCompany = (await getAllSettings(true)).company_billing_info;
  const phone = `9156${String(Date.now()).slice(-6)}${String(seq++).padStart(2, '0')}`;
  driverId = Number((await query(
    `INSERT INTO crm_drivers (phone, whatsapp_phone, full_name, base_city, onboarding_status, rating, total_trips_completed, security_reserve_balance)
     VALUES ($1, $1, 'Fee Driver', 'Patna', 'APPROVED_ACTIVE', 4.5, 10, 100000) RETURNING id`, [phone]
  )).rows[0].id);
});
after(async () => {
  if (originalCompany !== undefined) await updateSetting('company_billing_info', originalCompany);
  await getDbPool().end();
});

describe('platform charge on the ride invoice', () => {
  let ride: Awaited<ReturnType<typeof settle>>;

  it('is outside the taxable value, so GST is exactly the ride rate of the taxable value', async () => {
    ride = await settle(1000);
    const { invoice: i, split: s, rules } = ride;
    assert.ok(s.techFeeAmount > 0, 'the policy has a platform charge');
    assert.strictEqual(n(i.platform_charge_amount), s.techFeeAmount);
    assert.strictEqual(n(i.subtotal), 1000, 'taxable value is the ride fare only');
    assert.strictEqual(n(i.tax_amount), s.rideGstAmount);
    assert.strictEqual(n(i.tax_amount), Math.round(1000 * rules.ride_fare_gst_pct) / 100);
    assert.strictEqual(n(i.total_amount), s.customerTotalFare, 'the customer pays what was quoted');
    assert.strictEqual(Math.round((n(i.subtotal) + n(i.tax_amount) + n(i.platform_charge_amount)) * 100) / 100, n(i.total_amount));
    assert.strictEqual(n(i.cgst_amount) + n(i.sgst_amount), n(i.tax_amount));
    assert.deepStrictEqual(i.line_items, [
      { description: 'Cab Fare (Patna to Gaya)', amount: s.customerTotalFare - s.techFeeAmount },
      { description: 'Platform Charge (no GST)', amount: s.techFeeAmount },
    ]);
  });

  it('with tolls: tolls and the charge both stay outside the taxable value', async () => {
    const { invoice: i, split: s } = await settle(1000, 120);
    assert.strictEqual(n(i.subtotal), 1000);
    assert.strictEqual(n(i.tax_amount), s.rideGstAmount);
    assert.strictEqual(n(i.total_amount), s.customerTotalFare + 120);
  });

  it('the PDF prints the true rate and the charge on its own line', async () => {
    try {
      await updateSetting('company_billing_info', { ...originalCompany, gstin: GSTIN_BIHAR });
      const text = pdfText((await gstDocumentPdf('TI', n(ride.invoice.id))).buffer);
      const half = ride.rules.ride_fare_gst_pct / 2;
      assert.ok(text.includes(`CGST @ ${half}%`), `CGST at ${half}%`);
      assert.ok(text.includes(`SGST @ ${half}%`), `SGST at ${half}%`);
      assert.ok(!text.includes('2.48%'), 'not the old 4.95% rate');
      assert.ok(text.includes('Platform charge (no GST)'));
      assert.ok(!text.includes('incl. tolls'), 'the charge is not shown as tolls');
    } finally {
      await updateSetting('company_billing_info', originalCompany);
    }
  });

  it('the GSTR-1 register and CSV carry the charge in its own column', async () => {
    const report = await getGstr1Register(resolveDateRange(null, null));
    const r = report.rows.find((x) => x.invoice_number === ride.invoice.invoice_number)!;
    assert.ok(r);
    assert.strictEqual(r.taxable_value, 1000);
    assert.strictEqual(r.untaxed_charges, ride.split.techFeeAmount);
    const lines = formatReportAsCsv('gstr1', report).csv.split('\r\n');
    assert.ok(lines[0].endsWith('Document Type,"Platform Charge, no GST (INR)"'));
    assert.ok(lines.find((l) => l.startsWith(ride.invoice.invoice_number))!.endsWith(`Ride,${ride.split.techFeeAmount}`));
  });

  it('the register reports the SAC printed on invoices, and PENDING (never another code) when it is not set', async () => {
    const own = async () => (await getGstr1Register(resolveDateRange(null, null))).rows.find((x) => x.invoice_number === ride.invoice.invoice_number)!;
    try {
      await updateSetting('company_billing_info', { ...originalCompany, hsn_sac: '996601' });
      assert.strictEqual((await own()).hsn_sac, '996601');
      await updateSetting('company_billing_info', { ...originalCompany, hsn_sac: '' });
      assert.strictEqual((await own()).hsn_sac, 'PENDING');
      const { hsn_sac: _omit, ...withoutSac } = originalCompany;
      await updateSetting('company_billing_info', withoutSac);
      assert.strictEqual((await own()).hsn_sac, 'PENDING');
    } finally {
      await updateSetting('company_billing_info', originalCompany);
    }
  });

  it('migration 51 counts invoices issued with the charge inside the taxable value, and changes none', async () => {
    // An invoice as issued before this change: Rs 1,010 taxable, Rs 50 GST.
    const { bookingId, invoice } = await settle(1000);
    await query(`UPDATE crm_invoices SET subtotal = 1010, platform_charge_amount = 0 WHERE id = $1`, [invoice.id]);
    const sql = fs.readFileSync(path.join(__dirname, '../../../crm-design/51_invoice_platform_charge.sql'), 'utf8');
    const results: any = await query(sql);
    const counted = (Array.isArray(results) ? results : [results]).find((r: any) => r.rows?.[0]?.issued_invoices_with_platform_charge_in_taxable_value !== undefined);
    assert.ok(Number(counted.rows[0].issued_invoices_with_platform_charge_in_taxable_value) >= 1);
    const after = (await query(`SELECT subtotal, platform_charge_amount FROM crm_invoices WHERE booking_id = $1`, [bookingId])).rows[0];
    assert.deepStrictEqual([n(after.subtotal), n(after.platform_charge_amount)], [1010, 0], 'issued invoice left as issued');
  });
});
