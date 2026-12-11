-- lf:migration safe
-- How many Solana leagues each user created on each UTC day. A Solana create
-- draws rent from the program's rent vault, and an empty vault blocks joins
-- and claims, so the API caps creates per user per day (docs/DECISIONS.md,
-- 2026-11-09). pending_leagues cannot count them: a row goes when its league
-- confirms, and leagues keeps no creation time.
CREATE TABLE IF NOT EXISTS solana_league_creates (
  user_id TEXT NOT NULL,
  day DATE NOT NULL,
  creates INTEGER NOT NULL,
  PRIMARY KEY (user_id, day)
);
