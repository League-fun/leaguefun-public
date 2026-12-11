-- lf:migration safe
-- Adds dormant Discord gates and listed leagues, so existing behavior stays unchanged.
ALTER TABLE leagues
    ADD COLUMN IF NOT EXISTS discord_guild_id text,
    ADD COLUMN IF NOT EXISTS discord_guild_name text,
    ADD COLUMN IF NOT EXISTS discord_role_ids text[] NOT NULL DEFAULT '{}',
    ADD COLUMN IF NOT EXISTS discord_role_names text[] NOT NULL DEFAULT '{}',
    ADD COLUMN IF NOT EXISTS discord_channel_id text,
    ADD COLUMN IF NOT EXISTS discord_invite_url text,
    ADD COLUMN IF NOT EXISTS unlisted boolean NOT NULL DEFAULT false;

ALTER TABLE pending_leagues
    ADD COLUMN IF NOT EXISTS discord_guild_id text,
    ADD COLUMN IF NOT EXISTS discord_guild_name text,
    ADD COLUMN IF NOT EXISTS discord_role_ids text[] NOT NULL DEFAULT '{}',
    ADD COLUMN IF NOT EXISTS discord_role_names text[] NOT NULL DEFAULT '{}',
    ADD COLUMN IF NOT EXISTS discord_channel_id text,
    ADD COLUMN IF NOT EXISTS discord_invite_url text,
    ADD COLUMN IF NOT EXISTS unlisted boolean NOT NULL DEFAULT false;

ALTER TABLE scheduled_jobs
    ADD COLUMN IF NOT EXISTS discord_guild_id text,
    ADD COLUMN IF NOT EXISTS discord_guild_name text,
    ADD COLUMN IF NOT EXISTS discord_role_ids text[] NOT NULL DEFAULT '{}',
    ADD COLUMN IF NOT EXISTS discord_role_names text[] NOT NULL DEFAULT '{}',
    ADD COLUMN IF NOT EXISTS discord_channel_id text,
    ADD COLUMN IF NOT EXISTS discord_invite_url text,
    ADD COLUMN IF NOT EXISTS unlisted boolean NOT NULL DEFAULT false;

ALTER TABLE league_participants
    ADD COLUMN IF NOT EXISTS discord_user_id text;

ALTER TABLE pending_league_participants
    ADD COLUMN IF NOT EXISTS discord_user_id text;

ALTER TABLE leagues
    ADD CONSTRAINT leagues_discord_gate_settlement_check
        CHECK (
            discord_guild_id IS NULL
            OR (settlement_mode IS NOT NULL AND settlement_mode = 1)
        ) NOT VALID;

ALTER TABLE pending_leagues
    ADD CONSTRAINT pending_leagues_discord_gate_settlement_check
        CHECK (
            discord_guild_id IS NULL
            OR (settlement_mode IS NOT NULL AND settlement_mode = 1)
        ) NOT VALID;

ALTER TABLE leagues VALIDATE CONSTRAINT leagues_discord_gate_settlement_check;
ALTER TABLE pending_leagues VALIDATE CONSTRAINT pending_leagues_discord_gate_settlement_check;

CREATE TABLE IF NOT EXISTS discord_posts (
    league_id uuid NOT NULL REFERENCES leagues(id) ON DELETE CASCADE,
    kind text NOT NULL,
    round bigint NOT NULL,
    message_id text,
    created_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT discord_posts_pkey PRIMARY KEY (league_id, kind, round),
    CONSTRAINT discord_posts_kind_check CHECK (kind IN ('card', 'round', 'result', 'cancelled')),
    CONSTRAINT discord_posts_round_check CHECK (
        (kind = 'round' AND round > 0)
        OR (kind <> 'round' AND round = 0)
    )
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_league_participants_discord_user
    ON league_participants (league_id, discord_user_id)
    WHERE discord_user_id IS NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS idx_pending_league_participants_discord_user
    ON pending_league_participants (league_id, discord_user_id)
    WHERE discord_user_id IS NOT NULL;

DO $$
DECLARE
    table_name text;
BEGIN
    FOREACH table_name IN ARRAY ARRAY['leagues', 'pending_leagues', 'scheduled_jobs']
    LOOP
        IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = table_name || '_discord_guild_id_check') THEN
            EXECUTE format(
                'ALTER TABLE %I ADD CONSTRAINT %I CHECK (discord_guild_id IS NULL OR discord_guild_id ~ ''^[0-9]{17,20}$'') NOT VALID',
                table_name, table_name || '_discord_guild_id_check');
        END IF;
        IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = table_name || '_discord_channel_id_check') THEN
            EXECUTE format(
                'ALTER TABLE %I ADD CONSTRAINT %I CHECK (discord_channel_id IS NULL OR discord_channel_id ~ ''^[0-9]{17,20}$'') NOT VALID',
                table_name, table_name || '_discord_channel_id_check');
        END IF;
        IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = table_name || '_discord_role_ids_check') THEN
            EXECUTE format(
                'ALTER TABLE %I ADD CONSTRAINT %I CHECK (cardinality(discord_role_ids) = 0 OR array_to_string(discord_role_ids, '','') ~ ''^[0-9]{17,20}(,[0-9]{17,20})*$'') NOT VALID',
                table_name, table_name || '_discord_role_ids_check');
        END IF;
        IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = table_name || '_discord_role_names_check') THEN
            EXECUTE format(
                'ALTER TABLE %I ADD CONSTRAINT %I CHECK (cardinality(discord_role_ids) = cardinality(discord_role_names)) NOT VALID',
                table_name, table_name || '_discord_role_names_check');
        END IF;
        IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = table_name || '_discord_gate_shape_check') THEN
            EXECUTE format(
                'ALTER TABLE %I ADD CONSTRAINT %I CHECK (discord_guild_id IS NOT NULL OR (cardinality(discord_role_ids) = 0 AND cardinality(discord_role_names) = 0 AND discord_channel_id IS NULL)) NOT VALID',
                table_name, table_name || '_discord_gate_shape_check');
        END IF;
    END LOOP;
END $$;

DO $$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'league_participants_discord_user_id_check') THEN
        ALTER TABLE league_participants ADD CONSTRAINT league_participants_discord_user_id_check
            CHECK (discord_user_id IS NULL OR discord_user_id ~ '^[0-9]{17,20}$') NOT VALID;
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'pending_league_participants_discord_user_id_check') THEN
        ALTER TABLE pending_league_participants ADD CONSTRAINT pending_league_participants_discord_user_id_check
            CHECK (discord_user_id IS NULL OR discord_user_id ~ '^[0-9]{17,20}$') NOT VALID;
    END IF;
END $$;

ALTER TABLE leagues
    VALIDATE CONSTRAINT leagues_discord_guild_id_check,
    VALIDATE CONSTRAINT leagues_discord_channel_id_check,
    VALIDATE CONSTRAINT leagues_discord_role_ids_check,
    VALIDATE CONSTRAINT leagues_discord_role_names_check,
    VALIDATE CONSTRAINT leagues_discord_gate_shape_check;
ALTER TABLE pending_leagues
    VALIDATE CONSTRAINT pending_leagues_discord_guild_id_check,
    VALIDATE CONSTRAINT pending_leagues_discord_channel_id_check,
    VALIDATE CONSTRAINT pending_leagues_discord_role_ids_check,
    VALIDATE CONSTRAINT pending_leagues_discord_role_names_check,
    VALIDATE CONSTRAINT pending_leagues_discord_gate_shape_check;
ALTER TABLE scheduled_jobs
    VALIDATE CONSTRAINT scheduled_jobs_discord_guild_id_check,
    VALIDATE CONSTRAINT scheduled_jobs_discord_channel_id_check,
    VALIDATE CONSTRAINT scheduled_jobs_discord_role_ids_check,
    VALIDATE CONSTRAINT scheduled_jobs_discord_role_names_check,
    VALIDATE CONSTRAINT scheduled_jobs_discord_gate_shape_check;
ALTER TABLE league_participants VALIDATE CONSTRAINT league_participants_discord_user_id_check;
ALTER TABLE pending_league_participants VALIDATE CONSTRAINT pending_league_participants_discord_user_id_check;
