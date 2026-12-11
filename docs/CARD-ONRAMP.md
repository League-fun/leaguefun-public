# Card purchases through Aurea

League.fun uses Aurea's "Card Onramp for Your Own Wallets" flow to buy USDC for the player's wallet.
A Base wallet receives USDC on Base. A Solana wallet receives USDC on Solana.
Aurea and its payment provider run identity verification, payment, and delivery.
League.fun does not collect card details or hold a provider wallet key.

Only the League.fun API talks to Aurea. The API signs each call with the tenant API key and secret, and Aurea checks the signature.
Aurea does not open cross-origin resource sharing (CORS) to other domains.
The browser calls League.fun's own API. See the [decision of 2026-10-06](DECISIONS.md).

The [implementation plan](plans/2026-09-28-card-onramp.md) records the earlier browser-side design.

## Enable the provider

Before you enable purchases, ask Aurea to configure these items:

1. Switch on the card onramp and tenant wallets for the tenant in the sandbox. Until then, Aurea answers `CARD_ONRAMP_OFF` or `CARD_ONRAMP_TENANT_WALLETS_OFF`.
2. Offer the `usdc/base` pair. For Solana purchases, also offer `usdc/solana`.
3. Register the return URLs `https://test.league.fun/wallet` and `https://league.fun/wallet`.
4. Complete a full sandbox purchase on test.league.fun, through the payment widget, including the identity check. If the widget does not load, ask Aurea whether the domains need registering. Aurea's "Card to Crypto" guide lists that step, and the "For Your Own Wallets" guide does not.
5. Switch on the card onramp and tenant wallets in production.

## Configure League.fun

| Field | Test | Production |
| --- | --- | --- |
| `card.is_testnet` | `true` | `false` |
| `card.return_url` | `https://test.league.fun/wallet` | `https://league.fun/wallet` |
| `card.client_ip_header` | `CF-Connecting-IP` | `CF-Connecting-IP`. See [Player IP address](#player-ip-address) |
| `card.enabled` | `true` | `true` |
| `card.solana_enabled` | `true` | `true` |

The API reads two secret fields:

| Secret field | Repository secrets |
| --- | --- |
| `aurea_tenant_api_key` | `TEST_AUREA_TENANT_API_KEY`, `PROD_AUREA_TENANT_API_KEY` |
| `aurea_tenant_api_secret` | `TEST_AUREA_TENANT_API_SECRET`, `PROD_AUREA_TENANT_API_SECRET` |

Configure both secrets together. The deploy validates the configuration and the secrets before it replaces the running API.
Startup also refuses an incomplete configuration. With no secrets and purchases disabled, the integration stays dormant.

Live purchases require gateway chain ID 8453. A sandbox configuration cannot run on the Base mainnet deployment.
With `card.solana_enabled` off, the API refuses a Solana wallet with `card_pair_unavailable`, and a purchase already open stays readable.
With `card.enabled: false` and the secrets set, players can still read purchases they opened. They cannot open new ones.
A saved purchase whose open answer was lost has no session ID to read, so discard is its only exit.
The player never received a hosted link for it, so no payment can exist for it.

The tenant secret never leaves the API. Error reports redact both secrets.

## Player IP address

Aurea requires `customerIp`, the player's public IP address. The payment provider uses it to decide whether it can serve the player.

The API publishes port 80 to Cloudflare. The socket peer is the docker gateway, not the player.
Cloudflare puts the player's address in the `CF-Connecting-IP` header.
Port 80 is open to the internet, so a client can skip Cloudflare and forge that header.

`card.client_ip_header` names the header that the API trusts:

- Empty: the API uses the socket peer. Behind Cloudflare, that address is private, and the API refuses every purchase with `card_customer_ip`.
- `CF-Connecting-IP`, the only other accepted value: the API reads only that header. A request without a single valid public IP in it is refused. The API never falls back to the socket peer.

Operator steps, in this order, for each environment:

1. ~~Firewall port 80 so that only [Cloudflare's published ranges](https://www.cloudflare.com/ips/) can connect.~~ Carry the API through the Cloudflare Tunnel and bind port 80 to `127.0.0.1` ([`DEPLOY-RUNBOOK.md` §17](DEPLOY-RUNBOOK.md), [decision of 2026-11-10](DECISIONS.md)). ~~Test does this once its DNS record moves. Prod does not yet.~~ Test and prod do this.
2. Set `card.client_ip_header: "CF-Connecting-IP"` in `deploy/$ENV/config.yaml`.
3. Set `card.enabled: true`.

Test runs steps 2 and 3 before step 1, so that the owner can rehearse a sandbox purchase end to end (owner, 2026-10-06).
Until step 1 is done on test, a client can forge its address to Aurea's sandbox. No money moves in the sandbox.
~~Production follows the order above.~~ Production also runs steps 2 and 3 before step 1 (owner, 2026-11-06). See the [decision of 2026-11-06](DECISIONS.md).
Until step 1 is done on production, a client can forge the address that Aurea uses for eligibility, on a real purchase.

~~Cloudflare Authenticated Origin Pulls is a stronger alternative to step 1.~~ The tunnel replaced the firewall in step 1 (2026-11-10). A closed bare IP also lets `rate_limit.trusted_proxies` work; see `docs/DEPLOY-RUNBOOK.md`.

## Runtime behavior

The card option appears only in the deposit dialog on the Wallet and Profile pages.
The join sheet and a failed Buy PRO purchase tell the player to finish there first, then open the Wallet page.
The hosted-page fallback replaces the current screen, so it would lose those flows.

The player signs nothing. The API checks that the wallet belongs to the player, with the same check that league entry uses.
For a Solana wallet, Privy's list of the player's wallets decides.
Then the signed call is League.fun's statement to Aurea that the wallet serves the player.
Smart-contract wallets work, because no signature is needed.

The API names the player at Aurea with an `externalId` derived from the Privy DID. A wallet is never the identity.

The destination wallet decides the pair: `usdc/base` for a `0x` address, and `usdc/solana` for a base58 address.
A league's money stays on its chain, so a purchase never delivers on the other chain.
The API refuses a provider session whose pair does not match the address family.
The deposit dialog offers the card on the Solana network only for the session's own Solana wallet.

The API opens each purchase in `eur` for a request from the euro area and in `usd` elsewhere, from Cloudflare's `CF-IPCountry` header.
Aurea ignores the player's location when it picks a currency, so the API must name one. See the [decision of 2026-10-07](DECISIONS.md).
The currency is part of Aurea's idempotency comparison. When a replay from another country is refused, the API retries once with the other currency.
Every purchase names its destination wallet. The API never attests a default wallet.

| Route | Purpose |
| --- | --- |
| `GET /card/config` | Whether purchases are on, and in which environment |
| `POST /card/purchases` | Opens a purchase, or replays it for the same idempotency key |
| `GET /card/purchases/:id` | Reads one of the player's purchases |

The API answers only a fixed set of error codes. It never forwards provider text.
It forwards the hosted link and, when the session has one, the widget's client secret and publishable key.
The tenant API secret never leaves the API. See the [decision of 2026-10-07](DECISIONS.md).

### Payment widget

On the web, Continue mounts the payment provider's widget inside the deposit dialog.
It is not a second dialog: a nested dialog is not portalled, so the deposit panel would clip it.
The widget's scripts load from the provider's domains the first time the dialog opens.
The client secret stays in component state. It never enters a League.fun URL, a log, browser storage, or the query cache.
The provider puts the secret in its own iframe URL. Session replay blocks that element, so a recording does not keep it.

The widget's status events are hints. On a settled status, and when the player closes the dialog, the app reads the purchase from the API.

The app opens Aurea's hosted page instead in three cases:

- The session has no client secret. Aurea sends `null` when the provider's widget opens only in the hosted page.
- The widget's scripts fail to load, or the widget fails after it loads. The form always offers the hosted page.
- The player is in the Farcaster mini app. The hosted page opens in the system browser.

The widget's frame asks for the camera for identity checks.
`apps/web/public/_headers` allows the camera for Stripe's origins only. The page itself has no camera access.

| API error | Meaning |
| --- | --- |
| `card_unavailable` | Card purchases are off or not configured, or Aurea refused the `externalId` |
| `card_signature` | Aurea refused the tenant signature: a wrong key or secret, or clock drift. Reported to Sentry |
| `card_return_url` | Aurea has not registered `card.return_url` for the tenant. Reported to Sentry |
| `card_customer_ip` | The API found no valid public IP address for the player, or Aurea refused it. Reported to Sentry |
| `card_off` | Aurea has not switched on the onramp or tenant wallets |
| `card_pair_unavailable` | Aurea does not offer the wallet's pair, or does not sell it in the session currency, or `card.solana_enabled` is off |
| `card_customer_unsupported` | The payment provider cannot serve this player |
| `card_purchase_not_found` | No such purchase for this player |
| `card_purchase_conflict` | The idempotency key was used for a different request |
| `card_busy` | Too many requests |
| `card_provider` | Aurea failed or answered something unexpected |

The API reports each of the three configuration codes to Sentry at most once a minute, with one Sentry issue per code.

Aurea accepts each signature once. The API gives two identical requests in the same second different timestamps.
The API moves a timestamp at most 60 seconds ahead of its clock. A burst that needs more answers `card_busy`.

In the Farcaster mini app, the hosted page opens in the external browser.
The return lands in that browser's storage, which holds no saved purchase.
The player returns to the mini app and checks the purchase status there.

The hosted page can let the player change the amount and fiat currency. Displayed delivery uses the final reported amounts.
Only the on-chain USDC balance authorizes league entry. A card status never creates game credit.

## Recovery

A purchase record in the browser holds its idempotency key, the wallet, the environment, and the session ID.
It holds no hosted-link token and no client secret.
The browser locks purchase operations across tabs. A tab waits up to 45 seconds for the lock, then shows a busy error.
If safe persistence or locking is unavailable, use the crypto deposit path.

The browser saves the idempotency key before it asks the API to open the purchase.
After a network failure, the player retries with the same key. Aurea answers the same session and a fresh hosted link.
The API builds the request from server configuration, a checksummed address, and the player's IP address.
Aurea leaves `customerIp` out of the idempotency comparison, so a retry from another network is still the same request (Aurea's "Card Onramp for Your Own Wallets" guide, "Idempotency").

After the hosted page returns, the app ignores the claimed status and reads the session through the API.
A return URL opens the deposit dialog only for the session this browser saved. It never opens a purchase.

The final session statuses are `fulfillment_complete`, `rejected`, `refunded` and `failed`.
A delivered session must carry a transaction ID of the wallet's chain: a `0x` hash on Base, a base58 signature on Solana.
The app treats an unknown status as pending.
Status polling backs off and stops after about 72 minutes. "Check purchase status" reads the session again.

The player can discard a saved purchase at any time, after a confirmation.
Discarding removes the purchase from this browser only. It does not cancel a payment at Aurea.
A corrupt saved value shows its own error and the same discard action.

There is no webhook in this version. Closing the app stops status polling.
Aurea's `ramp.card_session.updated` event is the follow-up.

Browser storage is specific to the browser and origin. Clearing it or changing devices removes local recovery data.
Aurea keeps the session under the player's `externalId`, so support can find it.

## Rehearse

The test values depend on the payment provider that serves the session.

With Stripe's widget, use card `4242 4242 4242 4242` and one-time code `000000`.
Aurea documents SSN `000000000` and address line `address_full_match` for sandbox identity checks.

Transak serves the hosted page. Its [sandbox credentials](https://docs.transak.com/guides/sandbox-credentials.md) are different.
Use card `4024 7644 4997 1519`, expiry `10/33`, CVV `123`, and 3-D Secure password `Checkout1!`.
Transak lists that card for USD and lists no card for EUR. An unlisted card can end in "Insufficient balance".
Transak's staging delivers its TRNSK test token on some testnets, not USDC. It lists no Solana testnet.
Do not enter real card or identity information in fixture tests.

Rehearse on test.league.fun after the operator steps. Check the destination wallet and the network in Aurea's result.
Sandbox success does not establish mainnet readiness.

## Test locally

The local stack cannot rehearse against Aurea's sandbox. The player's IP address is private, and Aurea has not registered a local return URL.

To exercise the card UI with fixtures, run the browser suite:

```bash
source dev/lib/container.sh
lf_export_git_common_dir
docker compose -p leaguefun-card-browser -f dev/compose.yaml run --rm tools dev/e2e-web.sh
```

The card tests stand in for League.fun's card routes and use the real rendered UI and local wallet.
They cover hosted checkout and return, unavailable pairs, a lost answer and its retry, and regional refusal.
No browser request reaches Aurea except the hosted page, which a fixture also serves.
Do not run this suite alongside a manual session or a signoff: they use the same development stack.
