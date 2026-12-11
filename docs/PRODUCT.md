# League.fun — Product Backbone

Status: draft v1 for founder validation.
Source: code in the four repos, the deployed contracts, and open issues. Surveyed 2026-08-18.
Scope: this document says what the product is and wants to be. It does not say how the code works.

## 1. Definition

League.fun is fantasy sports for crypto.
A player drafts a team of coins.
The team scores points from real market price movement.
Players compete head-to-head in time-boxed leagues.
~~Winners receive USDC prizes from a smart contract on Base.~~
**Since 2026-10-22 (owner): the docs describe Solana as part of production (`docs/DECISIONS.md` 2026-10-22). A Base league pays its winners from a smart contract on Base. A Solana league pays them from a program on Solana. Production serves Solana once its addresses are set.**
A league lives on one chain, and its money stays on that chain (`docs/DECISIONS.md` 2026-09-23 #11 and #12).

## 2. The player journey

1. ~~**Invite.** A new player needs an invite code. Without a code, the player can only join a waitlist.~~ Sign-up is open since 2026-10-06. A referral link carries an optional code into sign-up.
2. **Sign up.** The player signs up with email, wallet, X, Discord, or Farcaster (Privy). The platform creates an embedded wallet. The player does not need crypto knowledge. Gas is sponsored.
3. **Join a league.** The player pays a USDC entry fee. Fee tiers: Bronze, Silver, Gold. The platform opens a new wave of scheduled leagues on a fixed cadence.
4. **Draft.** The player picks 1 captain and 4 players. The captain scores double. Coins come from the league's coin pool. A coin is used once per team. Reserves are all-or-nothing, never partial (this corrects an earlier draft of this document; the backend enforces it):

   | League | Reserves |
   |---|---|
   | Scheduled | PRO players must submit exactly 3. Non-PRO players submit none. |
   | Custom with "super subs" | Every player must submit exactly 3, PRO or not. |
   | Custom without "super subs" | Nobody submits any, PRO included. |
5. **Compete.** The system pairs players head-to-head each round. Prices are snapshotted every 10 minutes. A win gives 1 point. A draw gives 0.5. A bye gives 1. The player can swap reserves mid-league and keeps the gains already accrued (segment scoring). The player can also name a new captain mid-league.
6. **Win.** At league end, the platform computes League Points (LP = match points + team strength × 100). The top ~30% win. Payouts follow a power law (top-heavy, α = 0.65). Each winner receives at least the entry fee back. The platform keeps a 5% fee.
7. **Claim.** The winner claims USDC directly from the contract. The platform does not hold claims.
8. **Progress.** XP = positive LP × badge multiplier. XP never decreases. XP drives the global leaderboard.

## 3. League types

- **Scheduled leagues.** The platform creates them automatically, one per fee tier, in waves, with season naming ("Degen Summer '26 – #N").
- **Custom leagues.** Users create them. They are private. Players join with a 6-character entry code. Fees are custom. Custom leagues give zero LP/XP. This prevents XP farming.

## 4. Progression and badges

- Streak = consecutive scheduled waves joined. A missed wave breaks the streak.
- Badges by streak: Rookie (2), Expert (4), Master (8), PRO (16).
- XP multipliers: ×1.2, ×1.4, ×1.6, ×2.0.
- A badge must be claimed. It applies only to leagues that end after the claim.
- PRO earned by streak can be lost when the streak breaks.
- PRO can also be bought once on-chain. Mainnet price: 100 USDC.
- PRO unlocks reserves in scheduled leagues and the referral program.

## 5. Referral economy

- Every user has a referral code. Only PRO users and appointed influencers earn from it.
- The referrer earns a share of the platform's 5% fee on each league their referees join.
- The share grows with referee count: 30% → 50%. Influencers get a flat 50%.
- The share is locked into the on-chain voucher at join time. The contract accrues it. Referrers claim it themselves on-chain.
- ~~Signup can require a referral code (invite-gated growth). A config toggle controls this.~~ Removed on 2026-10-06: a referral code is optional, and no toggle exists.

## 6. Identity and custody

- The account is the Privy DID. Email, Twitter, or a wallet log in to the same account.
- The wallet is an attribute of the account. It is not the identity.
- On web, the embedded wallet signs. Gas is sponsored.
- In the Farcaster mini app, the host wallet signs.
- The backend authorizes each join with a signed EIP-712 voucher. The backend cannot move user funds. It holds no treasury key.

## 7. Surfaces

- **Web app** (league.fun). The full product. Mobile-first.
- **Farcaster mini app.** The same app in dual-mode: silent sign-in, host wallet, chain gate. Merged. The launch waits on the signed account association and a real-host run.
- **Embeddable.** The app must run inside external hosts (wallet dapp browsers, e.g. MetaMask-like surfaces). Same code, one host adapter per surface. Target state.
- **Mobile.** PWA first. A native app only if the PWA proves insufficient.

## 8. Notifications

- In-app today: league published, streak at risk, match won, match lost, league completed, referral signup, badge promotion, badge lost, XP awarded. See `docs/WHITEPAPER.md` section 7.4.
- Push today: each type above writes a push for a player with permission and a live subscription.
- Telegram today: new public leagues go to each group with the bot.
- Wanted: Farcaster notifications, email. Not built.

## 9. Admin

- Today: referral performance dashboard with influencer management (real). Analytics page (mock).
- Wanted: business stats — signups, joins, volume, retention, fees earned.

## 10. Trust promises

- Funds move only through the Gateway contract on Base, or the `leaguefun-solana` program on Solana.
- The 5% fee is fixed in the contract.
- Payouts are computed off-chain, but distributed and claimed on-chain. Chain events are the source of truth.
- XP never decreases. Match history is reproducible from price snapshots.

## 11. Founder decisions needed

Archive from the 2026-08-18 survey. The answers above supersede the table. The table stays as history only.

Discrepancies found in the code. Each needs one decision.

> **`docs/WHITEPAPER.md` answers 6 of these questions.** The owner wrote that
> document on 2026-08-20.
>
> - **1, entry-fee tiers.** 5 USDC now, then 10 USDC and 20 USDC. This replaces
>   the $20/$50/$100 copy and the 10/20/50 constants.
> - **2, currency name.** USDC everywhere. The code still uses `*_usdt` field
>   names.
> - **3, brand.** League.fun.
> - **4, invite gate.** ~~The gate is on.~~ ~~To start the public phase, turn off one
>   configuration flag.~~ **Off since 2026-10-06 (owner): the gate and its flag
>   are removed.**
> - **5, custom leagues at launch.** Yes. Sponsored leagues use them.
> - **6, waitlist.** All waitlist users are onboarded. Remove the form.
>
> **The founders answered questions 7 and 8 on 2026-08-21.**
>
> - **7, league size cap.** There is no cap. The product sets no limit. The
>   contract cannot deliver that today: it pays each player in a loop and the gas
>   limit stops the loop near 700 players. ~~Treat 500 players as an engineering
>   limit until Merkle claims ship. Merkle claims are now the work that this
>   answer depends on.~~ **Resolved 2026-10-22 (issue #201): every new league
>   on Base and on Solana settles by Merkle and has no payout loop. The loop
>   remains only in a Base league created before the mainnet upgrade, and the
>   largest such league has 23 players (`docs/MAINNET.md` item 5).**
> - **8, PRO price.** 100 USDC. Confirmed.
> - **9, season naming.** Still open. The founders confirm that seasons arrive
>   later and the cycle is not set.
>
> The founders also **removed the credit and budget cap** from the product. The
> whitepaper described it as a live mechanic. It was an error in their source
> document, and no repository ever had it. See `docs/WHITEPAPER.md` section 3.2.

| # | Question | What the code says today |
|---|----------|--------------------------|
| 1 | Entry fee tiers? | Marketing copy: $20/$50/$100. Backend constants: 10/20/50 (config can override). Confirm the mainnet tiers. |
| 2 | Currency naming? | Contracts and backend use USDC on Base. Older docs and API field names say USDT. Pick USDC everywhere and rename. |
| 3 | Brand? | The code contains League.fun, DeDraft, and LockedIn. Pick one public brand. |
| 4 | Invite gate at launch? | ~~The REQUIRE_REFERRAL_CODE toggle exists. Decide the launch policy.~~ Answered 2026-10-06: sign-up is open, and the toggle is deleted. |
| 5 | Custom leagues at launch? | The backend supports them fully. The dashboard flow is real. The standalone custom-league page is fake. Decide the launch scope. |
| 6 | Waitlist? | The waitlist form submits nowhere. Wire it or remove it. |
| 7 | League size cap? | Prize distribution has a gas ceiling near 700 players. Cap leagues at 500 until Merkle claims ship. |
| 8 | PRO price? | 100 USDC on mainnet. Confirm. |
| 9 | Season naming? | "Degen Summer '26" is a hardcoded constant. Decide cadence and naming process. |
