/**
 * The P&L reports a ride on the day it was completed, the day its tax invoice is issued, so the P&L and the
 * GSTR-1 export put the same ride in the same period (before, the P&L used the booking date). Runs against a
 * disposable database whose name ends in _test (migrations up to 51):
 *
 *   DATABASE_URL=postgresql://localhost/biharcabs_crm_test npx tsx --test src/tests/pnl-period.integration.ts
 */
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert';
import crypto from 'crypto';
import { query, getDbPool } from '../lib/db';
import { getSplitRules } from '../lib/settings';
import { splitPreGstFare } from '../lib/fare-split';
import { completeTripAndSettle } from '../lib/billing';
import { getGstr1Register, getRevenuePnlReport } from '../lib/financial-reports';

const dbName = new URL(process.env.DATABASE_URL || 'postgresql://x/none').pathname.slice(1);
if (!dbName.endsWith('_test')) throw new Error(`Refusing to run: ${dbName} is not a _test database.`);

const RUN = crypto.randomBytes(3).toString('hex');
let seq = 0;
let driverId = 0;

/** A settled Patna ride (booked, completed and invoiced now), with its booking code and invoice number. */
async function settledRide(preGstFare: number) {
  const rules = await getSplitRules();
  const s = splitPreGstFare(preGstFare, rules);
  const cu = await query(`INSERT INTO crm_customers (phone, full_name) VALUES ($1, 'Period Customer') RETURNING id`,
    [`9158${String(Date.now()).slice(-6)}${String(seq++).padStart(2, '0')}`]);
  const code = `BC-P${RUN}${seq++}`;
  const b = await query(
    `INSERT INTO crm_bookings (booking_code, customer_id, assigned_driver_id, trip_type, origin_city, destination_city, pickup_address, pickup_date, pickup_time,
       wp_vehicle_code, customer_total_fare, ride_gst_amount, tech_fee_amount, platform_commission_amount, driver_payout_amount, commission_amount,
       applied_gst_pct, applied_commission_pct, booking_status)
     VALUES ($1, $2, $3, 'oneway', 'Patna', 'Gaya', 'Main Road', CURRENT_DATE, '10:00', 'sedan', $4, $5, $6, $7, $8, $9, $10, $11, 'TRIP_IN_PROGRESS') RETURNING id`,
    [code, cu.rows[0].id, driverId, s.customerTotalFare, s.rideGstAmount, s.techFeeAmount, s.platformCommission,
      s.driverGrossEarnings, s.totalCompanyDuesZ, rules.ride_fare_gst_pct, rules.platform_commission_pct]
  );
  const bookingId = Number(b.rows[0].id);
  await completeTripAndSettle({ bookingId, tollParking: 0, cashCollectedByDriver: s.customerTotalFare });
  const inv = (await query(`SELECT invoice_number FROM crm_invoices WHERE booking_id = $1`, [bookingId])).rows[0];
  return { bookingId, code, invoiceNumber: inv.invoice_number as string, total: s.customerTotalFare };
}

const day = (rows: any[], d: string) => rows.find((r) => r.day === d);
/** Rides and GMV the P&L reports on one IST day. Earlier runs leave rides in the database, so tests compare counts before and after. */
async function pnlDay(d: string) {
  const r = day((await getRevenuePnlReport({ from: d, to: d })).rows, d);
  return { rides: r ? r.rides_count : 0, gmv: r ? r.gmv : 0 };
}

before(async () => {
  const phone = `9159${String(Date.now()).slice(-6)}${String(seq++).padStart(2, '0')}`;
  driverId = Number((await query(
    `INSERT INTO crm_drivers (phone, whatsapp_phone, full_name, base_city, onboarding_status, rating, total_trips_completed, security_reserve_balance)
     VALUES ($1, $1, 'Period Driver', 'Patna', 'APPROVED_ACTIVE', 4.5, 10, 100000) RETURNING id`, [phone]
  )).rows[0].id);
});
after(async () => { await getDbPool().end(); });

describe('P&L period matches the GSTR-1 invoice date', () => {
  it('a ride booked on 31 March and completed on 1 April falls in April (the new financial year) in both reports', async () => {
    const ride = await settledRide(1000);
    const [march0, april0] = [await pnlDay('1999-03-31'), await pnlDay('1999-04-01')];
    // Booked late on 31 Mar 1999 IST; completed and invoiced early on 1 Apr 1999 IST.
    await query(`UPDATE crm_bookings SET created_at = '1999-03-31T22:00:00+05:30', trip_completed_at = '1999-04-01T01:30:00+05:30' WHERE id = $1`, [ride.bookingId]);
    await query(`UPDATE crm_invoices SET created_at = '1999-04-01T01:30:00+05:30' WHERE booking_id = $1`, [ride.bookingId]);

    const [march1, april1] = [await pnlDay('1999-03-31'), await pnlDay('1999-04-01')];
    assert.strictEqual(march1.rides, march0.rides, 'the booking date no longer places the ride in March');
    assert.strictEqual(april1.rides, april0.rides + 1, 'the P&L reports the ride on its completion day');
    assert.strictEqual(Math.round((april1.gmv - april0.gmv) * 100), Math.round(ride.total * 100));

    const gstr1 = await getGstr1Register({ from: '1999-04-01', to: '1999-04-01' });
    const inv = gstr1.rows.find((r: any) => r.invoice_number === ride.invoiceNumber);
    assert.ok(inv, 'GSTR-1 lists the invoice on the same day');
    assert.strictEqual(inv.invoice_date, '1999-04-01');
  });

  it('a ride with no completion time is reported on its invoice date', async () => {
    const ride = await settledRide(800);
    const [booked0, invoiced0] = [await pnlDay('1999-05-10'), await pnlDay('1999-05-12')];
    await query(`UPDATE crm_bookings SET created_at = '1999-05-10T12:00:00+05:30', trip_completed_at = NULL WHERE id = $1`, [ride.bookingId]);
    await query(`UPDATE crm_invoices SET created_at = '1999-05-12T12:00:00+05:30' WHERE booking_id = $1`, [ride.bookingId]);

    assert.strictEqual((await pnlDay('1999-05-10')).rides, booked0.rides);
    assert.strictEqual((await pnlDay('1999-05-12')).rides, invoiced0.rides + 1);
  });

  it('a completed ride with neither a completion time nor an invoice falls back to its booking date', async () => {
    const ride = await settledRide(600);
    const booked0 = await pnlDay('1999-06-05');
    await query(`DELETE FROM crm_invoices WHERE booking_id = $1`, [ride.bookingId]);
    await query(`UPDATE crm_bookings SET created_at = '1999-06-05T12:00:00+05:30', trip_completed_at = NULL WHERE id = $1`, [ride.bookingId]);

    assert.strictEqual((await pnlDay('1999-06-05')).rides, booked0.rides + 1);
  });
});
