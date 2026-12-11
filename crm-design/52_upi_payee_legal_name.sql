-- ==============================================================================
-- Migration 52: The UPI payee name follows BiharCabs' legal name
-- ==============================================================================
-- Tax invoices carry the legal name from company_billing_info.legal_name ("Bihar Cabs", the name on the GST
-- registration, per the owner on 11 Dec 2026), while revenue_protection_policy.company_upi_name said
-- "BiharCabs Private Limited" (seeded by migration 06). The payee name is set to the legal name, so BiharCabs
-- is named one way everywhere. Only a non-empty legal name is copied. Safe to run more than once.

UPDATE crm_settings p
SET setting_value = p.setting_value || jsonb_build_object('company_upi_name', b.setting_value->>'legal_name'),
    updated_at = CURRENT_TIMESTAMP
FROM crm_settings b
WHERE p.setting_key = 'revenue_protection_policy'
  AND b.setting_key = 'company_billing_info'
  AND COALESCE(TRIM(b.setting_value->>'legal_name'), '') <> ''
  AND p.setting_value->>'company_upi_name' IS DISTINCT FROM b.setting_value->>'legal_name';

INSERT INTO crm_schema_migrations (version, description)
VALUES ('52', 'UPI payee name set to the legal name (Bihar Cabs)')
ON CONFLICT (version) DO NOTHING;
