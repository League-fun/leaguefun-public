#!/usr/bin/env bash
# One-shot: everything dev/up.sh section 5 + 6b generated — the ES256 dev
# keypair, config.yaml, secrets.yaml, dev-login.json and apps/web/.env.local.
#
# All of it lands in dev/.state, which dev/compose.yaml BIND-mounts rather than
# putting on a volume: apps/api/tests/src/env.ts reads the JWT signing key, the
# admin bearer and the Privy app id straight off the host filesystem, so a
# volume here would break the e2e suite in a way nothing else would notice.
set -euo pipefail
ROOT=/workspace
STATE="$ROOT/dev/.state"

# Service names on the compose network. The three places that must not say
# 127.0.0.1: the api reaching the chain, the api reaching the
# scheduler's CoinGecko fixture, and the ws subscription.
CHAIN_HOST="${CHAIN_HOST:-chain}"
SCHED_HOST="${SCHED_HOST:-scheduler}"
ANVIL_PORT=8545
SCHED_PORT=8081
API_PORT=8080

ANVIL0_KEY=0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80
ANVIL_MNEMONIC="test test test test test test test test test test test junk"

log() { printf '\033[1;32m[configgen]\033[0m %s\n' "$*"; }
die() { printf '\033[1;31m[configgen] ERROR:\033[0m %s\n' "$*" >&2; exit 1; }

mkdir -p "$STATE"
DEPLOY_JSON="$ROOT/packages/contracts/deployments/local.json"
[ -f "$DEPLOY_JSON" ] || die "no deployments/local.json — the deploy one-shot must run first"
GATEWAY=$(jq -r .gateway "$DEPLOY_JSON")
USDC=$(jq -r .usdc "$DEPLOY_JSON")

# The Solana deployment, as solana-deploy found it on the validator. Keys are
# the fixed local test keys under packages/solana/tests/fixtures:
# local-voucher-signer.json signs create and join vouchers, and
# local-authority.json is the program's upgrade authority, admin, maintainer,
# settlement authority and fee recipient, the one-key local stand-in for the
# Squads multisig (DECISIONS 2026-09-23 #7).
SOLANA_HOST="${SOLANA_HOST:-solana}"
SOLANA_PORT=8899
SOLANA_JSON="$ROOT/packages/solana/deployments/local-stack.json"
SOLANA_FIXTURES="$ROOT/packages/solana/tests/fixtures"
# No inventory means solana-deploy failed: the config is Base only.
SOLANA_SETTLEMENT=""
SOLANA_CHAIN=""
SOLANA_SECRETS=""
if [ -f "$SOLANA_JSON" ]; then
  sol() { jq -er ".$1" "$SOLANA_JSON" || die "local-stack.json has no $1"; }
  SOLANA_GENESIS=$(sol genesisHash)
  for field in program config paymentMint tokenProgram treasuryVault feeDestination voucherSigner protocolFeeBps startSlot lookupTable; do
    value=$(sol "$field")
    printf -v "SOL_$field" %s "$value"
  done
  SOLANA_CHAIN_KEY="solana:${SOLANA_GENESIS:0:32}"
  SOLANA_VOUCHER_KEY=$(jq -c . "$SOLANA_FIXTURES/local-voucher-signer.json")
  SOLANA_AUTHORITY_KEY=$(jq -c . "$SOLANA_FIXTURES/local-authority.json")
  SOLANA_SETTLEMENT="  solana:
    - key: \"solana-local\"
      genesis_hash: \"$SOLANA_GENESIS\"
      program: \"$SOL_program\"
      config: \"$SOL_config\"
      payment_mint: \"$SOL_paymentMint\"
      token_program: \"$SOL_tokenProgram\"
      treasury_vault: \"$SOL_treasuryVault\"
      fee_destination: \"$SOL_feeDestination\"
      voucher_signer: \"$SOL_voucherSigner\"
      protocol_fee_bps: $SOL_protocolFeeBps
      start_slot: $SOL_startSlot
      lookup_tables:
        - \"$SOL_lookupTable\""
  SOLANA_CHAIN="  - key: \"$SOLANA_CHAIN_KEY\"
    name: \"Local Solana\""
  SOLANA_SECRETS="solana_rpc_url: \"http://${SOLANA_HOST}:${SOLANA_PORT}\"
solana_voucher_signer_key: \"$SOLANA_VOUCHER_KEY\"
solana_settlement_authority_key: \"$SOLANA_AUTHORITY_KEY\""
else
  log "WARN: no packages/solana/deployments/local-stack.json — solana-deploy failed, so the config is Base only"
fi

ADMIN_KEY="dev:$(openssl rand -hex 24)"
TOTP_KEY="$(openssl rand -base64 32)"
echo "$ADMIN_KEY" >"$STATE/admin-bearer.txt"

# Local JWT verification keypair. The backend requires a verification key even in
# dev; without real Privy we mint our own ES256 keypair. The public key fills both
# the Privy slot (so config loads) and the test slot (so self-signed dev JWTs are
# accepted). The private key is kept in dev/.state for minting local test tokens.
if [ ! -f "$STATE/jwt-priv.pem" ]; then
  openssl ecparam -genkey -name prime256v1 -noout -out "$STATE/jwt-priv.pem" 2>/dev/null
fi
JWT_PUB_B64="$(openssl ec -in "$STATE/jwt-priv.pem" -pubout -outform DER 2>/dev/null | base64 | tr -d '\n')"
[ -n "$JWT_PUB_B64" ] || die "failed to derive JWT verification key from dev/.state/jwt-priv.pem"

# Auth mode. Real browser login needs BOTH LF_PRIVY_APP_ID (the `aud` claim the
# API demands) and LF_PRIVY_VERIFICATION_KEY (the key it verifies signatures
# with — VerifyPrivyAccessToken parses static keys and never fetches Privy's
# JWKS). The app id alone gets you an aud match and a failed signature check,
# which presents as "logged in on Privy, rejected by the API". The self-minted
# dev key stays in test_verification_key either way, so the e2e suite keeps
# working in both modes.
if [ -n "${LF_PRIVY_VERIFICATION_KEY:-}" ]; then
  # Must be base64-encoded DER. A PEM is the natural thing to have from the
  # Privy dashboard and is NOT accepted, so fail here with the conversion rather
  # than at the first authenticated request: parseECDSAPublicKey failing makes
  # VerifyPrivyAccessToken return BEFORE it can fall back to
  # test_verification_key, which takes the e2e suite down too.
  printf '%s' "$LF_PRIVY_VERIFICATION_KEY" | base64 -d 2>/dev/null \
    | openssl ec -pubin -inform DER -noout >/dev/null 2>&1 \
    || die "LF_PRIVY_VERIFICATION_KEY is not base64-encoded DER (an EC public key).
  If you have a PEM, convert it:
    openssl ec -pubin -in key.pem -outform DER | base64 | tr -d '\''\\n'\''
  Leave it unset to use the local dev keypair. See LOCAL.md section 3."
fi

if [ -n "${LF_PRIVY_APP_ID:-}" ] && [ -n "${LF_PRIVY_VERIFICATION_KEY:-}" ]; then
  log "Privy: REAL login (app id + verification key set; the web build gets VITE_PRIVY_APP_ID too)"
elif [ -n "${LF_PRIVY_APP_ID:-}" ]; then
  log "Privy: app id set but LF_PRIVY_VERIFICATION_KEY is NOT — real logins will fail the signature check. See LOCAL.md."
else
  log "Privy: local dev keypair (no browser login; drive the API with minted JWTs — see LOCAL.md)"
fi

# CoinGecko: the stack serves its own canned /coins/markets by default, and
# LF_COINGECKO_KEY is the opt-out. Setting that variable has always meant "use
# the real service" — it is what the snapshot test's live-fetch case looks for
# — so a key that is present must still be the thing that gets used. Unset (the
# normal case, and every signoff run) the fixture wins and the stack makes no
# CoinGecko requests at all.
#
# The BROWSER needs no switch of its own. The draft screen reads prices from
# our API, which reads coin_snapshots, which the scheduler fills from whichever
# source this variable selects — so the browser follows the backend by
# construction rather than by a second setting that can disagree with it.
if [ -n "${LF_COINGECKO_KEY:-}" ]; then
  CG_BASE_URL_LINE='  # coingecko_base_url omitted: LF_COINGECKO_KEY is set, so this stack calls the REAL CoinGecko'
  log "CoinGecko: using the REAL API (LF_COINGECKO_KEY is set) — the e2e suite is not hermetic in this configuration"
else
  CG_BASE_URL_LINE="  coingecko_base_url: \"http://${SCHED_HOST}:${SCHED_PORT}/coingecko\""
  log "CoinGecko: using the local fixture on ${SCHED_HOST}:${SCHED_PORT} (set LF_COINGECKO_KEY to call the real API instead)"
fi

cat >"$STATE/config.yaml" <<CFG
contract:
  gateway_contract_address: "$GATEWAY"
  gateway_address: "$GATEWAY"
  token_address: "$USDC"
  gateway_chain_id: "31337"
  gateway_token_decimals: 6
  gateway_voucher_validity_seconds: 3600
leagues:
  # Round cadence for a league that carries none of its own, which locally means
  # a custom league somebody creates by hand. The two scheduled leagues this
  # stack boots with are `scheduled_jobs` rows seeded by
  # dev/entrypoints/scheduleseed.sh, and each carries its own 10-minute cadence.
  matchmaking_interval: 10m
privy:
  app_id: "${LF_PRIVY_APP_ID:-dev-placeholder}"
  client_id: "dev-placeholder"
discord:
  app_id: "dev-discord-app"
  api_base_url: "http://fake-discord:8090"
  min_account_age_days: 30
telegram:
  web_app_url: "http://localhost:5173"
dev:
  dev_api: true
  # Point every CoinGecko call at the canned /coins/markets the scheduler dev
  # API serves (apps/api/scheduler/dev-coingecko.go), so the stack — and the
  # e2e suite that gates merges — never touches the real service.
  #
  # Without this the suite is not hermetic: e2e.sh purges and reboots per run,
  # the top-coins cache is in-memory, and the demo tier we boot keyless
  # rate-limits back-to-back runs: the second fails with "Failed to fetch top
  # coins from CoinGecko".
  #
  # Production can never carry this key — pkg/config's hard-guard panics at
  # boot if it is set while APP_ENV resolves to production.
$CG_BASE_URL_LINE
  # Pay out within seconds, so the dual-chain suite does not wait on
  # production's ten-minute completion tick or five-minute retry backoff.
  scheduler_cadence:
    completion: 15s
    refund_loop: 5s
    solana_loop: 3s
    offsite: 10s
    max_backoff: 15s
cors:
  allowed_origins:
    - "http://localhost:*"
    - "http://127.0.0.1:*"
# -1 = limiter disabled (issue #236's documented local-E2E escape hatch): the
# Deno suite drives every request from one address, so the per-IP flood cap
# would throttle the suite itself. Never use -1 outside local dev.
rate_limit:
  per_ip_rpm: -1
  per_ip_burst: -1
  sensitive_per_user_rpm: -1
  sensitive_per_user_burst: -1
  bycode_per_user_rpm: -1
  bycode_per_user_burst: -1
coingecko:
  plan: demo
# The scheduler writes each published list to prize_files.
settlement:
  prize_files:
    directory: "$ROOT/dev/.state/prize-files"
  base_history_from_block: 0
$SOLANA_SETTLEMENT
chains:
  - key: "eip155:31337"
    name: "Local EVM"
$SOLANA_CHAIN
card:
  enabled: false
  is_testnet: true
  return_url: ""
  client_ip_header: ""
CFG

cat >"$STATE/secrets.yaml" <<SEC
gateway_signer_private_key: "$ANVIL0_KEY"
privy_verification_key: "${LF_PRIVY_VERIFICATION_KEY:-$JWT_PUB_B64}"
privy_app_secret: "dev-placeholder"
coingecko_api_key: "${LF_COINGECKO_KEY:-}"
test_verification_key: "$JWT_PUB_B64"
gateway_rpc_url: "http://${CHAIN_HOST}:${ANVIL_PORT}"
gateway_ws_rpc_url: "ws://${CHAIN_HOST}:${ANVIL_PORT}"
admin_keys: "$ADMIN_KEY"
admin_totp_enc_key: "$TOTP_KEY"
discord_bot_token: "dev-discord-token"
$SOLANA_SECRETS
aurea_tenant_api_key: ""
aurea_tenant_api_secret: ""
SEC

# ---- the browser's local sign-in ----------------------------------------
# Without Privy the web app can render every public page but cannot sign in.
# This file is what lets it: the dev JWT signing key plus anvil's well-known
# accounts, so a developer can pick an account from a dropdown and drive the
# real money path with no Privy account and no wallet extension.
#
# WHY IT IS SAFE TO PUT KEYS HERE. The file lives in dev/.state (gitignored) and
# is read by apps/web behind `import.meta.env.DEV`, which Vite replaces with the
# literal `false` in a production build — so Rollup deletes the branch and the
# strings never enter the output. apps/web/src/host/bundle.test.ts greps a real
# dist/ to prove that, because a comment claiming a secret is absent is worth
# nothing next to a grep that shows it.
#
# ACCOUNT 0 IS DELIBERATELY EXCLUDED. It is the deployer, the backend's voucher
# SIGNER and the fee recipient; a signer key sitting in the same picker as the
# player accounts is one mis-click away from a developer signing vouchers as the
# backend while they think they are playing.
#
# Keys are DERIVED from anvil's standard mnemonic rather than hardcoded, so this
# cannot drift from whatever anvil actually handed out.
DEV_LOGIN="$STATE/dev-login.json"
# WebCrypto imports PKCS#8 only; openssl writes SEC1 by default.
JWT_PKCS8="$(openssl pkcs8 -topk8 -nocrypt -in "$STATE/jwt-priv.pem" 2>/dev/null)"
{
  printf '{\n'
  printf '  "appId": %s,\n' "$(printf '%s' "${LF_PRIVY_APP_ID:-dev-placeholder}" | jq -Rs .)"
  # apiUrl is REQUIRED, not decorative: parseDevLoginText in
  # apps/web/src/host/devLogin.ts returns null when it is missing or empty, and
  # a null config makes devAccounts() empty, devLoginAvailable() false and
  # mintDevJwt() return null — so the anvil-account dropdown silently
  # disappears from the local web app. The e2e suite cannot catch it: it mints
  # its own JWTs from jwt-priv.pem and never reads this file. Browser-facing,
  # so 127.0.0.1 and the published port, never a compose service name.
  printf '  "apiUrl": "http://127.0.0.1:%s",\n' "$API_PORT"
  printf '  "jwtPrivateKeyPkcs8": %s,\n' "$(printf '%s' "$JWT_PKCS8" | jq -Rs .)"
  printf '  "accounts": [\n'
  for i in 1 2 3 4 5 6 7 8 9; do
    addr="$(cast wallet address --mnemonic "$ANVIL_MNEMONIC" --mnemonic-index "$i" 2>/dev/null)"
    key="$(cast wallet private-key --mnemonic "$ANVIL_MNEMONIC" --mnemonic-index "$i" 2>/dev/null)"
    [ -n "$addr" ] && [ -n "$key" ] || die "could not derive anvil account #$i"
    sep=","; [ "$i" -eq 9 ] && sep=""
    # The Solana wallet solana-deploy funded for this account (local-stack.json).
    solana=null
    if [ -f "$SOLANA_JSON" ]; then
      solana="$(jq -ce --argjson i "$i" '.devWallets[] | select(.index == $i) | {address, secretKey}' "$SOLANA_JSON")" \
        || die "local-stack.json has no dev Solana wallet #$i"
    fi
    printf '    {"index": %s, "role": "anvil #%s", "address": "%s", "privateKey": "%s", "solana": %s}%s\n' "$i" "$i" "$addr" "$key" "$solana" "$sep"
  done
  printf '  ]\n}\n'
} >"$DEV_LOGIN"
log "wrote dev/.state/dev-login.json (9 anvil accounts; #0 withheld — it is the voucher signer)"

# ---- apps/web/.env.local -------------------------------------------------
# REWRITTEN from scratch on every boot, so anything hand-added is lost on the
# next run. That is why the Privy app id is derived from LF_PRIVY_APP_ID here
# rather than documented as "append it yourself".
#
# These are BROWSER-facing URLs, so they stay on 127.0.0.1 and the ports compose
# publishes — a compose service name means nothing to Chrome.
WEB_PRIVY_LINE=""
if [ -n "${LF_PRIVY_APP_ID:-}" ]; then
  WEB_PRIVY_LINE="VITE_PRIVY_APP_ID=$LF_PRIVY_APP_ID"
fi
# Written whole, then moved into place: dev/ci-local.sh may be running vite or
# vitest in apps/web while this boot happens (the e2e lane starts as soon as
# the core lane has built), and a reader must see the old file or the new one,
# never half of one.
cat >"$ROOT/apps/web/.env.local.tmp.$$" <<WEBENV
VITE_API_URL=http://127.0.0.1:$API_PORT
VITE_RPC_URL=http://127.0.0.1:$ANVIL_PORT
VITE_GATEWAY_ADDRESS=$GATEWAY
VITE_USDC_ADDRESS=$USDC
VITE_SOLANA_RPC_URL=http://127.0.0.1:$SOLANA_PORT
$WEB_PRIVY_LINE
WEBENV
mv -f "$ROOT/apps/web/.env.local.tmp.$$" "$ROOT/apps/web/.env.local"
log "config, secrets and web env written"
