# The Farcaster mini app: launch, wallets, notifications

Everything about the mini app that is NOT code in `apps/web`: the wallet
decision and what it costs, how to sign the account association, what
`apps/api` must implement for notifications, and the checklist to run the first
time League.fun is opened in a real Farcaster client.

The code side is documented in `apps/web/CLAUDE.md` § "The Farcaster mini app".

---

## 1. Which wallet signs — the decision

**Decided (owner, 2026-10-13): `embedded`.** The mini app uses League.fun
wallets. The League.fun wallet signs every money action with no prompt, and
League.fun pays the gas. The player never pays gas in the mini app.
`docs/DECISIONS.md` (2026-10-13) has the entry. ~~**Decided (CerveFi,
2026-09-14): `host`.** Inside the mini app, the Farcaster client's wallet is the
League.fun wallet, and the player pays the gas from it.~~ The sections below
record the trade as it was argued before the 2026-09-14 decision.

`VITE_MINIAPP_SIGNER` is the switch. `embedded` (the default) or `host`.
`host` stays as an escape hatch: production sets it until the device test in
§5 passes. Test leaves it unset.
Everything the flag changes lives in `MiniAppSigner` /
`FarcasterHostAdapter` (`packages/core/src/host/FarcasterHostAdapter.ts`).

### The problem with `host`

The Farcaster client injects a wallet; we sign with it. Three consequences,
and they compound:

1. **A prize won on one surface cannot be claimed on the other.**
   `Gateway.claim()` pays `msg.sender` from `_claimables[msg.sender]`, and the
   claimable is credited to whichever address joined. Join on web (Privy
   embedded address `A`), open the mini app (Farcaster address `B`), tap Claim
   → `NothingToClaim`. The reverse strands mini-app winnings in a browser.
   Tracked as an open issue: the mini app cannot claim.
2. **The backend cannot record a Farcaster address as canonical.**
   `apps/api/pkg/privy/client.go` `GetEmbeddedWallet` selects the linked
   account with `type == "wallet" && wallet_client_type == "privy"` — the Privy
   embedded wallet, and nothing else. A Farcaster host address can only ever
   reach `users.wallet_address` through `SetWalletAddressIfNull` on a
   mini-app-first join, where it then blocks the real one. The surface is
   structurally at odds with the account model, not merely different from it.
3. **Gas cannot be sponsored.** We sponsor wallets we created. A Farcaster
   wallet is the player's own and no paymaster of ours can pay for it — so a
   Farcaster player needs ETH on Base before they can enter a **free** league,
   which is the exact opposite of `docs/PRODUCT.md` §2.

### Why `embedded` is not simply the answer

It is officially supported — Privy publishes a mini-app guide and a
first-party example that uses `useLoginToMiniApp` for identity and
`useSendTransaction` on the embedded wallet for signing, which is precisely
the shape we already have. But it depends on things this repo cannot verify:

| Prerequisite | Where it lives | If it is wrong |
|---|---|---|
| `https://farcaster.xyz` in Privy's **allowed domains** | Privy dashboard | Privy's wallet iframe is refused by `frame-ancestors` on Farcaster **web** and signing fails outright. Privy documents this as REQUIRED for mini apps. |
| App is on Privy **TEE execution** | Privy dashboard → Wallets → Advanced | Native gas sponsorship is unavailable; it is a documented hard requirement. (If sponsorship works on web today, the app is already on TEE.) |
| Sponsorship works *inside* a mini app | unverifiable from docs | Privy documents mini apps and gas sponsorship separately and never together. Plausible — sponsorship executes server-side, not in the browser — but unproven until run in a real client. |
| Embedded wallet exists for a mini-app-FIRST player | code | Privy states automatic embedded-wallet creation is **not supported** in mini apps. A player whose first-ever League.fun session is the mini app may need `useCreateWallet` called explicitly. **Not yet implemented.** |

Two softer costs: the player confirms in Privy's modal rather than their
client's native sheet (a slightly foreign interaction for a Farcaster user),
and if Farcaster's app ranking uses transaction attribution — the FAQ lists
"EVM and SOL transactions within your app" as a signal — transactions
broadcast through Privy may not be attributed to the mini app. That last point
is inference, not documentation.

### Recommendation

~~**Move to `embedded`, but only after the two dashboard prerequisites are
confirmed and §5's wallet section passes in a real client.** It is the only
option under which the mini app is the player's actual account rather than a
second one, and it deletes B3 with no backend change at all. But it is a
genuine trade with an external dependency, so the default stays `host` and
the flip is a decision someone makes deliberately, not one this port made on
their behalf.~~

~~If `host` is kept instead, B3 stays open and the backend needs a second
verified wallet per DID — a schema change, a claim-address selection UI, and
a rule for which address a *new* prize is credited to.~~

**Superseded on 2026-09-14:** CerveFi kept `host`. The API accepts the
client's wallet through its Farcaster verification, with no schema change. A
self-paid join checks the ETH balance before it signs. A prize stays with the
wallet that joined, so each surface claims its own prizes.

### On the web (2026-10-12)

~~On the web, a Farcaster account with no embedded wallet is read-only. It
sees its balance and prizes, and `FarcasterPlayNotice` sends every play
action to the mini app (`docs/DECISIONS.md`, 2026-09-14 #4 and
2026-09-15 #1).~~ **Replaced 2026-10-12** (`docs/DECISIONS.md`, 2026-10-12):
a Farcaster account that signs in on the web gets a League.fun EVM wallet
and a League.fun Solana wallet, like any other account. It joins, claims,
and withdraws on the web with the EVM wallet.

- `users.wallet_address` is fill-only. An account that joined in the mini app
  first keeps its Farcaster address there~~, and referral credit still points
  to it~~. New referral credit goes to the League.fun wallet; an older
  balance stays on the Farcaster address (`docs/DECISIONS.md`, 2026-10-13).
- A web join asks for a voucher for the League.fun wallet. The API accepts it
  through the account's Privy wallets
  (`TestIsOwned_FarcasterAccountJoinsOnTheWebWithItsEmbeddedWallet`).
- A prize follows the wallet that joined. Mini app prizes stay claimable in
  the mini app.
- ~~Inside the mini app nothing changes: the host wallet signs, and Privy
  creates no wallet there.~~ Replaced 2026-10-13: see "In the mini app"
  below. `loginToMiniApp` in `@privy-io/react-auth/farcaster` authenticates
  and sets the user. It does not run the create-on-login check, so the mini
  app creates the wallets itself.
- ~~The wallets split by surface. On the web, the League.fun EVM wallet signs.
  In the mini app, the Farcaster client wallet signs.~~ Under `embedded` the
  League.fun EVM wallet signs on both surfaces. A claim UI offers a claim only
  on the surface that signs for the wallet that holds the prize (`claimPlace`
  in `packages/core/src/claim.ts`).
- ~~A web session that signed in before the change has no League.fun wallet
  yet, because Privy creates it only at sign-in. The join guard and the
  wallet page ask the player to sign out and back in
  (`walletNeedsNewSignIn` in core).~~ Replaced 2026-11-12: the app is the
  only creator of the EVM wallet (`docs/DECISIONS.md`, 2026-11-12). A web
  session with no League.fun EVM wallet creates one at once
  (`useEnsureWallet` in `apps/web/src/host/PrivyRuntime.tsx`). If every
  attempt fails, the join guard and the wallet page offer "Set up my wallet".
- The web also reads the recorded Farcaster wallet when Privy did not link
  it. Its prizes and referral fees show with "Claim this in the League.fun
  mini app."

### In the mini app (2026-10-13)

- Sign-in runs `loginToMiniApp`, which creates no wallet. `PrivyRuntime` then
  calls Privy's `createWallet()` for the EVM wallet, and the Solana wallet
  follows (`useEnsureWallet`). Verified in `@privy-io/react-auth` 3.47.0,
  3.51.0, 3.51.2, 3.51.4 and 3.52.1: `farcaster.mjs` only authenticates and
  sets the user.
- The League.fun wallet signs joins, creates, PRO, withdrawals and its own
  claims, silently and sponsored.
- The Farcaster wallet is a brought wallet. It connects at sign-in and funds
  the League.fun wallet through "Use your Farcaster wallet balance": a
  `ReceiveWithAuthorization` signature that the League.fun wallet submits.
  When the Farcaster wallet cannot sign typed data, or returns an ERC-6492
  signature, it sends a plain USDC transfer and pays that gas
  (`transferFallbackApplies`). The profile and wallet page show its USDC with
  "Use it to join" (`FarcasterWalletCard`).
- A prize or referral balance owed to the Farcaster wallet (an earlier mini
  app join) is claimed by that wallet, with its own prompt and gas.
  `Gateway.claim()` pays `msg.sender`. `FarcasterHostAdapter` sends from the
  client wallet only for a claim or a transfer into the League.fun wallet.
- `users.wallet_address` stays the Farcaster address for an existing mini app
  account. The API accepts the new League.fun wallet through Privy, also when
  a wallet set was cached before the wallet existed
  (`TestIsOwned_WalletCreatedAfterTheSetWasCachedIsAccepted`).
- On the web, the Farcaster client wallet has no browser connector, even when
  Privy links it. `GET /users/self/farcaster-wallets` names it, and its prizes
  show "Claim this in the League.fun mini app." Any other linked wallet that
  is not connected keeps "unlock your wallet extension".

**Do not ship "user chooses".** Two signing paths means two addresses per DID,
which is B3 twice with a settings screen in front of it.

---

## 2. Signing the account association

Until this is done the domain is not a verified mini app: `addMiniApp()` fails
with `AddMiniApp.InvalidDomainManifest`, no notification token is ever minted,
and clients will not offer "open in app". A **mainnet build refuses to
compile** without it (see §4).

1. Deploy the app to its **real production domain** first. The signature binds
   to an exact FQDN — no scheme, no port, no path — and subdomains are
   significant (`league.fun` and `www.league.fun` are different domains).
2. Open **<https://farcaster.xyz/~/developers/mini-apps/manifest>** and enter
   the domain. Sign with the Farcaster account that will own the mini app; the
   signature comes from that account's **custody address or a valid auth
   address**, which is why this is done in Farcaster's own tool and never in
   this repo. No key belonging to League.fun is involved.
3. The tool returns three base64url strings. Decoded they read:
   - `header` → `{"fid": <owner fid>, "type": "custody", "key": "0x…"}`
   - `payload` → `{"domain": "league.fun"}`
   - `signature` → the signature over `header + "." + payload`
4. Set them in the production build's environment:
   ```
   VITE_FC_ACCOUNT_ASSOCIATION_HEADER=…
   VITE_FC_ACCOUNT_ASSOCIATION_PAYLOAD=…
   VITE_FC_ACCOUNT_ASSOCIATION_SIGNATURE=…
   ```
   They are **public** — they end up in a file anyone can fetch. They are a
   proof of ownership, not a secret. They still must never be committed.
5. Rebuild and confirm:
   `curl https://league.fun/.well-known/farcaster.json | grep UNSIGNED` prints
   nothing.

The signature is domain-bound, so a preview deploy on another host cannot
reuse it and does not need to: an unsigned non-mainnet build warns and works
in every respect except domain verification.

**Also required before the mini app can be framed at all:** any CSP on the
public app must allow the Farcaster client in `frame-ancestors` (see
`docs/DEPLOY.md` §4). `frame-ancestors 'none'` — which Privy's own CSP guide
recommends for ordinary apps — makes the mini app impossible.

---

## 3. Notifications — the backend half

**The client half is implemented** (`apps/web/src/host/miniappSdk.ts`,
`hooks/useMiniAppNotifications.ts`, `components/MiniAppNotifications.tsx`):
it asks the player to add the mini app after a successful join, keeps a
standing control on the profile page, tracks added/muted state from
`sdk.context` plus the host's live events, and never re-prompts after a
decline. The manifest publishes `webhookUrl`.

**None of it delivers a single notification without the server half below,
which lives in `apps/api`.**

### 3.1 The endpoint

```
POST  {VITE_API_URL}/farcaster/webhook
```

The path is fixed by `WEBHOOK_PATH` in `apps/web/vite/farcasterManifest.ts`;
change it in both places or not at all. It is **unauthenticated** in the
session sense — Farcaster's servers call it, not a browser. Authenticity comes
from the signature, never from the caller.

Always answer **200** once the event is durably stored. A non-2xx makes
Farcaster retry, and a 500 on a duplicate is how a token gets dropped.

### 3.2 The request body

JSON Farcaster Signature. Three base64url strings:

```json
{ "header": "<base64url>", "payload": "<base64url>", "signature": "<base64url>" }
```

Decoded `header`:

```json
{ "fid": 1234, "type": "app_key", "key": "0x<ed25519 public key>" }
```

Note `type` is **`app_key`** here. That is a different type from the
`custody`/`auth` in the account association of §2 — do not share a validator.

Decoded `payload` is one of four:

```json
{ "event": "miniapp_added", "notificationDetails": { "url": "...", "token": "..." } }
{ "event": "miniapp_removed" }
{ "event": "notifications_enabled", "notificationDetails": { "url": "...", "token": "..." } }
{ "event": "notifications_disabled" }
```

- `notificationDetails` is **optional** on `miniapp_added` (a client that
  treats adding as enabling sends it; one that does not, does not) and
  **required** on `notifications_enabled`.
- **Accept `frame_added` and `frame_removed` as aliases** of `miniapp_added`
  and `miniapp_removed`. The SDK renamed these and its own Node parser still
  ships a legacy alias map, so hosts on the old names are still expected. A
  hand-rolled parser that ignores them silently drops those users' tokens.

### 3.3 Verifying the signature

`signature` is Ed25519 over the ASCII string `header + "." + payload` — the
**encoded** forms, joined with a literal dot — under the public key in
`header.key`. Verifying the bytes is not enough on its own: `header.key` must
be a currently-valid app key for `header.fid`, which requires asking a
Farcaster hub or a provider (Neynar's `verifyAppKeyWithNeynar` is what the
official Node package uses). **Decide this before implementing** — it is the
one part with an external dependency, and skipping it means anyone who can
reach the endpoint can register a notification token against any FID.

### 3.4 Storage

Tokens are scoped per **(client, app, FID)**: the same player using two
Farcaster clients yields two tokens, both valid.

```sql
CREATE TABLE farcaster_notification_tokens (
    id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    fid         BIGINT NOT NULL,
    client_fid  BIGINT NOT NULL,           -- which client issued it
    token       TEXT   NOT NULL,
    url         TEXT   NOT NULL,           -- POST sends HERE; never hardcode
    user_id     TEXT   REFERENCES users(privy_user_id) ON DELETE CASCADE,
    created_at  TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at  TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    revoked_at  TIMESTAMPTZ,
    UNIQUE (fid, client_fid)
);
CREATE INDEX idx_fc_tokens_user_live
    ON farcaster_notification_tokens (user_id) WHERE revoked_at IS NULL;
```

Event handling:

| Event | Action |
|---|---|
| `miniapp_added` **with** `notificationDetails` | upsert on `(fid, client_fid)`; clear `revoked_at` |
| `miniapp_added` **without** | record the add; no token to store |
| `notifications_enabled` | upsert; clear `revoked_at` |
| `miniapp_removed`, `notifications_disabled` | set `revoked_at`; stop sending |

**Store the `url` you were handed and POST to that.** It differs per client
and has changed before; a hardcoded endpoint breaks silently for everyone on
the client that moved.

### 3.5 The missing link: FID → DID

**This is the part with no existing machinery, and nothing works without it.**
The webhook knows a FID. Everything in our database is keyed by the Privy DID.

The mapping already exists in Privy: a user who signed into the mini app (or
used the profile page's "Link Farcaster") has a linked account of type
`farcaster` carrying `fid`. Add `users.farcaster_fid BIGINT UNIQUE`, populated
the same way `wallet_address` is — at registration from the Privy user record,
and lazily re-resolved by the `walletresolve`-style backoff for users who link
later. Then `farcaster_notification_tokens.user_id` is a lookup, and a token
that arrives before the link is resolved is backfilled when it is.

An unmatched FID is normal (someone added the mini app before signing in) and
must not be an error. Keep the row with `user_id IS NULL` and match it later.

### 3.6 Which of the four notification types to send

`notifications` (migration 013) is already an outbox with four typed events.
Three of them are worth a push; one is not.

| Type | Push? | Title (≤32) | Body (≤128) | `targetUrl` |
|---|---|---|---|---|
| `league_completed` | **Yes** — the highest-value one, and exactly what the join-time prompt promises | `League settled` | `{league_name} finished — you placed {final_rank} of {total_participants}.` | `/leagues/{league_id}` |
| `referral_signup` | **Yes** | `New referral` | `{referee_username} signed up with your code.` | `/referral` |
| `badge_promotion` | **Yes** | `Badge unlocked` | `You've reached {tier}.` | `/profile` |
| `badges_lost` | **No** | — | — | — |

`badges_lost` stays in-app only. A push that says "you lost your badges" is a
notification whose best outcome is being ignored and whose likely outcome is
being turned off — taking the other three with it. It is also emitted lazily
on the next streak read, so its timing is arbitrary.

### 3.7 Sending

```
POST <stored url>
{
  "notificationId": "<the notifications row's UUID>",
  "title": "League settled",
  "body": "Alpha League finished — you placed 3 of 12.",
  "targetUrl": "https://league.fun/leagues/8f3c…",
  "tokens": ["<token>", …]          // at most 100 per request
}
```

Response — note the `result` wrapper, which some docs omit:

```json
{ "result": {
    "successfulTokens": [], "invalidTokens": [],
    "rateLimitedTokens": [], "failedTokens": [] } }
```

- `invalidTokens` → set `revoked_at`. They will never work again.
- `rateLimitedTokens` → retry later; not an error.
- `failedTokens[]` → `{token, fid?, reason}` with reason in
  `domain_mismatch | target_url_mismatch | no_webhook_url | invalid_token | unknown`.

Constraints that bite:

- **`targetUrl`'s hostname must exactly match the mini app's domain.** A
  subdomain mismatch returns `target_url_mismatch` and **permanently
  invalidates the affected tokens**. Build it from the same value as
  `VITE_APP_URL`.
- Limits: `notificationId` ≤128, `title` ≤32, `body` ≤128, `targetUrl` ≤1024,
  100 tokens per request.
- Rate limits: **1 per 30s per token** and **100 per day per token**.
- Hosts deduplicate on `(FID, notificationId)` for 24h. Using the
  `notifications` row UUID as `notificationId` makes a retried send idempotent
  for free — do that rather than generating a fresh id per attempt.

### 3.8 Suggested shape

Add `farcaster_sent_at TIMESTAMPTZ` to `notifications` and run a scheduler
tick that selects rows where `farcaster_sent_at IS NULL`, the type is one of
the three above, and the user has a live token; batches by `url`; and stamps
the column from `successfulTokens`. The outbox already exists — this is a
second reader of it, not a second outbox.

---

## 4. Environment variables

| Variable | Default | What it does |
|---|---|---|
| `VITE_APP_URL` | `https://league.fun` | The origin baked into the manifest and the `fc:miniapp` embed. Wrong value ⇒ the mini app launches someone else's URL. |
| `VITE_FC_ACCOUNT_ASSOCIATION_HEADER` / `_PAYLOAD` / `_SIGNATURE` | placeholder | Domain proof, §2. **A mainnet build fails without them.** |
| `VITE_FC_ALLOW_UNSIGNED_MANIFEST` | unset | Downgrades that failure to a loud warning. For a staging host on mainnet that cannot be signed. Nothing else. |
| `VITE_FC_WEBHOOK_URL` | `{VITE_API_URL}/farcaster/webhook` | Omitted from the manifest unless it resolves to an absolute `https://` URL. |
| `VITE_MINIAPP_SIGNER` | `embedded` | §1. `embedded` or `host`; anything else fails at boot. Production sets `host` until §5 passes. |
| ~~`VITE_FC_MINIAPP_URL`~~ | ~~empty~~ | ~~The mini app's link. The web shows it to a Farcaster account that cannot sign in a browser. Empty hides the button; a value that is not an https URL fails at boot.~~ **Removed 2026-10-12** with the web read-only mode. |

The unsigned marker is one greppable token:

```
grep -r UNSIGNED_FARCASTER_MANIFEST dist/     # silence == signed
```

---

## 5. Pre-flight checklist

**Run this the first time League.fun is opened in a real Farcaster client.**
None of it can be exercised locally: `?miniapp=1` forces the candidate gate
and exercises the lazy-load path, the manifest and the layout, but
`probeMiniApp()` still finds no host, so no host behaviour below is simulated
by it. The unit tests cover the logic; this covers the integration.

Tools: <https://farcaster.xyz/~/developers/mini-apps/preview?url=…> and
<https://farcaster.xyz/~/developers/mini-apps/debug>.

### A. Before opening anything

- [ ] `curl https://<domain>/.well-known/farcaster.json` returns JSON,
      `Content-Type: application/json`, and **not** `index.html`.
      *Correct: the SPA catch-all did not shadow it.*
- [ ] That JSON contains no `UNSIGNED_FARCASTER_MANIFEST`, and its
      `accountAssociation.payload` decodes to exactly this domain.
- [ ] `miniapp.homeUrl` has no doubled slash and is this domain.
- [ ] `webhookUrl` is present and reachable (`curl -X POST` returns something,
      not a connection refusal). Absent ⇒ notifications will never work, and
      that is a decision, not an accident.
- [ ] Response headers permit framing: no `X-Frame-Options: DENY`, and any
      `Content-Security-Policy` has a `frame-ancestors` that includes the
      Farcaster client. *If this is wrong, the app cannot be framed at all and
      everything below is unreachable.*
- [ ] `https://<domain>/farcaster/hero.png` is **exactly 3:2**, and icon/splash
      load. *A different ratio is cropped and a wordmark ends up half-missing
      in every cast.*
- [ ] Paste a `https://<domain>/` link into a cast composer: it renders as a
      card with the button "Play League.fun", not as a bare URL.

### B. First launch

- [ ] The splash clears within a second or two.
      *Correct: the app is visible. If it hangs on the splash forever,
      `sdk.actions.ready()` never fired — check the console for a failed
      `miniappSdk` chunk.*
- [ ] The app has PAINTED before the splash clears — no flash of blank screen.
- [ ] Nothing is hidden behind the client's chrome: the header clears the top,
      the bottom tab bar clears the home indicator.
      *Correct: `document.documentElement.style` shows non-zero
      `--lf-safe-top` / `--lf-safe-bottom` on a device that has them. Inside
      an iframe `env(safe-area-inset-*)` is always 0, so if these are 0 on a
      notched phone, `sdk.context` was not read.*
- [ ] Run it on **both** platforms. Farcaster web nests us in an iframe;
      mobile is a WebView where we are the top-level document. Only the web
      case can hit `frame-ancestors` problems.

### C. Identity — the one that can lose a player's account

- [ ] Open as a Farcaster user **whose account is already linked** to an
      existing League.fun Privy user. *Correct: signed in with no prompt, and
      the DID, XP, badges and leagues are the same as on web.*
- [ ] Open as a Farcaster user who has **never** used League.fun.
      *Correct: a new account is created and the app is usable. Expected.*
- [ ] ⚠️ Open as a user who has a web account with a **different** login
      (email) and has **not** linked Farcaster. *Expected today: a SECOND DID
      with no XP and no leagues. This is why the profile page's "Link
      Farcaster" card exists. Confirm the failure mode is what you expect
      before real players hit it.*
- [ ] Navigate between screens: no re-prompt to sign in.

### D. Wallet and money

- [ ] The read-only banner ("its wallet can't sign on …") appears when it
      should and **not** when it should not. On a mainnet build in a normal
      client it must not appear.
      *A banner here TOGETHER with a "Sign in" button in the header means
      `MiniAppRuntime` did not mount: nothing published the wallet port, so
      `UNAVAILABLE_PORT` answered both questions. Neither symptom is about the
      player's client. The console may say nothing at all — a chunk that loads
      and is then discarded logs no error — so check that `MiniAppRuntime` is
      in the tree before you suspect the host. The banner alone no longer
      means a late chunk: the chain gate waits for the real port, so
      `MiniAppNotice` can only cache an answer the host itself gave.*
- [ ] Join a **free** league end to end. *Correct: five steps, then "You're
      in", and the entry is visible on web under the same account.*
- [ ] Join a **paid** league. *Correct: the confirmation names the amount and
      the recipient — under `host` this is the client's own sheet; under
      `embedded` it is Privy's modal and must NOT show raw calldata.*
- [ ] Reload mid-join. *Correct: it resumes rather than requesting a second
      voucher and charging twice.*
- [ ] **Claim a prize won on WEB, from inside the mini app.**
      *Under `host`: expect this to FAIL (`NothingToClaim`) — that is B3, and
      confirming it is the point. Under `embedded`: expect it to SUCCEED.
      This single check is the whole wallet decision, observed.*
- [ ] Check `getActiveWalletAddress()` against the web session's address.
      Same ⇒ `embedded` is live. Different ⇒ `host`.

If `VITE_MINIAPP_SIGNER=embedded` (the default), additionally:

- [ ] On Farcaster **web**, the console shows no
      `Refused to load https://auth.privy.io/apps/…/embedded-wallets … frame-ancestors`.
      *If it does, `https://farcaster.xyz` is missing from Privy's allowed
      domains and no transaction can be signed. Fix the dashboard, not the code.*
- [ ] A transaction succeeds with **no ETH in the wallet**.
      *Correct: sponsorship applied. If it fails as `sponsorship_unavailable`,
      the paymaster is unfunded or the app is not on TEE execution (blocker
      B4). If it fails as `insufficient_funds`, sponsorship did not apply at
      all — do not ship `embedded`.*
- [ ] A player whose **first ever** session is the mini app gets a working
      wallet. *`PrivyRuntime` calls `createWallet()` after sign-in. If no
      League.fun wallet appears, check the console for
      `[auth] evm wallet creation failed`.*
- [ ] An existing mini app account (Farcaster wallet in
      `users.wallet_address`) gets a League.fun wallet at its next open and
      joins with it.
- [ ] "Use your Farcaster wallet balance" in the join sheet: the Farcaster
      wallet asks for a signature, then the join runs with no further prompt.
- [ ] The same on **Base App**: an undeployed smart wallet falls back to one
      transfer prompt, and the join then runs. *Watch for a send that never
      confirms: the connector may return a user operation hash.*
- [ ] A prize owed to the Farcaster wallet: Claim shows the client's own
      sheet and the wallet pays gas. A prize owed to the League.fun wallet:
      Claim shows no prompt.

### E. Notifications

- [ ] Complete a join. *Correct: the "Notify me" card appears in the success
      sheet — once.*
- [ ] Tap **No thanks**, then join again. *Correct: it does not come back.*
- [ ] Tap **Notify me**. *Correct: the client's add sheet opens; accepting
      shows "Added. We'll ping you here…". If it fails with
      `AddMiniApp.InvalidDomainManifest`, the association is unsigned or signed
      for another domain — §2.*
- [ ] The backend received a `POST /farcaster/webhook` with
      `event: "miniapp_added"` and a token, and stored it against the right
      DID. *Requires §3 to be built; until then this is the expected gap.*
- [ ] Profile page shows **On**.
- [ ] Turn notifications off in the client's own settings without removing the
      app. *Correct: the profile card flips to **Muted** WITHOUT a reload, and
      offers no "Turn on" button (only the client can undo it).*
- [ ] Remove the mini app. *Correct: the card offers "Turn on" again; the
      backend received `miniapp_removed` and revoked the token.*
- [ ] Send a real notification and tap it. *Correct: it opens the mini app at
      `targetUrl`, and `sdk.context.location.type === "notification"`.*

### F. Everything else

- [ ] Tap an external link (`target="_blank"`). *Correct: the client opens it.
      A dead tap means `openUrl` interception is broken.*
- [ ] On desktop and on a phone, tap "Add X profile" and "Link Discord" with
      no browser session. *Correct: a browser opens `/profile`, asks for a
      sign-in, and starts the link after a Farcaster sign-in. Back in the mini
      app, the row shows the account with no reload.*
- [ ] Sign in to that browser with another account. *Correct: the row says to
      use the mini app's Farcaster account, and nothing links.*
- [ ] On a phone with the X app, tap "Follow @Leaguedotfun" in the mini app and
      in the mobile browser. Record which app opens: the host decides in the
      mini app, and the OS decides in the browser (`docs/DECISIONS.md`,
      2026-11-05).
- [ ] Confirm the Farcaster SDK is still a **lazy** chunk: in a normal browser
      tab, no `miniappSdk-*.js` is requested on the dashboard.
- [ ] `pnpm --filter '@leaguefun/*' check` exits 0.

---

## 6. Known gaps at time of writing

1. ~~**B3 is open under the default signer.**~~ Closed under `embedded`, the
   default since 2026-10-13. Open under `host`. §1.
2. **The notification server half does not exist.** §3. The client asks, the
   manifest declares a webhook, and nothing is listening.
3. **`users.farcaster_fid` does not exist**, so a token cannot be attributed
   to a player even once the endpoint is written. §3.5.
4. **The account association is unsigned.** §2. Needs the production domain.
5. **The Privy paymaster is unverified** (blocker B4) — it matters for the web
   surface today and for `embedded` doubly.
6. ~~**A mini-app-first player under `embedded` may have no wallet.** §1.~~
   Closed 2026-10-13: `PrivyRuntime` creates it. The device test in §5
   confirms it.
