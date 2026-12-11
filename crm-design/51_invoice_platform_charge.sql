-- ==============================================================================
-- Migration 51: The ride's platform charge on the tax invoice, outside the taxable value
-- ==============================================================================
-- The flat platform charge (revenue_protection_policy.tech_fee_amount, Rs 10) is paid by the customer and
-- carries no GST, but ride invoices counted it in the 5% taxable value (Rs 1,010 taxable with Rs 50 GST),
-- and the PDF then printed the rate as 4.95% (CGST 2.48% + SGST 2.48%). Owner decision 11 Dec 2026, pending
-- BiharCabs' CA: keep it untaxed and bill it on its own line, outside the taxable value.
--
-- Invoices already issued are NOT changed here: rewriting the figures of an issued tax invoice is for the
-- CA to decide. The query at the end counts the issued invoices that include the charge in their taxable
-- value, for the CA. Safe to run more than once.

ALTER TABLE crm_invoices
    ADD COLUMN IF NOT EXISTS platform_charge_amount NUMERIC(12, 2) NOT NULL DEFAULT 0.00
        CHECK (platform_charge_amount >= 0);

-- Issued ride invoices whose taxable value includes the booking's platform charge: GST is 5% of the
-- taxable value less the charge, not of the taxable value itself.
SELECT COUNT(*) AS issued_invoices_with_platform_charge_in_taxable_value,
       COALESCE(SUM(b.tech_fee_amount), 0) AS platform_charge_total
FROM crm_invoices i
JOIN crm_bookings b ON b.id = i.booking_id
CROSS JOIN (SELECT (setting_value->>'tax_percentage')::numeric AS pct FROM crm_settings WHERE setting_key = 'company_billing_info') s
WHERE i.platform_charge_amount = 0
  AND b.tech_fee_amount > 0
  AND i.tax_amount > 0
  AND ABS(i.tax_amount - ROUND((i.subtotal - b.tech_fee_amount) * COALESCE(b.applied_gst_pct, s.pct) / 100, 2)) <= 0.02
  AND ABS(i.tax_amount - ROUND(i.subtotal * COALESCE(b.applied_gst_pct, s.pct) / 100, 2)) > 0.02;

INSERT INTO crm_schema_migrations (version, description)
VALUES ('51', 'Ride platform charge on the tax invoice, outside the taxable value (no GST)')
ON CONFLICT (version) DO NOTHING;
