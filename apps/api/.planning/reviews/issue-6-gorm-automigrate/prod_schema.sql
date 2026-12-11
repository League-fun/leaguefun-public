--
-- PostgreSQL database dump
--

-- Dumped from database version 14.5 (Debian 14.5-2.pgdg110+2)
-- Dumped by pg_dump version 14.5 (Debian 14.5-2.pgdg110+2)

SET statement_timeout = 0;
SET lock_timeout = 0;
SET idle_in_transaction_session_timeout = 0;
SET client_encoding = 'UTF8';
SET standard_conforming_strings = on;
SELECT pg_catalog.set_config('search_path', '', false);
SET check_function_bodies = false;
SET xmloption = content;
SET client_min_messages = warning;
SET row_security = off;

--
-- Name: badge_tier; Type: TYPE; Schema: public; Owner: -
--

CREATE TYPE public.badge_tier AS ENUM (
    'rookie',
    'expert',
    'master',
    'pro'
);


SET default_tablespace = '';

SET default_table_access_method = heap;

--
-- Name: chain_sync_state; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.chain_sync_state (
    id boolean DEFAULT true NOT NULL,
    last_processed_block bigint NOT NULL,
    updated_at timestamp with time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    CONSTRAINT chain_sync_state_id_check CHECK ((id = true))
);


--
-- Name: coin_snapshots; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.coin_snapshots (
    "time" timestamp with time zone NOT NULL,
    coin_id text NOT NULL,
    coin_value double precision NOT NULL
);


--
-- Name: contract_events; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.contract_events (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    block_number bigint NOT NULL,
    tx_hash text NOT NULL,
    log_index integer NOT NULL,
    event_name text NOT NULL,
    payload jsonb NOT NULL,
    observed_at timestamp with time zone DEFAULT CURRENT_TIMESTAMP NOT NULL
);


--
-- Name: TABLE contract_events; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON TABLE public.contract_events IS 'Chain-event idempotency inbox: one marker row per processed on-chain log, keyed UNIQUE(tx_hash, log_index). Written by the scheduler money handlers inside their core transaction for exactly-once ingestion (F-1/F-2).';


--
-- Name: league_leaderboards; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.league_leaderboards (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    league_id uuid NOT NULL,
    user_id text NOT NULL,
    wallet_address text NOT NULL,
    rank integer NOT NULL,
    total_points real NOT NULL,
    created_at timestamp with time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    lp_earned numeric(20,4) DEFAULT 0 NOT NULL,
    CONSTRAINT chk_wallet_address_not_empty CHECK ((wallet_address <> ''::text))
);


--
-- Name: league_participants; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.league_participants (
    league_id uuid NOT NULL,
    user_id text NOT NULL,
    joined_at timestamp with time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    captain text NOT NULL,
    players text[] NOT NULL,
    reserves text[],
    wallet_address text NOT NULL,
    swap_events jsonb DEFAULT '[]'::jsonb NOT NULL,
    scoring_version smallint DEFAULT 1 NOT NULL,
    CONSTRAINT chk_lp_wallet_address_not_empty CHECK ((wallet_address <> ''::text))
);


--
-- Name: league_rewards; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.league_rewards (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    league_id uuid NOT NULL,
    user_id text NOT NULL,
    wallet_address text NOT NULL,
    amount_bps integer NOT NULL,
    amount_usdt numeric(78,0) NOT NULL,
    claimed boolean DEFAULT false NOT NULL,
    claimed_at timestamp with time zone,
    claimed_tx_hash text,
    created_at timestamp with time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    block_number bigint,
    CONSTRAINT league_rewards_amount_bps_check CHECK (((amount_bps > 0) AND (amount_bps <= 10000)))
);


--
-- Name: COLUMN league_rewards.block_number; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.league_rewards.block_number IS 'Block number of the PrizeDistributed event that produced this row. NULL for legacy rows written before migration 014.';


--
-- Name: leagues; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.leagues (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    name text NOT NULL,
    entry_code text,
    enrollment_start timestamp with time zone NOT NULL,
    enrollment_end timestamp with time zone NOT NULL,
    start_time timestamp with time zone NOT NULL,
    end_time timestamp with time zone NOT NULL,
    entry_fee integer NOT NULL,
    supported_coins text[] NOT NULL,
    league_type text DEFAULT 'custom'::text NOT NULL,
    contract_league_id bigint,
    wave_id uuid,
    creator_user_id text,
    super_subs boolean DEFAULT false NOT NULL,
    prize_pool text DEFAULT '0'::text NOT NULL,
    CONSTRAINT leagues_check CHECK (((enrollment_start < enrollment_end) AND (enrollment_end <= start_time) AND (start_time < end_time))),
    CONSTRAINT leagues_custom_must_have_entry_code CHECK (((league_type = 'scheduled'::text) OR (entry_code IS NOT NULL))),
    CONSTRAINT leagues_entry_fee_check CHECK ((entry_fee >= 0)),
    CONSTRAINT leagues_league_type_check CHECK ((league_type = ANY (ARRAY['scheduled'::text, 'custom'::text])))
);


--
-- Name: match_participants; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.match_participants (
    match_id uuid NOT NULL,
    user_id text NOT NULL,
    captain text NOT NULL,
    players text[] NOT NULL,
    score double precision,
    points real,
    league_id uuid NOT NULL,
    round_number integer NOT NULL
);


--
-- Name: matches; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.matches (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    league_id uuid NOT NULL,
    round_number integer NOT NULL,
    match_time timestamp with time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    is_automatic_win boolean
);


--
-- Name: notifications; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.notifications (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    user_id text NOT NULL,
    type text NOT NULL,
    payload jsonb DEFAULT '{}'::jsonb NOT NULL,
    created_at timestamp with time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    read_at timestamp with time zone
);


--
-- Name: pending_league_participants; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.pending_league_participants (
    league_id uuid NOT NULL,
    user_id text NOT NULL,
    created_at timestamp with time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    captain text NOT NULL,
    players text[] NOT NULL,
    reserves text[],
    wallet_address text NOT NULL
);


--
-- Name: pending_leagues; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.pending_leagues (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    name text NOT NULL,
    entry_code text,
    enrollment_start timestamp with time zone NOT NULL,
    enrollment_end timestamp with time zone NOT NULL,
    start_time timestamp with time zone NOT NULL,
    end_time timestamp with time zone NOT NULL,
    entry_fee integer NOT NULL,
    supported_coins text[] NOT NULL,
    league_type text DEFAULT 'custom'::text NOT NULL,
    created_at timestamp with time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    wave_id uuid,
    creator_user_id text,
    super_subs boolean DEFAULT false NOT NULL,
    CONSTRAINT pending_leagues_check CHECK (((enrollment_start < enrollment_end) AND (enrollment_end <= start_time) AND (start_time < end_time))),
    CONSTRAINT pending_leagues_custom_must_have_entry_code CHECK (((league_type = 'scheduled'::text) OR (entry_code IS NOT NULL))),
    CONSTRAINT pending_leagues_entry_fee_check CHECK ((entry_fee >= 0)),
    CONSTRAINT pending_leagues_league_type_check CHECK ((league_type = ANY (ARRAY['scheduled'::text, 'custom'::text])))
);


--
-- Name: pending_pro_purchases; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.pending_pro_purchases (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    user_id text NOT NULL,
    wallet_address text NOT NULL,
    amount numeric(78,0) NOT NULL,
    created_at timestamp with time zone DEFAULT CURRENT_TIMESTAMP NOT NULL
);


--
-- Name: pro_purchases; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.pro_purchases (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    user_id text NOT NULL,
    wallet_address text NOT NULL,
    amount numeric(78,0) NOT NULL,
    tx_hash text NOT NULL,
    block_number bigint NOT NULL,
    purchased_at timestamp with time zone DEFAULT CURRENT_TIMESTAMP NOT NULL
);


--
-- Name: referral_credits; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.referral_credits (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    league_id uuid NOT NULL,
    referee_user_id text NOT NULL,
    referrer_user_id text NOT NULL,
    amount_usdt bigint NOT NULL,
    split_bps integer NOT NULL,
    created_at timestamp with time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    CONSTRAINT referral_credits_amount_usdt_check CHECK ((amount_usdt > 0)),
    CONSTRAINT referral_credits_split_bps_check CHECK (((split_bps > 0) AND (split_bps <= 10000)))
);


--
-- Name: users; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.users (
    privy_user_id text NOT NULL,
    username text NOT NULL,
    created_at timestamp with time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    updated_at timestamp with time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    pfp_index integer DEFAULT 0 NOT NULL,
    status text,
    twitter_handle text,
    global_lp numeric(20,4) DEFAULT 0 NOT NULL,
    claimed_badge public.badge_tier,
    claimed_at timestamp with time zone,
    referral_code text,
    referrer_user_id text,
    is_influencer_referrer boolean DEFAULT false NOT NULL,
    referral_earnings_pending bigint DEFAULT 0 NOT NULL,
    referral_earnings_claimed bigint DEFAULT 0 NOT NULL,
    last_claim_tx_hash text,
    last_claim_at timestamp with time zone,
    leagues_won integer DEFAULT 0 NOT NULL,
    leagues_lost integer DEFAULT 0 NOT NULL,
    last_notified_streak integer DEFAULT 0 NOT NULL,
    pro_via_dev boolean DEFAULT false NOT NULL,
    CONSTRAINT users_no_self_referral CHECK (((referrer_user_id IS NULL) OR (referrer_user_id <> privy_user_id)))
);


--
-- Name: vouchers; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.vouchers (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    selector text NOT NULL,
    nonce bigint NOT NULL,
    deadline timestamp with time zone NOT NULL,
    expected_value numeric(78,0) NOT NULL,
    privy_user_id text,
    wallet_address text,
    league_id uuid,
    digest text NOT NULL,
    signature text NOT NULL,
    issued_at timestamp with time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    consumed_at timestamp with time zone
);


--
-- Name: chain_sync_state chain_sync_state_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.chain_sync_state
    ADD CONSTRAINT chain_sync_state_pkey PRIMARY KEY (id);


--
-- Name: coin_snapshots coin_snapshots_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.coin_snapshots
    ADD CONSTRAINT coin_snapshots_pkey PRIMARY KEY ("time", coin_id);


--
-- Name: contract_events contract_events_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.contract_events
    ADD CONSTRAINT contract_events_pkey PRIMARY KEY (id);


--
-- Name: contract_events contract_events_tx_hash_log_index_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.contract_events
    ADD CONSTRAINT contract_events_tx_hash_log_index_key UNIQUE (tx_hash, log_index);


--
-- Name: league_leaderboards league_leaderboards_league_id_user_id_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.league_leaderboards
    ADD CONSTRAINT league_leaderboards_league_id_user_id_key UNIQUE (league_id, user_id);


--
-- Name: league_leaderboards league_leaderboards_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.league_leaderboards
    ADD CONSTRAINT league_leaderboards_pkey PRIMARY KEY (id);


--
-- Name: league_participants league_participants_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.league_participants
    ADD CONSTRAINT league_participants_pkey PRIMARY KEY (league_id, user_id);


--
-- Name: league_rewards league_rewards_league_id_user_id_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.league_rewards
    ADD CONSTRAINT league_rewards_league_id_user_id_key UNIQUE (league_id, user_id);


--
-- Name: league_rewards league_rewards_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.league_rewards
    ADD CONSTRAINT league_rewards_pkey PRIMARY KEY (id);


--
-- Name: leagues leagues_custom_name_max_25; Type: CHECK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE public.leagues
    ADD CONSTRAINT leagues_custom_name_max_25 CHECK (((league_type <> 'custom'::text) OR (char_length(name) <= 25))) NOT VALID;


--
-- Name: leagues leagues_entry_code_format; Type: CHECK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE public.leagues
    ADD CONSTRAINT leagues_entry_code_format CHECK (((entry_code IS NULL) OR (entry_code ~ '^[A-Z]{4}[0-9]{2}$'::text))) NOT VALID;


--
-- Name: leagues leagues_name_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.leagues
    ADD CONSTRAINT leagues_name_key UNIQUE (name);


--
-- Name: leagues leagues_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.leagues
    ADD CONSTRAINT leagues_pkey PRIMARY KEY (id);


--
-- Name: leagues leagues_prize_pool_nonneg_int; Type: CHECK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE public.leagues
    ADD CONSTRAINT leagues_prize_pool_nonneg_int CHECK ((prize_pool ~ '^[0-9]+$'::text)) NOT VALID;


--
-- Name: match_participants match_participants_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.match_participants
    ADD CONSTRAINT match_participants_pkey PRIMARY KEY (match_id, user_id);


--
-- Name: match_participants match_participants_unique_round; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.match_participants
    ADD CONSTRAINT match_participants_unique_round UNIQUE (league_id, round_number, user_id);


--
-- Name: matches matches_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.matches
    ADD CONSTRAINT matches_pkey PRIMARY KEY (id);


--
-- Name: notifications notifications_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.notifications
    ADD CONSTRAINT notifications_pkey PRIMARY KEY (id);


--
-- Name: pending_league_participants pending_league_participants_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.pending_league_participants
    ADD CONSTRAINT pending_league_participants_pkey PRIMARY KEY (league_id, user_id);


--
-- Name: pending_leagues pending_leagues_custom_name_max_25; Type: CHECK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE public.pending_leagues
    ADD CONSTRAINT pending_leagues_custom_name_max_25 CHECK (((league_type <> 'custom'::text) OR (char_length(name) <= 25))) NOT VALID;


--
-- Name: pending_leagues pending_leagues_entry_code_format; Type: CHECK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE public.pending_leagues
    ADD CONSTRAINT pending_leagues_entry_code_format CHECK (((entry_code IS NULL) OR (entry_code ~ '^[A-Z]{4}[0-9]{2}$'::text))) NOT VALID;


--
-- Name: pending_leagues pending_leagues_name_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.pending_leagues
    ADD CONSTRAINT pending_leagues_name_key UNIQUE (name);


--
-- Name: pending_leagues pending_leagues_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.pending_leagues
    ADD CONSTRAINT pending_leagues_pkey PRIMARY KEY (id);


--
-- Name: pending_pro_purchases pending_pro_purchases_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.pending_pro_purchases
    ADD CONSTRAINT pending_pro_purchases_pkey PRIMARY KEY (id);


--
-- Name: pro_purchases pro_purchases_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.pro_purchases
    ADD CONSTRAINT pro_purchases_pkey PRIMARY KEY (id);


--
-- Name: pro_purchases pro_purchases_tx_hash_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.pro_purchases
    ADD CONSTRAINT pro_purchases_tx_hash_key UNIQUE (tx_hash);


--
-- Name: referral_credits referral_credits_league_id_referee_user_id_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.referral_credits
    ADD CONSTRAINT referral_credits_league_id_referee_user_id_key UNIQUE (league_id, referee_user_id);


--
-- Name: referral_credits referral_credits_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.referral_credits
    ADD CONSTRAINT referral_credits_pkey PRIMARY KEY (id);


--
-- Name: users users_global_lp_nonneg; Type: CHECK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE public.users
    ADD CONSTRAINT users_global_lp_nonneg CHECK ((global_lp >= (0)::numeric)) NOT VALID;


--
-- Name: users users_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.users
    ADD CONSTRAINT users_pkey PRIMARY KEY (privy_user_id);


--
-- Name: vouchers vouchers_digest_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.vouchers
    ADD CONSTRAINT vouchers_digest_key UNIQUE (digest);


--
-- Name: vouchers vouchers_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.vouchers
    ADD CONSTRAINT vouchers_pkey PRIMARY KEY (id);


--
-- Name: idx_league_leaderboards_league_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_league_leaderboards_league_id ON public.league_leaderboards USING btree (league_id);


--
-- Name: idx_league_rewards_league_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_league_rewards_league_id ON public.league_rewards USING btree (league_id);


--
-- Name: idx_league_rewards_wallet_claimed; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_league_rewards_wallet_claimed ON public.league_rewards USING btree (lower(wallet_address), claimed);


--
-- Name: idx_leagues_wave_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_leagues_wave_id ON public.leagues USING btree (wave_id) WHERE (wave_id IS NOT NULL);


--
-- Name: idx_match_participants_user_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_match_participants_user_id ON public.match_participants USING btree (user_id);


--
-- Name: idx_matches_league_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_matches_league_id ON public.matches USING btree (league_id);


--
-- Name: idx_notifications_user_all; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_notifications_user_all ON public.notifications USING btree (user_id, created_at DESC);


--
-- Name: idx_notifications_user_unread; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_notifications_user_unread ON public.notifications USING btree (user_id, created_at DESC) WHERE (read_at IS NULL);


--
-- Name: idx_pending_leagues_wave_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_pending_leagues_wave_id ON public.pending_leagues USING btree (wave_id) WHERE (wave_id IS NOT NULL);


--
-- Name: idx_pending_pro_purchases_wallet; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX idx_pending_pro_purchases_wallet ON public.pending_pro_purchases USING btree (lower(wallet_address));


--
-- Name: idx_pro_purchases_user; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_pro_purchases_user ON public.pro_purchases USING btree (user_id);


--
-- Name: idx_referral_credits_referrer_user_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_referral_credits_referrer_user_id ON public.referral_credits USING btree (referrer_user_id);


--
-- Name: idx_users_global_lp; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_users_global_lp ON public.users USING btree (global_lp DESC);


--
-- Name: idx_users_global_lp_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_users_global_lp_id ON public.users USING btree (global_lp DESC, privy_user_id);


--
-- Name: idx_users_referral_code; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX idx_users_referral_code ON public.users USING btree (referral_code) WHERE (referral_code IS NOT NULL);


--
-- Name: idx_users_referrer_user_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_users_referrer_user_id ON public.users USING btree (referrer_user_id) WHERE (referrer_user_id IS NOT NULL);


--
-- Name: leagues_contract_league_id_key; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX leagues_contract_league_id_key ON public.leagues USING btree (contract_league_id) WHERE (contract_league_id IS NOT NULL);


--
-- Name: league_leaderboards league_leaderboards_league_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.league_leaderboards
    ADD CONSTRAINT league_leaderboards_league_id_fkey FOREIGN KEY (league_id) REFERENCES public.leagues(id) ON DELETE CASCADE;


--
-- Name: league_leaderboards league_leaderboards_user_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.league_leaderboards
    ADD CONSTRAINT league_leaderboards_user_id_fkey FOREIGN KEY (user_id) REFERENCES public.users(privy_user_id) ON DELETE CASCADE;


--
-- Name: league_participants league_participants_league_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.league_participants
    ADD CONSTRAINT league_participants_league_id_fkey FOREIGN KEY (league_id) REFERENCES public.leagues(id) ON DELETE CASCADE;


--
-- Name: league_participants league_participants_user_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.league_participants
    ADD CONSTRAINT league_participants_user_id_fkey FOREIGN KEY (user_id) REFERENCES public.users(privy_user_id) ON DELETE CASCADE;


--
-- Name: league_rewards league_rewards_league_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.league_rewards
    ADD CONSTRAINT league_rewards_league_id_fkey FOREIGN KEY (league_id) REFERENCES public.leagues(id) ON DELETE CASCADE;


--
-- Name: league_rewards league_rewards_user_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.league_rewards
    ADD CONSTRAINT league_rewards_user_id_fkey FOREIGN KEY (user_id) REFERENCES public.users(privy_user_id) ON DELETE CASCADE;


--
-- Name: leagues leagues_creator_user_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.leagues
    ADD CONSTRAINT leagues_creator_user_id_fkey FOREIGN KEY (creator_user_id) REFERENCES public.users(privy_user_id);


--
-- Name: match_participants match_participants_match_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.match_participants
    ADD CONSTRAINT match_participants_match_id_fkey FOREIGN KEY (match_id) REFERENCES public.matches(id) ON DELETE CASCADE;


--
-- Name: match_participants match_participants_user_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.match_participants
    ADD CONSTRAINT match_participants_user_id_fkey FOREIGN KEY (user_id) REFERENCES public.users(privy_user_id) ON DELETE CASCADE;


--
-- Name: matches matches_league_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.matches
    ADD CONSTRAINT matches_league_id_fkey FOREIGN KEY (league_id) REFERENCES public.leagues(id) ON DELETE CASCADE;


--
-- Name: notifications notifications_user_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.notifications
    ADD CONSTRAINT notifications_user_id_fkey FOREIGN KEY (user_id) REFERENCES public.users(privy_user_id) ON DELETE CASCADE;


--
-- Name: pending_league_participants pending_league_participants_league_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.pending_league_participants
    ADD CONSTRAINT pending_league_participants_league_id_fkey FOREIGN KEY (league_id) REFERENCES public.leagues(id) ON DELETE CASCADE;


--
-- Name: pending_league_participants pending_league_participants_user_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.pending_league_participants
    ADD CONSTRAINT pending_league_participants_user_id_fkey FOREIGN KEY (user_id) REFERENCES public.users(privy_user_id) ON DELETE CASCADE;


--
-- Name: pending_leagues pending_leagues_creator_user_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.pending_leagues
    ADD CONSTRAINT pending_leagues_creator_user_id_fkey FOREIGN KEY (creator_user_id) REFERENCES public.users(privy_user_id);


--
-- Name: pending_pro_purchases pending_pro_purchases_user_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.pending_pro_purchases
    ADD CONSTRAINT pending_pro_purchases_user_id_fkey FOREIGN KEY (user_id) REFERENCES public.users(privy_user_id) ON DELETE CASCADE;


--
-- Name: pro_purchases pro_purchases_user_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.pro_purchases
    ADD CONSTRAINT pro_purchases_user_id_fkey FOREIGN KEY (user_id) REFERENCES public.users(privy_user_id) ON DELETE CASCADE;


--
-- Name: referral_credits referral_credits_league_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.referral_credits
    ADD CONSTRAINT referral_credits_league_id_fkey FOREIGN KEY (league_id) REFERENCES public.leagues(id) ON DELETE CASCADE;


--
-- Name: referral_credits referral_credits_referee_user_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.referral_credits
    ADD CONSTRAINT referral_credits_referee_user_id_fkey FOREIGN KEY (referee_user_id) REFERENCES public.users(privy_user_id) ON DELETE CASCADE;


--
-- Name: referral_credits referral_credits_referrer_user_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.referral_credits
    ADD CONSTRAINT referral_credits_referrer_user_id_fkey FOREIGN KEY (referrer_user_id) REFERENCES public.users(privy_user_id) ON DELETE CASCADE;


--
-- Name: users users_referrer_user_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.users
    ADD CONSTRAINT users_referrer_user_id_fkey FOREIGN KEY (referrer_user_id) REFERENCES public.users(privy_user_id);


--
-- Name: vouchers vouchers_privy_user_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.vouchers
    ADD CONSTRAINT vouchers_privy_user_id_fkey FOREIGN KEY (privy_user_id) REFERENCES public.users(privy_user_id) ON DELETE CASCADE;


--
-- PostgreSQL database dump complete
--

