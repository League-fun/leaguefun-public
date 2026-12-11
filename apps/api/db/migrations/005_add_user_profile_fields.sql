-- lf:migration destructive
-- Migration: Add pfp_index, status, twitter_handle to users
-- Date: 2026-05-05
-- Workstream: user-profile, Phase 1

ALTER TABLE users
ADD COLUMN IF NOT EXISTS pfp_index INTEGER NOT NULL DEFAULT 0;

ALTER TABLE users
ADD COLUMN IF NOT EXISTS status TEXT;

ALTER TABLE users
ADD COLUMN IF NOT EXISTS twitter_handle TEXT;
