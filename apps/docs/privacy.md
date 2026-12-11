# Privacy policy

This page tells you what data League.fun stores about you, why, and for how
long. It covers the app at `league.fun`, the API at `api.league.fun`, this
docs site, and the League.fun mini app in Farcaster clients.

If you have a question about your data, email
[devs@league.fun](mailto:devs@league.fun).

## The short version

- League.fun does not sell your data. It does not show ads, and it does not
  use advertising cookies.
- Your account is your login, not your wallet. Wallet addresses are linked to
  the account.
- Entry fees, prizes, and claims happen on public blockchains. Anyone can read
  them, and nobody can delete them.
- League.fun keeps no player's IP address in its database. Its server logs
  record the IP address of each request for a short time.

## What League.fun stores

### Your account

League.fun uses [Privy](https://www.privy.io) for sign-in. Privy holds the
login method you choose: an email address, an X account, a Farcaster account,
or a wallet. League.fun receives from Privy:

- your Privy user ID, which is your League.fun account ID;
- your X handle or Farcaster username, if you sign in with one;
- the wallet addresses linked to your login.

League.fun does not store your email address. Privy stores it, under the
[Privy privacy policy](https://www.privy.io/privacy-policy).

League.fun also stores the data you create in the app:

- your username and the profile picture you pick from the built-in set;
- the wallets you use to play, on Base and on Solana, and when League.fun
  confirmed that they belong to you;
- your onboarding state and your notification preferences.

### Your play

- The leagues you join or create, your teams, captains, and substitutes.
- Your scores, ranks, matches, XP, badges, streaks, and league results.
- The days on which you open the app. Streaks and XP use them.
- Your referral code, who referred you, and your referral earnings.
- Your PRO purchases and your prize claims.

Leaderboards are public. Other players see your username, profile picture,
rank, XP, and team in a league.

### On-chain data

Entry fees, league creation, PRO purchases, prizes, and referral claims are
transactions on Base or Solana. A transaction shows the wallet address, the
amount, and the time. It is public and permanent. League.fun reads these
transactions to run the game. League.fun cannot change or delete them.

League.fun also reads the public USDC transfers into and out of the wallets
linked to your account, on Base and on Solana. It stores each transfer with
your account ID, the other address, the amount, and the time. It uses them to
count deposits and withdrawals, and to cancel an invite reward when two
accounts share a wallet or funding.

### Account fingerprints

To stop one person from playing free leagues with many accounts, League.fun
stores an account fingerprint. The fingerprint is a hash (HMAC) of your IP
address and your browser user agent, made with a secret key that only the
League.fun server holds. The fingerprint record holds the hash, not the IP
address.

League.fun makes a fingerprint when you sign up, and each time you ask to join
a free league. It uses the fingerprints:

- to pay a free-league prize once when several accounts share a fingerprint;
- to cancel an invite reward when the inviter and the invited player share a
  fingerprint.

A daily job deletes each fingerprint 90 days after League.fun made it.

### Share links

When you share a league or a result, the link carries your referral code and a
short link ID. When someone opens the link, League.fun records the visit: the
link ID, the time, and whether the visitor signed up. It uses the visits to
credit your invites and to filter out bots. The visit record holds no IP
address. A visit counts only when the page runs in a browser.

### Optional connections

- **Discord.** Some leagues are open only to members of a Discord server. If
  you join one, League.fun stores your Discord user ID for that league and
  asks Discord whether you have the required role. If you complete the
  Discord quest in the Reward Hub, League.fun stores your Discord user ID with
  your account.
- **X.** Some leagues and Reward Hub quests ask you to follow the League.fun
  X account or a founder's account. League.fun checks the follow through
  [twitterapi.io](https://twitterapi.io), a third-party X data service. It
  sends your X handle and the handle of the account to follow. When you
  complete a follow quest, League.fun stores your X user ID with your
  account, so that one X account completes a quest for one League.fun
  account. The repost quest makes no X check and sends nothing about your X
  account.
- **Farcaster.** In a Farcaster client, League.fun reads the wallet addresses
  that your Farcaster account has verified, from the Farcaster public API.
- **Push notifications.** If you turn them on, League.fun stores the push
  address that your browser gives it, and your browser user agent. It uses
  them only to send you notifications.
- **Card deposits.** If you buy USDC with a card, the payment provider
  [Aurea](https://aureahub.com) handles your card. League.fun sends Aurea an
  ID made from your account ID, the wallet that receives the USDC, and your IP
  address so that Aurea can check that the service is open where you are.
  League.fun stores no card data, and keeps your IP address only in its
  server logs.

### Errors and diagnostics

League.fun uses [Sentry](https://sentry.io) to find bugs. When something fails,
Sentry receives the error, the page, your browser type, and your account ID.
The app also records a session replay: the layout, clicks, and navigation of
the session. The replay masks all text and all inputs, and it blocks all
images. It does not show what you type or what is on your screen. League.fun
removes known secrets from error reports before they leave the server.

### Server logs

The League.fun API logs each request: the time, the address it asked for, the
result, and your IP address. When a request fails, the log also holds the
first 2 KB of what the request sent, for example a wallet address or a team. League.fun uses the logs to find faults and abuse.
The logs rotate by size, so the oldest lines are deleted as new ones arrive.

### Visit counts

Cloudflare hosts the sites. League.fun uses Cloudflare Web Analytics to count
page views. It uses no cookies and does not identify you.

## Browser storage

League.fun uses no advertising or tracking cookies. The app keeps some data in
your browser's local storage:

- your login session, which Privy manages;
- your preferences, for example which prompts and notifications you closed;
- a join that you started and did not finish, so that you can resume it.

You can clear this data in your browser settings. You then sign in again.

## Why League.fun uses your data

- **To run the game.** Your account, teams, scores, and payouts are the
  service you ask for.
- **To pay prizes fairly.** Fingerprints, wallet checks, and XP gates stop one
  person from taking free prize pools with many accounts.
- **To keep the service working.** Error reports and visit counts show what
  breaks and which pages people use.
- **To tell you about your leagues.** Notifications are on only when you turn
  them on.

## Who receives your data

League.fun shares data only with the services that run the product:

| Service | What it does | What it receives |
| --- | --- | --- |
| Privy | Sign-in and embedded wallets | Your login method and wallets |
| Cloudflare | Hosting and visit counts | Page requests |
| Sentry | Error tracking | Errors and masked replays |
| Discord | Discord-gated leagues | Your Discord user ID |
| twitterapi.io | X follow checks | Your X handle |
| Farcaster | Verified wallets | Your Farcaster ID |
| Aurea | Card deposits | Your wallet, IP address, and an account ID |
| Blockchain node providers, for example Alchemy | Blockchain reads from your browser and from the League.fun server | Your wallet addresses, and your IP address for the reads from your browser |
| Your browser's push service | Notifications | Encrypted notifications |

League.fun shares data with an authority only when the law requires it.

## How long League.fun keeps your data

| Data | How long |
| --- | --- |
| Account, play, and referral data | While your account exists |
| Account fingerprints | 90 days |
| Share link visits | 12 months |
| Push subscriptions | Until you turn notifications off, or the address stops working |
| Error reports and replays | 90 days, in Sentry |
| Server logs | Until the logs rotate them out |
| On-chain transactions | Permanent, on the public blockchain |

When you delete your account, League.fun deletes your account data within 30
days. It keeps the records of payments and prizes that it needs to settle a
league or to meet a legal duty.

## Your rights

You can ask League.fun to:

- send you a copy of your data;
- correct your data;
- delete your account and your data;
- stop a use of your data that you object to.

Email [devs@league.fun](mailto:devs@league.fun) from the login you use, or
name the wallet linked to your account. League.fun replies within 30 days.
League.fun cannot delete on-chain transactions.

You can also complain to the data protection authority where you live.

## Age

League.fun is for people who are 18 or older. League.fun does not knowingly
store data about anyone younger.

## Security

League.fun encrypts data in transit. It hashes what it does not need to read,
for example fingerprints and admin passwords. To report a security problem,
read [Report a vulnerability](/security).

## Changes to this policy

When this policy changes, League.fun updates this page and the date below. If
a change gives League.fun a new use for your data, the app tells you before
the change applies.

Last updated: 2026-11-23.
