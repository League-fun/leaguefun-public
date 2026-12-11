-- lf:migration destructive
-- Before the reporter scrubbed its error text, it stored it raw, and a quoted
-- RPC URL carries its key. This runs once, so later text that keeps a URL with
-- no secret in it (a Privy or Cloudflare error) stays as a diagnostic.
-- kpi_days.missing held no URL on either box on 2026-11-16.
UPDATE kpi_wallet_sync SET error = 'cleared: stored before error scrubbing' WHERE error ~* 'https?://';
UPDATE kpi_recompute_requests SET error = 'cleared: stored before error scrubbing' WHERE error ~* 'https?://';
