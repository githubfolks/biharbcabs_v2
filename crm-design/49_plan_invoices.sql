-- ==============================================================================
-- Migration 49: Tax invoices for driver subscription plans
-- ==============================================================================
-- A plan purchase or top-up is a taxable supply to the driver (plan_gst_pct, 18%) and takes the next number
-- in the TI series, but until now the invoice was kept only as text in ledger notes: it was missing from
-- the GSTR-1 register and the TI series showed gaps there. This table holds one row per plan invoice.
--
-- Place of supply (owner decision, to be confirmed by the CA): the driver's location, taken from the
-- driver's base_city through place_of_supply_cities, the same list rides use. A base city that is not
-- listed leaves the invoice waiting for staff to choose the state on the Finance page; nothing is guessed.
--
-- Safe to run more than once: the backfill skips invoices already recorded. Re-run it after the code that
-- writes this table is deployed, to pick up any plan sold between this migration and that deploy.

CREATE TABLE IF NOT EXISTS crm_plan_invoices (
    id BIGSERIAL PRIMARY KEY,
    invoice_number VARCHAR(50) NOT NULL UNIQUE,
    driver_plan_id BIGINT NOT NULL REFERENCES crm_driver_plans(id) ON DELETE RESTRICT,
    driver_id BIGINT NOT NULL REFERENCES crm_drivers(id) ON DELETE RESTRICT,
    plan_name VARCHAR(100) NOT NULL,
    purchase_type VARCHAR(10) NOT NULL CHECK (purchase_type IN ('PURCHASE', 'TOPUP')),
    payment_reference VARCHAR(100) NOT NULL,
    gst_pct NUMERIC(5, 2) NOT NULL CHECK (gst_pct >= 0 AND gst_pct <= 28),
    taxable_value NUMERIC(12, 2) NOT NULL CHECK (taxable_value >= 0),
    tax_amount NUMERIC(12, 2) NOT NULL CHECK (tax_amount >= 0),
    total_amount NUMERIC(12, 2) NOT NULL CHECK (total_amount > 0),
    supplier_state_code CHAR(2),
    place_of_supply_code CHAR(2),
    place_of_supply_basis VARCHAR(20) CHECK (place_of_supply_basis IN ('DRIVER_BASE_CITY', 'STAFF')),
    cgst_amount NUMERIC(12, 2),
    sgst_amount NUMERIC(12, 2),
    igst_amount NUMERIC(12, 2),
    place_of_supply_set_by BIGINT REFERENCES crm_admin_users(id),
    place_of_supply_set_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CHECK (ROUND(taxable_value + tax_amount, 2) = total_amount)
);

-- The GSTR-1 register reads by invoice date; the Finance page lists invoices waiting for a place of supply.
CREATE INDEX IF NOT EXISTS idx_crm_plan_invoices_created ON crm_plan_invoices (created_at);
CREATE INDEX IF NOT EXISTS idx_crm_plan_invoices_place_of_supply_pending
    ON crm_plan_invoices (created_at) WHERE place_of_supply_code IS NULL;

-- Backfill from what activation recorded: the ledger entry (amount paid, date, "GST ₹x, invoice TI…") and
-- the plan movement naming the same invoice (which plan it belongs to, purchase or top-up). A ledger entry
-- whose notes do not carry both figures is left out and reported by the count query below.
WITH ledger AS (
    SELECT l.driver_id, l.amount, l.reference_id, l.created_at,
           substring(l.notes FROM 'invoice (TI[0-9]+)$') AS invoice_number,
           substring(l.notes FROM 'GST ₹([0-9]+\.[0-9]{2})')::NUMERIC AS gst_amount
    FROM crm_payments_ledger l
    WHERE l.transaction_type = 'DRIVER_PLAN_PURCHASE'
),
movement AS (
    SELECT DISTINCT ON (substring(m.notes FROM '\(Invoice (TI[0-9]+),'))
           substring(m.notes FROM '\(Invoice (TI[0-9]+),') AS invoice_number,
           m.driver_plan_id, m.movement_type
    FROM crm_driver_plan_movements m
    WHERE m.movement_type IN ('PURCHASE', 'TOPUP') AND m.notes ~ '\(Invoice TI[0-9]+,'
    ORDER BY substring(m.notes FROM '\(Invoice (TI[0-9]+),'), m.id
)
INSERT INTO crm_plan_invoices
    (invoice_number, driver_plan_id, driver_id, plan_name, purchase_type, payment_reference, gst_pct,
     taxable_value, tax_amount, total_amount, created_at, updated_at)
SELECT l.invoice_number, m.driver_plan_id, l.driver_id, dp.plan_name, m.movement_type, l.reference_id, sp.gst_pct,
       l.amount - l.gst_amount, l.gst_amount, l.amount, l.created_at, CURRENT_TIMESTAMP
FROM ledger l
JOIN movement m ON m.invoice_number = l.invoice_number
JOIN crm_driver_plans dp ON dp.id = m.driver_plan_id
JOIN crm_subscription_plans sp ON sp.id = dp.plan_id
WHERE l.invoice_number IS NOT NULL AND l.gst_amount IS NOT NULL AND l.amount > 0
ON CONFLICT (invoice_number) DO NOTHING;

-- Place of supply for backfilled invoices, by the same rule as new ones (src/lib/place-of-supply.ts).
WITH supplier AS (
    SELECT COALESCE(
        CASE WHEN setting_value->>'gstin' ~ '^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z][1-9A-Z]Z[0-9A-Z]$'
             THEN substring(setting_value->>'gstin', 1, 2) END,
        setting_value->>'state_code') AS code
    FROM crm_settings WHERE setting_key = 'company_billing_info'
),
cities AS (
    SELECT setting_value AS map FROM crm_settings WHERE setting_key = 'place_of_supply_cities'
),
codes(code) AS (
    VALUES ('01'), ('02'), ('03'), ('04'), ('05'), ('06'), ('07'), ('08'), ('09'), ('10'), ('11'), ('12'),
           ('13'), ('14'), ('15'), ('16'), ('17'), ('18'), ('19'), ('20'), ('21'), ('22'), ('23'), ('24'),
           ('25'), ('26'), ('27'), ('29'), ('30'), ('31'), ('32'), ('33'), ('34'), ('35'), ('36'), ('37'),
           ('38'), ('97')
),
resolved AS (
    SELECT pi.id, pi.tax_amount,
           (SELECT map->>lower(regexp_replace(trim(split_part(d.base_city, ',', 1)), '\s+', ' ', 'g')) FROM cities) AS pos
    FROM crm_plan_invoices pi
    JOIN crm_drivers d ON d.id = pi.driver_id
    WHERE pi.place_of_supply_code IS NULL
)
UPDATE crm_plan_invoices pi
SET supplier_state_code = s.code,
    place_of_supply_code = r.pos,
    place_of_supply_basis = 'DRIVER_BASE_CITY',
    cgst_amount = CASE WHEN r.pos = s.code THEN ROUND(r.tax_amount / 2, 2) ELSE 0 END,
    sgst_amount = CASE WHEN r.pos = s.code THEN r.tax_amount - ROUND(r.tax_amount / 2, 2) ELSE 0 END,
    igst_amount = CASE WHEN r.pos = s.code THEN 0 ELSE r.tax_amount END,
    updated_at = CURRENT_TIMESTAMP
FROM resolved r, supplier s
WHERE pi.id = r.id AND r.pos IN (SELECT code FROM codes) AND s.code IN (SELECT code FROM codes);

-- Plan purchases whose invoice could not be recovered from the ledger (should be 0; investigate otherwise).
SELECT COUNT(*) AS plan_purchases_without_invoice_row
FROM crm_payments_ledger l
WHERE l.transaction_type = 'DRIVER_PLAN_PURCHASE'
  AND NOT EXISTS (SELECT 1 FROM crm_plan_invoices pi WHERE pi.payment_reference = l.reference_id AND pi.driver_id = l.driver_id);

DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'crm_app') THEN
        GRANT SELECT, INSERT, UPDATE ON crm_plan_invoices TO crm_app;
        GRANT USAGE, SELECT ON SEQUENCE crm_plan_invoices_id_seq TO crm_app;
    END IF;
END $$;

INSERT INTO crm_schema_migrations (version, description)
VALUES ('49', 'Tax invoices for driver subscription plans (GSTR-1 register)')
ON CONFLICT (version) DO NOTHING;
