-- lf:migration destructive
-- Migration: Add is_premium to users and make reserves nullable
-- Date: 2026-01-28

-- Add is_premium column to users table
ALTER TABLE users
ADD COLUMN IF NOT EXISTS is_premium BOOLEAN NOT NULL DEFAULT FALSE;

-- Make reserves nullable in league_participants
-- Note: This column was already TEXT[3], now it's TEXT[3] NULL
ALTER TABLE league_participants
ALTER COLUMN reserves DROP NOT NULL;

-- Update any existing records to set reserves to NULL if they are empty
-- This handles any edge cases where empty arrays might exist
UPDATE league_participants
SET reserves = NULL
WHERE reserves = '{}';
