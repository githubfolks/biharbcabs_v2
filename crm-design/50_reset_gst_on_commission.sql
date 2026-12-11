-- ==============================================================================
-- Migration 50: gst_on_commission_pct back to 0, matching the code
-- ==============================================================================
-- Since migration 37 (24 Nov 2026) the fare split charges no GST on the driver commission: the driver keeps
-- Total Fair minus Admin Commission, and src/lib/fare-split.ts ignores this setting. Some databases were found
-- holding 18 here again (a unit test that writes revenue_protection_policy ran against a working database), so
-- the setting said one thing and the code did another. Owner decision 11 Dec 2026: keep 0% until BiharCabs' CA
-- rules on GST on commission. Changes nothing where the value is already 0. Safe to run more than once.

UPDATE crm_settings
SET setting_value = setting_value || '{"gst_on_commission_pct": 0}'::jsonb,
    updated_at = CURRENT_TIMESTAMP
WHERE setting_key = 'revenue_protection_policy'
  AND COALESCE((setting_value->>'gst_on_commission_pct')::numeric, 0) <> 0;

INSERT INTO crm_schema_migrations (version, description)
VALUES ('50', 'Reset gst_on_commission_pct to 0 to match the fare split (pending CA ruling)')
ON CONFLICT (version) DO NOTHING;
