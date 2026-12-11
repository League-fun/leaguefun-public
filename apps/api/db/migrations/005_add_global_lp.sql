-- lf:migration destructive
-- Migration: Add lp_earned to league_leaderboards and global_lp to users
-- Date: 2026-05-05
-- Phase: 1 (Global Leaderboard) — supports LPEarnedFromLeague writes and global ranking

ALTER TABLE league_leaderboards
ADD COLUMN IF NOT EXISTS lp_earned NUMERIC(20, 4) NOT NULL DEFAULT 0;

ALTER TABLE users
ADD COLUMN IF NOT EXISTS global_lp NUMERIC(20, 4) NOT NULL DEFAULT 0;

CREATE INDEX IF NOT EXISTS idx_users_global_lp ON users (global_lp DESC);
