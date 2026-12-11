-- lf:migration safe
CREATE TABLE IF NOT EXISTS kpi_recompute_requests (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  from_day DATE NOT NULL,
  to_day DATE NOT NULL,
  requested_by TEXT NOT NULL,
  requested_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  started_at TIMESTAMPTZ,
  finished_at TIMESTAMPTZ,
  error TEXT NOT NULL DEFAULT '',
  CONSTRAINT chk_kpi_recompute_requests_range CHECK (to_day >= from_day)
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_kpi_recompute_requests_active
  ON kpi_recompute_requests ((true))
  WHERE finished_at IS NULL;
