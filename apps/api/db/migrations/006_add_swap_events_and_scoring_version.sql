-- lf:migration destructive
-- Migration: Add swap_events + scoring_version to league_participants for issue #34
-- Date: 2026-05-07
-- Phase: 1 (Make coin swap not exploitable) — gates v2 segment-sum scoring; v1 default
--                                              keeps every existing in-flight league on
--                                              legacy (exploitable) scoring.

ALTER TABLE league_participants
ADD COLUMN IF NOT EXISTS swap_events JSONB NOT NULL DEFAULT '[]';

ALTER TABLE league_participants
ADD COLUMN IF NOT EXISTS scoring_version SMALLINT NOT NULL DEFAULT 1;
