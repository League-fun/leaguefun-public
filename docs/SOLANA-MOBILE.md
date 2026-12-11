# League.fun on Solana Mobile: the Android app and the dApp Store listing

This document explains how League.fun ships as an Android app on the Solana
dApp Store, for the Seeker and Saga phones. It covers the app design, the
build, the signing key, the device test, and every step of the store listing.

Sources were read on 2026-12-07. Each external fact names its source page.

## Summary

- The Android app is a Trusted Web Activity (TWA). A TWA opens
  `https://league.fun` full screen in the phone's Chrome, with no address bar.
- The app runs the same web build, the same API, and the same accounts as the
  website. The admin panel at `admin.league.fun` controls the app with no
  change, because the app has no data of its own.
- Production already serves Base and Solana mainnet (`GET /chains`,
  `docs/DEPLOY.md` §9). A Seeker player gets an embedded Solana wallet and an
  embedded EVM wallet from Privy at login, as on the website.
- The code is in `apps/android`. `apps/android/scripts/build-apk.sh` builds
  the signed release APK.
- The first APK is version `1.0.0` (`versionCode` 1), package
  `fun.league.app`.

## 1. Design: one product, one origin

### What "the same as the website" means

The app does not copy the website. It is the website. The TWA loads
`https://league.fun/leagues` from the production host. The consequences:

| Concern | Result |
|---|---|
| Leagues | The app lists the same leagues as the website, from the same `GET /leagues` call. |
| Admin panel | A league that an operator creates, schedules, or cancels in `admin.league.fun` appears in the app at the same moment. |
| Accounts | Login is Privy, with the same app ID. The Privy DID is the identity (invariant 1), so a player has one account on the phone and on the computer. |
| Money | Entry fees, prizes, and claims use the same Base Gateway and the same Solana program. |
| Releases | A merge that deploys `apps/web` updates the app. You publish a new APK only when the Android shell changes. |
| Push notifications | The TWA delegates Web Push to Android notifications (`enableNotifications` in `twa-manifest.json`). |

### Why a TWA, and not the official Solana Mobile web shell

The Solana Mobile guide for web apps now recommends its own WebView shell,
built with `npx solana-mobile webshell`
(<https://docs.solanamobile.com/cli/webshell.md>). The reason it gives is
Local Network Access (LNA): Chrome now restricts the local connection that
Mobile Wallet Adapter (MWA) uses, and this restriction breaks MWA inside a
TWA (<https://docs.solanamobile.com/recipes/general/publishing-a-web-app.md>).

~~That reason does not apply to League.fun today. League.fun does not use
MWA.~~ League.fun uses MWA for one thing: a login with the phone's own wallet
(`apps/web/src/host/seekerWallet.ts`, `docs/DECISIONS.md` 2026-12-08, the
Seeker wallet). Every account still signs with its Privy embedded wallets
(`docs/DECISIONS.md` 2026-10-12 #1). The phone's wallet signs one thing: a
deposit into the League.fun Solana wallet (`docs/DECISIONS.md` 2026-12-08,
Solana "Pay from your wallet"). If MWA fails in the TWA, only that login and
that deposit are lost. A TWA keeps four things that a WebView shell loses or puts at risk:

1. **Web Push.** A TWA delegates notifications to Android. A WebView has no
   Web Push.
2. **Login popups.** Privy's X login opens a popup, and the site sets
   `Cross-Origin-Opener-Policy: same-origin-allow-popups` for it
   (`apps/web/public/_headers`). The web shell sends every link to another
   host to the system browser, so the login can finish outside the app.
3. **The Chrome session.** A TWA shares Chrome's storage for `league.fun`. A
   player who is signed in on the phone's Chrome is signed in in the app.
4. **The service worker.** The PWA precache and the stale-build recovery
   (`apps/web/src/lib/staleBuild.ts`) run as they do in Chrome.

Use the web shell only if the device test (section 5, "Seeker wallet") shows
that MWA fails inside the TWA. With `@solana-mobile/wallet-standard-mobile`
0.5.0 or later, MWA in Chrome asks for an LNA permission instead of failing
(<https://docs.solanamobile.com/recipes/mobile-wallet-adapter/local-network-access.md>).
The app pins 0.7.1. Its permission flow has no TWA-specific branch, so only
the device test proves the TWA case.

### Why not a native React Native or Expo app

`packages/core` is ready for Expo, but a native app is a second user
interface to build, test, and keep in step with every web change. The owner
asked for an app that matches the website exactly. A TWA is the only option
that cannot drift from it. A native app is a later decision, not a step of
this rollout.

## 2. The code

| Path | What it holds |
|---|---|
| `apps/android/twa-manifest.json` | The Bubblewrap description of the app: package, host, start URL, colors, icons, version. |
| `apps/android/app/` | The Gradle project that Bubblewrap 1.27.0 generated. It uses `androidbrowserhelper` 2.7.4. |
| `apps/android/scripts/build-apk.sh` | Builds, aligns, signs, and verifies the release APK. |
| `apps/web/public/.well-known/assetlinks.json` | The Digital Asset Links statement that makes Android trust the app. |
| `apps/web/vite/androidAssetLinks.test.ts` | Fails `pnpm check` when the package name, the host, or the `_redirects` rule drifts. |

`apps/android` has no `package.json`. It is not a pnpm workspace package, and
`pnpm check` does not build it. The coupling test in `apps/web` guards the
part that can break silently.

### Build settings

- Package name: `fun.league.app`. **It can never change** after the first
  dApp Store submission (<https://docs.solanamobile.com/dapp-store/submit-new-app.md>).
- `minSdkVersion` 24, `targetSdkVersion` 36, `compileSdkVersion` 36.
- Start URL: `/leagues`, the same as the PWA manifest.
- Orientation: portrait. Colors: the `--lf-bg-deep` and `--lf-bg` tokens,
  copied as literals as the PWA manifest does.
- Fallback: `customtabs`. On a phone with no browser that supports a TWA, the
  app opens a Custom Tab, which shows an address bar.
- The APK has no native code, so it runs on `arm64-v8a` and on every other
  Application Binary Interface (ABI).

### Build the APK

Prerequisites on macOS, installed with Homebrew: `openjdk@17` and
`android-commandlinetools`. Then install the Android packages:

```bash
sdkmanager --sdk_root=/opt/homebrew/share/android-commandlinetools "platform-tools" "platforms;android-36" "build-tools;36.0.0"
```

Build:

```bash
apps/android/scripts/build-apk.sh
```

The output is `apps/android/dist/leaguefun-<version>.apk`. The script fails
when the APK certificate is not the one in `assetlinks.json`.

### Change the app

1. Edit `twa-manifest.json`. Do not change `appVersionCode` or
   `appVersionName` by hand.
2. Regenerate the Gradle project from `apps/android`, with the new version
   name:
   `cd apps/android && npx -p @bubblewrap/core@1.27.0 -p @bubblewrap/cli@1.27.0 bubblewrap update --appVersionName 1.0.1`.
   Name both packages. The CLI accepts any `@bubblewrap/core` 1.x from
   1.27.0, and core 1.28.1 generates `androidbrowserhelper` 2.8.0, not 2.7.4.
   The command writes the project into the current directory. It adds 1 to
   `appVersionCode`, and writes the version into `twa-manifest.json` and
   `app/build.gradle`. Gradle reads the version only from `app/build.gradle`.
   `androidAssetLinks.test.ts` fails when the two files disagree. The dApp
   Store refuses a release with a `versionCode` that is not higher
   (<https://docs.solanamobile.com/dapp-store/submit-an-update.md>).
   Keep `enableSiteSettingsShortcut` set to `true`. With `false`, the
   generated manifest drops an activity that `androidbrowserhelper` 2.7.4
   still enables at launch, and the release build crashes on start.
3. Build, test on a device, and submit the release.

## 3. The signing key

The dApp Store accepts an update only when the APK carries the same
certificate as the first release. **If you lose the key, you cannot update
the app.** You must publish a new app with a new package name, and players
must install it again.

- The key is a 4096-bit RSA key with alias `leaguefun`. It is valid for 100
  years.
- SHA-256 certificate fingerprint:
  `1C:B4:3B:83:29:D1:11:F5:A3:11:C4:14:59:84:99:4F:DD:85:1A:12:60:65:65:52:B6:F0:7C:80:52:3B:30:32`.
- The key was generated on 2026-12-07 on the owner's Mac. The keystore is
  `~/.leaguefun/android/leaguefun-release.keystore`. Its passwords are in
  `~/.leaguefun/android/keystore.env`.
- **Copy both files to the 1Password shared vault.** The Solana keys already
  live there (`docs/releases/solana-mainnet.md`).
- Use this key for the dApp Store only. If League.fun later ships on Google
  Play, Solana Mobile requires a separate key
  (<https://docs.solanamobile.com/dapp-store/build-and-sign-an-apk.md>).
  Google Play also re-signs apps with its own key, so `assetlinks.json` then
  needs a second fingerprint.

The keystore and `keystore.env` never enter the repository (invariant 8).
`docs/KEYS.md` §2.25 has the blast radius and the steps when the key leaks.
`apps/android/.gitignore` blocks `*.keystore`, `*.jks`, and `keystore.env`.

## 4. Release order

Android trusts the app only after it reads `assetlinks.json` from
`https://league.fun/.well-known/assetlinks.json`. Until then, the app shows a
browser address bar. So the web change ships first:

1. Merge the pull request that adds `assetlinks.json` and its `_redirects`
   rule, and deploy `apps/web` to production.
2. Check the file. It must return JSON, not the app's HTML:

   ```bash
   curl -s https://league.fun/.well-known/assetlinks.json
   ```

3. Check it with Google's validator:
   `https://digitalassetlinks.googleapis.com/v1/statements:list?source.web.site=https://league.fun&relation=delegate_permission/common.handle_all_urls`.
4. Install the APK on the test phone (section 5). The app must open with no
   address bar.
5. Submit the APK to the dApp Store (section 6).

## 5. Device test

Solana Mobile says any Android device or emulator works for development
(<https://docs.solanamobile.com/get-started/development-setup.md>). The store
listing still needs a pass on a real Seeker, because Seeker is the phone the
store targets.

| Phone | Android | Screen |
|---|---|---|
| Seeker | 16, since update MR7 | 6.36 in, 2670 x 1200 |
| Saga | 14, its last version (MR3) | Not confirmed from an official source |

Sources: <https://solanamobile.com/seeker>,
<https://docs.solanamobile.com/seeker/release-notes/mr7.md>,
<https://docs.solanamobile.com/saga/release-notes/mr3>. Saga no longer gets
security updates, and the dApp Store documents only Seeker.

### Result so far

On 2026-12-07, APK 1.0.0 ran on an Android 15 emulator with Chrome. It
started with no crash and showed the production leagues list, with Solana and
Base leagues. The browser address bar was visible, because
`assetlinks.json` was not in production yet (section 4). ~~The Seeker test is
not done.~~

On 2026-12-08, APK 1.0.0 ran on a Seeker. Install, the leagues list, the
leaderboard, navigation, rotation and sign-in passed.

On 2026-12-09, after `assetlinks.json` went to production, the Seeker passed
these checks:

- `pm get-app-links fun.league.app` reports `league.fun: verified`. A phone
  that installed the app before the deploy needs
  `adb shell pm verify-app-links --re-verify fun.league.app`.
- The app opens full screen, with no address bar.
- A `https://league.fun/...` link opens in the app, not in Chrome.
- Turning on notifications in `/settings/notifications` shows the Android
  permission prompt for League.fun. The page then shows "On" for the device.
- Production CSS has the stepped animations (`docs/DECISIONS.md`,
  2026-12-08).

Not checked yet: the arrival of a real push, which needs a new league or a
scored round. The Seeker wallet sign-in and "Pay from your wallet" are also
not checked (the two Seeker wallet subsections below).

### Install the APK

1. On the phone, open Settings > About phone and tap Build number seven
   times. Then open Settings > System > Developer options and turn on USB
   debugging.
2. Connect the phone with USB and accept the prompt on the phone.
3. Install and start the app:

   ```bash
   adb install -r apps/android/dist/leaguefun-1.0.0.apk
   ```

   ```bash
   adb shell am start -n fun.league.app/.LauncherActivity
   ```

### Test checklist

Do each step on the Seeker. Repeat the first five on the Saga.

1. The app opens on the leagues list with no address bar. If an address bar
   shows, section 4 is not complete.
2. Chrome is installed and is the default browser. Without a browser that
   supports a TWA, the app falls back to a Custom Tab.
3. The leagues list matches `https://league.fun/leagues` on a computer.
4. Sign in with email. Privy creates the account, an EVM wallet, and a Solana
   wallet. The profile shows the same DID as on the website for the same
   email.
5. Sign in with X. The popup closes and the app shows the signed-in state.
6. Deposit USDC on Solana, join a Solana league, and check the entry in the
   league's player list.
7. Join a Base league with the same account.
8. Turn on notifications in `/settings/notifications`. Android asks for the
   notification permission. A test push arrives as an Android notification.
9. Open a league link from another app, for example
   `https://league.fun/leagues/<id>`. Android offers to open it in
   League.fun.
10. Put the app in the background for 10 minutes, then open it again. The
    session is still signed in.
11. Check the layout at the Seeker's width: no text is cut, and no page
    scrolls sideways.
12. Press the Android back button on a league page. It returns to the list.
    On the list, it closes the app.

### Seeker wallet (MWA login)

Do these in Chrome on the Seeker first, then inside the app. Start signed out.

1. Tap Sign in, then the wallet option. The phone's wallet is first in the
   list, as "Mobile Wallet Adapter" or the wallet's own name.
2. Tap it. Chrome can ask for permission to reach apps on this device (Local
   Network Access). Allow it.
3. The Seeker wallet opens and asks to connect. Approve.
4. Privy then asks the wallet to sign a sign-in message. The wallet opens a
   second time. If it does not open, or the app waits with no prompt, note
   it: a browser can block a second app launch that no tap started.
5. The app shows the signed-in state. The profile shows a League.fun EVM
   wallet and a League.fun Solana wallet. The Seeker wallet is the login.
   It signs no game action.
6. Sign out and sign in again with the wallet. It reaches step 5 again.
7. Test a denial. In Chrome, open the site settings for the app's address
   and set "Apps on device" (Local Network Access) to Ask. Sign out, tap the
   wallet, and deny the prompt. The wallet does not open, and Chrome shows a
   message that access is blocked. Another tap stays blocked.
8. Recover. Set the site permission back to Ask, tap the wallet again, and
   allow it. The login reaches step 5.
9. On a computer, the wallet list does not show "Mobile Wallet Adapter".

If the wallet is missing from the list on the phone, reload the page and tap
Sign in again. Chrome before about version 156 keeps a failed download of the
wallet code until the page reloads. Note the Chrome version in the report.

### Pay from the Seeker wallet

You need devnet SOL and devnet USDC in the Seeker wallet. Get SOL from
<https://faucet.solana.com> and USDC from <https://faucet.circle.com> (Solana
Devnet). Sign in with the Seeker wallet first.

1. Open the wallet page, then Deposit on the Solana card.
2. The options show "Pay from your wallet", with a fee in SOL. Tap it.
3. The panel shows the Seeker address and its USDC balance. Enter 1, then tap
   Review.
4. On a new account the panel says the first payment opens the USDC account
   of the League.fun wallet, and names the SOL it costs.
5. Tap "Approve in your wallet". The Seeker wallet opens once and shows a
   USDC transfer to the League.fun Solana address. Approve.
6. The panel says the USDC arrived. The Solana balance card shows it.
7. Repeat with 1 USDC. The panel does not mention the account this time.
8. Tap Review, then decline in the wallet. The panel says you cancelled, and
   the approve button stays.
9. Empty the SOL from the Seeker wallet, then tap Review. The panel asks for
   SOL, and the wallet does not open.
10. In a Solana league join with too little USDC, the options do not show
    "Pay from your wallet".

## 6. The dApp Store listing

The publishing portal at <https://publish.solanamobile.com> is the only
current path. The old `dapp-store` command line flow with `config.yaml`,
Arweave uploads, and local NFT minting is retired
(<https://github.com/solana-mobile/dapp-publishing>).

### 6.1 Before you start

| Item | Status for League.fun |
|---|---|
| Public website that describes the app | `https://league.fun` |
| Privacy policy URL | `https://docs.league.fun/privacy` |
| Terms of use URL | `https://docs.league.fun/terms` (`apps/docs/terms.md`), live after the docs deploy. |
| Support email and contact email | ~~`devs@league.fun`, the address in the privacy policy. The owner confirms.~~ `business@league.fun`, set by the owner at submission (2026-12-09). |
| Account and data deletion | By email, as the privacy policy and the terms say. No in-app path until the review asks for one (`docs/DECISIONS.md`, 2026-12-08). |
| Company documents for the business check | The owner provides them. |
| A new Solana wallet for publishing, in Phantom or Solflare, with a small SOL balance | The owner creates it. |

The publisher wallet signs every future release of this app. Treat it like
the signing key: keep its recovery phrase in 1Password. The docs recommend a
new wallet that holds nothing else
(<https://docs.solanamobile.com/dapp-store/submit-new-app.md>).
`docs/KEYS.md` §2.26 has the blast radius and the steps when it leaks.

### 6.2 Steps

Source: <https://docs.solanamobile.com/dapp-store/submit-new-app.md>.

1. **Create the account.** Sign up at <https://publish.solanamobile.com> with
   a company email. Confirm the code that arrives by email.
2. **Create the publisher profile.** Choose Organization. Enter the company
   name and `https://league.fun` as the website.
3. **Pass the business check.** Know Your Business (KYB) applies to an
   organization. You can add an app only after approval. If the check stops,
   open a ticket in the Solana Mobile Discord channel `#dev-answers`.
4. **Connect the publisher wallet** in the browser extension.
5. **Add the dApp.** Enter the details from section 6.3. The package name
   must be exactly `fun.league.app`. When you press Save, the portal mints the
   App NFT on Solana. Approve the signature in the wallet.
6. **Upload the assets** from section 6.4.
7. **Create the release.** Open Releases > New Version, upload
   `leaguefun-1.0.0.apk`, write the release notes, and press Submit. Approve
   each wallet signature. The portal mints a Release NFT, and the status
   becomes In Review.
8. **Wait for review.** A new app takes about 3 to 4 business days. The
   result arrives by email from `publishersupport@dappstore.solanamobile.com`.
   After 5 business days with no answer, ask in `#dev-answers`.

The docs give no SOL amount for the mints. Fund the publisher wallet with
about 0.1 SOL and check the balance after the first release.

#### Submission record

The owner submitted the app on 2026-12-09, with the publisher wallet
`GTGt…fbJN`. Release 1.0.0 is In Review.

| Field | Value |
|---|---|
| Listing | The section 6.3 text and the section 6.4 assets. Language English (United States). Countries: all. |
| APK | `leaguefun-1.0.0.apk`, `versionCode` 1. Its certificate matches the section 3 fingerprint. |
| App NFT (app collection) | `GuJ9HwbrAagNJtx1DGU1GhiCkidSCdUzKRhetPyLVJwf` |
| Release NFT (mint) | `GCoFrY2C5McFV3t4UtMFVSYBiAVtcWPcQxoH7YpPtwSt` |
| Release transaction | `xMKUKkwpQNiEi4EEEDEUihtsw5bNtt1SiHG7tbT8P6aq7Z85dTMYDX6oNrLn5X454Pb11bF26FWGETZA96nKqXx` |
| Guardian review | Passed on 2026-12-09. |

The release page is
<https://publish.solanamobile.com/dapp/fun.league.app/release/e235168e-2145-47fd-9528-fb1e3a14fb3d>.
The portal shows the store listing as Draft until the review ends.

On 2026-12-09 the review rejected 1.0.0 with FUN-002, "Core functionality
needs attention". The email arrived some hours after the portal showed the
rejection. The reviewer found two faults:

1. After a wallet sign-in, the main screen did not scroll.
2. On the profile, the size of the name changed with no end.

The first fault reproduced on the Seeker against production. Privy's login
modal locked the page, and the first-run intro of a new account then put
that lock back after Privy closed. `docs/DECISIONS.md` (2026-12-09, dApp
Store review) has both fixes. Both reach the app with a web deploy.

The next submission is APK 1.0.1 (`versionCode` 2). Its only change is the
version, because the portal needs a new release for a new review. Submit it
after the web fixes are in production. Release notes for 1.0.1:

> Smoother scrolling, and fixes for the first sign-in with a wallet and for
> the profile screen.

The web fixes reached production on 2026-12-09 (prod release #721). A check
in Chrome on `league.fun` repeated the locking sequence with the new bundle,
and the page scrolled after it. APK 1.0.1 was then submitted on 2026-12-09.
Release 1.0.1 is In Review.

| Field | Value |
|---|---|
| APK | `leaguefun-1.0.1.apk`, `versionCode` 2. Its certificate matches the section 3 fingerprint. |
| Submission ticket | `367121435382` |
| Release NFT (mint) | `6BSJmR72dSZk3XnyqxurUpcMntXqrywNyW5Z3hwYMwNW` |
| Release transaction | `3eJq4CEKoTTpsCFHmaANYbd9J8fHeDNa3JNnSZiZ8CoXQPA9mi2Epbrhy56xpF1DRjX5ZBhp5YXfgckYsPvTdEV4` |
| Guardian review | Passed on 2026-12-09. |

The release page is
<https://publish.solanamobile.com/dapp/fun.league.app/release/19f17518-9440-406c-abbf-f3a1e27e2c61>.

### 6.3 Listing text

Limits from <https://docs.solanamobile.com/dapp-store/listing-page-guidelines.md>.
The owner approves the final text before submission.

| Field | Limit | Value |
|---|---|---|
| App name | 25 characters | `League.fun` |
| Short description | 50 characters | `Fantasy sports for crypto. Draft, play, climb.` (46) |
| Long description | No stated limit | Below |
| Category | Portal choice | Games |
| Website | Public HTTPS | `https://league.fun` |
| Privacy policy | Public HTTPS | `https://docs.league.fun/privacy` |
| Terms of use | Public HTTPS | `https://docs.league.fun/terms` |

Long description:

> **Fantasy sports for crypto.**
>
> Draft a team of 5 coins, name a captain, and call each coin up or down.
> Your team scores points as prices move. Beat the other players in the
> league and climb the table.
>
> **How it works**
>
> - Join a public league, or create a private league for your friends.
> - Pick 5 coins. Your captain scores double.
> - Follow the live table until the league ends.
> - The top players share the prize pool. Claim prizes in the app.
>
> **Built on Solana**
>
> Entry fees and prizes are in USDC on Solana. A Solana program holds the
> prize pool and pays the winners on-chain. League.fun cannot move your funds.
>
> **Start in seconds**
>
> Sign in with email or X. League.fun creates your Solana wallet for you. You need
> no seed phrase, and League.fun pays the network fees.
>
> **Play every day**
>
> New leagues open every day, including free leagues. Earn XP, keep your
> streak, complete quests, and climb the global leaderboard.
>
> League.fun is a game of skill for players 18 and older. Check that the
> game is legal where you live.

Release notes for 1.0.0:

> The first League.fun release for Solana Mobile. Play League.fun in a
> full-screen app: draft your team, follow the live table, and claim your
> prizes on Solana.

Rules for the text:

- League.fun is a skill game (`docs/DECISIONS.md`, 2026-12-08). Never call a
  league a bet, a wager, or a gamble.
- Do not promise a return, a profit, or a prize amount.
- Name Solana only, in the text and in the images (owner, 2026-12-08). The
  app itself still shows every league, Base included.
- Keep the claims true for the app as it is: every sentence above matches a
  Done mechanic in `docs/WHITEPAPER.md`.

### 6.4 Assets

The assets are in `apps/android/store/`. Upload them in this order.

| Asset | Requirement | File |
|---|---|---|
| Icon | 512 x 512 PNG, no transparency | `apps/android/listing_icon.png`: `store_icon.png` on the app background. Bubblewrap regenerates `store_icon.png` with transparent corners, so do not upload that file. |
| Banner | 1200 x 600 | `apps/android/store/banner.jpg` |
| Screenshots | 4 to 8, same size, JPG or PNG up to 3 MB each | `apps/android/store/screenshots/01-leagues.jpg` to `07-howto.jpg`, each 1080 x 1920 (9:16) |

The 7 screenshots, in order:

| # | Headline | Screen |
|---|---|---|
| 1 | Fantasy sports for crypto | Leagues list with the featured league |
| 2 | Pick 5 coins. Name a captain. | Draft with a full team |
| 3 | Climb the table live | Live league standings |
| 4 | One global leaderboard | Podium and your global rank |
| 5 | Quests, streaks and XP | Reward Hub |
| 6 | On-chain start to finish | League details and standings |
| 7 | No seed phrase. No gas. | How to play |

Each screenshot is a real capture of the signed-in app on a Seeker, in a
Seeker frame on the brand texture. The frame adds a status bar. The images
name Solana only (owner, 2026-12-08): the captures use the Solana chain
scope, which hides Base leagues and the chain filter. The draft
capture hides the join bar, because it shows the eligibility of the account
that took the capture.

#### Make the assets again

Make the assets again when the app's screens change. You need the phone
over USB, signed in to the app.

1. Open the app on the phone. Forward Chrome DevTools:
   `adb forward tcp:9333 localabstract:chrome_devtools_remote`.
2. Capture the screens. Pass the ID of an upcoming league and a live league:
   `node apps/android/store/tools/capture-device.mjs <upcomingId> <liveId>`.
   The captures go outside the repo (`LF_STORE_CAPTURES`, default
   `$TMPDIR/leaguefun-store`), because they hold the account's data.
3. Render: `node apps/android/store/tools/render.mjs`. It writes the
   screenshots and the banner into `apps/android/store/`.
4. Look at every image before you upload it.

Run both commands from the repo root after `eval "$(fnm env)" && fnm use`.
`apps/android/store/tools/shots.json` holds the headlines, the screens, and
the draft team. The colors come from `packages/tokens`. The fonts, coin icons,
and texture come from `apps/web/public`.

### 6.5 Updates

A change to `apps/web` reaches the app at the next deploy, with no store
release. Submit a new release only when the Android shell changes:

1. Regenerate the Gradle project with a new version name (section 2,
   "Change the app").
2. Build with the same key.
3. In the portal, open Releases > New Version. Or use the `dapp-store`
   command line tool. It needs both `DAPP_STORE_API_KEY` and a Solana CLI
   signer keypair file passed with `--keypair`
   (<https://docs.solanamobile.com/dapp-store/publishing-cli.md>).
   `docs/KEYS.md` §2.26 has the custody of both.

An update review takes about 1 to 2 business days.

## 7. Policy review

Sources: the Publisher Policy, updated 2026-07-21
(<https://legal.solanamobile.com/publisher-policy-web>), and the Developer
Agreement, updated 2026-06-30
(<https://legal.solanamobile.com/developer-agreement-web>).

- **Chains.** No rule requires Solana. League.fun runs on Solana mainnet as
  well as Base, so this question does not arise.
- **Fees.** The store takes a 0% commission (Developer Agreement §4.3).
  League.fun keeps its own payment flow.
- **Real-money games.** The policy has no specific rule for fantasy sports or
  games with entry fees. The general rule applies: the app must obey the law
  where it is offered. The owner's position is that League.fun is a skill
  game, not gambling (`docs/DECISIONS.md`, 2026-12-08). The terms of use
  state it, and the listing must not call a league a bet.
- **Embargoed places.** The agreement forbids use from Cuba, Iran, North
  Korea, Syria, Crimea, Donetsk, and Luhansk (§6(x)).
- **Insurance.** The agreement requires the publisher to hold insurance
  (§6(xi)). The owner confirms.
- **Removal.** Solana Mobile can remove an app for any reason (§3).
- **Account deletion and user content.** A user must be able to delete the
  account and data. Today the request goes by email. The owner builds an
  in-app path only if the review asks for it. League names and team names are user content, which
  needs moderation and a way to report it.

## 8. Seeker features after the first release

The first release is the website, unchanged. Each item below is a product
decision for the owner. Each row says whether it is built.

| Feature | What it gives | Cost |
|---|---|---|
| Open the app scoped to Solana | `start_url` `/leagues?chain=solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp` shows Solana leagues only (`docs/DECISIONS.md` 2026-09-23 #15). | One line in `twa-manifest.json`. It breaks the rule that the app shows the same leagues as the website. |
| Sign in with the Seeker wallet | Privy supports MWA as a Solana login method (<https://docs.privy.io/recipes/solana/adding-solana-mwa>). | **Built** (`docs/DECISIONS.md` 2026-12-08, the Seeker wallet). A login only: `docs/DECISIONS.md` 2026-10-12 #1 keeps the embedded wallets as the only signers. The LNA risk in section 1 applies until the device test passes. |
| Pay from the Seeker wallet | The player funds the League.fun Solana wallet from the phone's wallet in one step. | **Built** (`docs/DECISIONS.md` 2026-12-08, Solana "Pay from your wallet"). Outside a join only. The phone's wallet pays the fee in SOL. Section 5 has the device test. |
| Seeker perks | The Seeker Genesis Token proves a Seeker owner. Check it on the backend after a Sign-In With Solana message, and count each token mint once, because the token is transferable (<https://docs.solanamobile.com/recipes/general/detecting-seeker-users.md>). | A backend check, an account field, and a perk design. |
| `.skr` names | Show a player's `.skr` domain as a display name (<https://docs.solanamobile.com/solana-mobile-stack/skr-domain.md>). | A backend lookup. A domain is not proof of identity. |

## 9. Open items

| Item | Owner | Blocks |
|---|---|---|
| ~~Deploy the docs site so that `/terms` is live~~ Done 2026-12-09 | Engineering, after review | Store submission |
| Name the operating company and the governing law in the terms | Owner | Nothing now; a lawyer's review |
| Copy the keystore and `keystore.env` to 1Password | Owner | Nothing now; loss of updates later |
| ~~Create the publisher account, pass KYB, create the publisher wallet~~ Done (owner, 2026-12-08) | Owner | Store submission |
| ~~Deploy `assetlinks.json` to production~~ Done 2026-12-09 | Engineering, after review | Device test |
| ~~Repeat the device test on the Seeker after the deploy~~ Done 2026-12-09 (section 5) | Engineering, with the phone | Store submission |
| Confirm that a real push arrives on the Seeker | Engineering, with the phone | Nothing |
| ~~Submit the listing and the APK in the publisher portal (section 6)~~ Done 2026-12-09 (section 6.2, "Submission record") | Owner | Release |
| ~~Wait for the review result, by email. Ask in `#dev-answers` after 5 business days.~~ Rejected 2026-12-09, FUN-002 (section 6.2, "Submission record") | Owner | Release |
| ~~Deploy the FUN-002 web fixes to production, then submit APK 1.0.1 in the portal~~ Done 2026-12-09 (section 6.2, "Submission record") | Engineering, then owner | Release |
| Wait for the 1.0.1 review result. The portal can show it before the email arrives. | Owner | Release |
| Build in-app account deletion, only if the review asks | Engineering | A review rejection, if it comes |
