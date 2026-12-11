-- lf:migration safe
-- Bot players for leagues with few real players (docs/DECISIONS.md,
-- 2026-12-03). A bot is a users row whose privy_user_id starts with "lfbot:".
-- A bot never touches the chain: it joins by a direct league_participants
-- row, and the scheduler drops bot rows before it builds a payout.
--
-- bot_allocations holds the number of bots an operator wants in one
-- competition. game_mode names the kind of competition, so FLY HIGH and The
-- Arcade can use the same table later.
--
-- bot_entries holds each bot planned into a competition, and when it joins.
CREATE TABLE IF NOT EXISTS bot_allocations (
    game_mode      TEXT NOT NULL,
    competition_id UUID NOT NULL,
    target_count   INTEGER NOT NULL,
    updated_by     TEXT NOT NULL,
    updated_at     TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (game_mode, competition_id),
    CONSTRAINT bot_allocations_game_mode_check CHECK (game_mode IN ('league', 'fly_high', 'arcade')),
    CONSTRAINT bot_allocations_target_count_check CHECK (target_count >= 0 AND target_count <= 500)
);

CREATE TABLE IF NOT EXISTS bot_entries (
    game_mode      TEXT NOT NULL,
    competition_id UUID NOT NULL,
    bot_user_id    TEXT NOT NULL REFERENCES users(privy_user_id) ON DELETE CASCADE,
    join_at        TIMESTAMP WITH TIME ZONE NOT NULL,
    joined_at      TIMESTAMP WITH TIME ZONE,
    PRIMARY KEY (game_mode, competition_id, bot_user_id),
    CONSTRAINT bot_entries_allocation_fkey FOREIGN KEY (game_mode, competition_id)
        REFERENCES bot_allocations (game_mode, competition_id) ON DELETE CASCADE,
    CONSTRAINT bot_entries_bot_user_check CHECK (bot_user_id LIKE 'lfbot:%')
);

CREATE INDEX IF NOT EXISTS idx_bot_entries_due ON bot_entries (game_mode, join_at) WHERE joined_at IS NULL;
