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
    updated_at timestamp with time zone DEFAULT CURRENT_TIMESTAMP NOT NULL
);


--
-- Name: coin_snapshots; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.coin_snapshots (
    "time" timestamp with time zone NOT NULL,
    coin_id text NOT NULL,
    coin_value numeric NOT NULL
);


--
-- Name: contract_events; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.contract_events (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    block_number bigint NOT NULL,
    tx_hash text NOT NULL,
    log_index bigint NOT NULL,
    event_name text NOT NULL,
    payload jsonb NOT NULL,
    observed_at timestamp with time zone DEFAULT CURRENT_TIMESTAMP NOT NULL
);


--
-- Name: league_leaderboards; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.league_leaderboards (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    league_id text NOT NULL,
    user_id text NOT NULL,
    wallet_address text NOT NULL,
    rank bigint NOT NULL,
    total_points numeric NOT NULL,
    lp_earned numeric DEFAULT 0 NOT NULL,
    created_at timestamp with time zone DEFAULT CURRENT_TIMESTAMP NOT NULL
);


--
-- Name: league_participants; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.league_participants (
    league_id text NOT NULL,
    user_id text NOT NULL,
    joined_at timestamp with time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    captain text NOT NULL,
    players text[] NOT NULL,
    reserves text[],
    wallet_address text NOT NULL,
    swap_events jsonb DEFAULT '[]'::jsonb NOT NULL,
    scoring_version smallint DEFAULT 1 NOT NULL
);


--
-- Name: league_rewards; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.league_rewards (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    league_id text NOT NULL,
    user_id text NOT NULL,
    wallet_address text NOT NULL,
    amount_bps bigint NOT NULL,
    amount_usdt text NOT NULL,
    claimed boolean DEFAULT false NOT NULL,
    claimed_at timestamp with time zone,
    claimed_tx_hash text,
    block_number bigint,
    created_at timestamp with time zone DEFAULT CURRENT_TIMESTAMP NOT NULL
);


--
-- Name: leagues; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.leagues (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    name text NOT NULL,
    entry_code text,
    creator_user_id text,
    enrollment_start timestamp with time zone NOT NULL,
    enrollment_end timestamp with time zone NOT NULL,
    start_time timestamp with time zone NOT NULL,
    end_time timestamp with time zone NOT NULL,
    entry_fee bigint NOT NULL,
    supported_coins text[] NOT NULL,
    league_type text NOT NULL,
    super_subs boolean DEFAULT false NOT NULL,
    contract_league_id bigint,
    prize_pool text DEFAULT '0'::text NOT NULL,
    wave_id text
);


--
-- Name: match_participants; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.match_participants (
    match_id text NOT NULL,
    user_id text NOT NULL,
    league_id text NOT NULL,
    round_number bigint NOT NULL,
    captain text NOT NULL,
    players text[] NOT NULL,
    score numeric,
    points numeric
);


--
-- Name: matches; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.matches (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    league_id text NOT NULL,
    round_number bigint NOT NULL,
    match_time timestamp with time zone NOT NULL,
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
    league_id text NOT NULL,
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
    creator_user_id text,
    enrollment_start timestamp with time zone NOT NULL,
    enrollment_end timestamp with time zone NOT NULL,
    start_time timestamp with time zone NOT NULL,
    end_time timestamp with time zone NOT NULL,
    entry_fee bigint NOT NULL,
    supported_coins text[] NOT NULL,
    league_type text NOT NULL,
    super_subs boolean DEFAULT false NOT NULL,
    created_at timestamp with time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    wave_id text
);


--
-- Name: pending_pro_purchases; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.pending_pro_purchases (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    user_id text,
    wallet_address text,
    amount numeric(78,0),
    created_at timestamp with time zone
);


--
-- Name: pro_purchases; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.pro_purchases (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    user_id text,
    wallet_address text,
    amount numeric(78,0),
    tx_hash text,
    block_number bigint,
    purchased_at timestamp with time zone
);


--
-- Name: referral_credits; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.referral_credits (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    league_id text NOT NULL,
    referee_user_id text NOT NULL,
    referrer_user_id text NOT NULL,
    amount_usdt bigint NOT NULL,
    split_bps bigint NOT NULL,
    created_at timestamp with time zone DEFAULT CURRENT_TIMESTAMP NOT NULL
);


--
-- Name: users; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.users (
    privy_user_id text NOT NULL,
    username text NOT NULL,
    created_at timestamp with time zone NOT NULL,
    updated_at timestamp with time zone NOT NULL,
    pfp_index bigint NOT NULL,
    status text,
    claimed_badge public.badge_tier,
    claimed_at timestamp with time zone,
    xp numeric DEFAULT 0 NOT NULL,
    referral_code text,
    referrer_user_id text,
    is_influencer_referrer boolean DEFAULT false NOT NULL,
    referral_earnings_pending bigint DEFAULT 0 NOT NULL,
    referral_earnings_claimed bigint DEFAULT 0 NOT NULL,
    last_claim_tx_hash text,
    last_claim_at timestamp with time zone,
    leagues_won bigint DEFAULT 0 NOT NULL,
    leagues_lost bigint DEFAULT 0 NOT NULL,
    last_notified_streak bigint DEFAULT 0 NOT NULL,
    pro_via_dev boolean DEFAULT false NOT NULL
);


--
-- Name: vouchers; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.vouchers (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    selector text NOT NULL,
    nonce bigint NOT NULL,
    deadline timestamp with time zone NOT NULL,
    expected_value text NOT NULL,
    privy_user_id text,
    wallet_address text,
    league_id text,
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
-- Name: league_rewards league_rewards_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.league_rewards
    ADD CONSTRAINT league_rewards_pkey PRIMARY KEY (id);


--
-- Name: leagues leagues_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.leagues
    ADD CONSTRAINT leagues_pkey PRIMARY KEY (id);


--
-- Name: match_participants match_participants_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.match_participants
    ADD CONSTRAINT match_participants_pkey PRIMARY KEY (match_id, user_id);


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
-- Name: referral_credits referral_credits_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.referral_credits
    ADD CONSTRAINT referral_credits_pkey PRIMARY KEY (id);


--
-- Name: leagues uni_leagues_name; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.leagues
    ADD CONSTRAINT uni_leagues_name UNIQUE (name);


--
-- Name: pending_leagues uni_pending_leagues_name; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.pending_leagues
    ADD CONSTRAINT uni_pending_leagues_name UNIQUE (name);


--
-- Name: users users_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.users
    ADD CONSTRAINT users_pkey PRIMARY KEY (privy_user_id);


--
-- Name: vouchers vouchers_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.vouchers
    ADD CONSTRAINT vouchers_pkey PRIMARY KEY (id);


--
-- Name: idx_vouchers_digest; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX idx_vouchers_digest ON public.vouchers USING btree (digest);


--
-- PostgreSQL database dump complete
--

