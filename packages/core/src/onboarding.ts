/**
 * How to play — the words, once.
 *
 * These seven steps are `/tutorial`'s, and `/tutorial` is the only surface
 * that renders them.
 *
 * The first-run carousel briefly did too, on the argument that two copies of
 * "how the game works" is the drift invariant 6 exists to prevent. Reading the
 * design (Figma `2264:434`) settled it the other way: the carousel has its own
 * voice, its own six slides and its own art, because a welcome modal persuades
 * where a reference page explains. Its copy lives in `onboardingSlides.ts`.
 *
 * What must not drift is the RULES, not the prose — the bench is exactly 3
 * or none, never "up to 5" — and both surfaces have to keep saying the same
 * true thing about it.
 *
 * **Text only — no art paths.** A step carries a stable `id` and the surface
 * maps it to whatever it can draw: `/tutorial` has SVGs under apps/web/public,
 * and Expo will have something else entirely. An asset path in here would tie
 * core to one app's public directory, which is the thing this package must
 * never do.
 *
 * Every step is checked against what actually ships (`draft.ts`,
 * `join/machine.ts`, `swap.ts`, `docs/PRODUCT.md`).
 */

import { entryFeeSplitPercents } from "./money.ts";

/** Stable per-step identity. Never the array index — art and tests key on it. */
export type HowToPlayStepId =
  | "sign-in"
  | "pick-league"
  | "draft"
  | "bench"
  | "pay"
  | "compete"
  | "win";

export interface HowToPlayStep {
  id: HowToPlayStepId;
  title: string;
  description: string;
  details: readonly string[];
}

// The fee split in words, derived from the contract constant so the two
// steps below cannot state it two ways — or drift from it.
const { pooled: POOLED_PCT, kept: KEPT_PCT } = entryFeeSplitPercents();

export const HOW_TO_PLAY_STEPS: readonly HowToPlayStep[] = [
  {
    id: "sign-in",
    title: "Sign in",
    description:
      "Get started with email, a wallet, or Twitter — no crypto experience needed.",
    details: [
      "Hit Play now and sign in with email, a wallet, or Twitter",
      "A secure embedded wallet is created for you on first sign-in",
      "Gas is sponsored — you never pay network fees to play",
      "No invite code needed: anyone can sign up",
    ],
  },
  {
    id: "pick-league",
    title: "Pick your league",
    description:
      "Choose the stake that fits — or make your own league for your friends.",
    details: [
      "Scheduled leagues come in Bronze, Silver and Gold entry tiers",
      "New waves open on a schedule — the league card shows the countdown and the exact entry fee",
      "Entry fees are paid in USDC on Base, and some leagues are free to enter",
      "Or create a custom league: private, your own fee, a 6-character entry code for friends",
    ],
  },
  {
    id: "draft",
    title: "Draft your starting five",
    description:
      "One captain plus four players — and the captain scores double.",
    details: [
      "Pick 1 captain and 4 players from the league's coin pool",
      "Each coin can be used once per team",
      "The captain's performance counts twice — pick the coin you believe in most",
      "You can name a new captain mid-league — both slots restart scoring from the switch",
    ],
  },
  {
    id: "bench",
    title: "Fill the bench — all or nothing",
    description:
      "Reserves give mid-league flexibility, and the bench is exactly 3 or closed.",
    details: [
      "Scheduled leagues: PRO players must submit exactly 3 reserves; everyone else plays without a bench",
      "Custom leagues with super subs on: every player submits exactly 3",
      "Custom leagues with super subs off: nobody gets a bench, PRO included",
      "There is no partial bench — 1 or 2 reserves is never valid",
    ],
  },
  {
    id: "pay",
    title: "Pay the entry & join",
    description: `${POOLED_PCT}% of your entry fee joins the on-chain prize pool. The platform keeps ${KEPT_PCT}%.`,
    details: [
      "Confirm your lineup and pay the USDC entry fee in one flow",
      "Funds move only through the smart contract — the team never holds them",
      "Free leagues skip the payment entirely",
      "Interrupted mid-join? Reload and the app resumes where you left off",
    ],
  },
  {
    id: "compete",
    title: "Compete",
    description: "Head-to-head rounds, scored live from real market prices.",
    details: [
      "You're paired against another player each round",
      "A win is worth 1 point, a draw 0.5 — and a bye counts as a win",
      "Prices are snapshotted every 10 minutes, so the scoreboard is live",
      "Final League Points combine your match points with your team's performance",
      "Got reserves? Swap one in mid-league — gains already banked stay yours",
    ],
  },
  {
    id: "win",
    title: "Win, claim, progress",
    description:
      "By default, about 30% share the pool. A league can instead pay fixed places.",
    details: [
      `${POOLED_PCT}% of all entry fees form the prize pool; the platform keeps ${KEPT_PCT}%`,
      "The default ladder is top-heavy, and each winner gets at least the entry fee back",
      "An admin or player creator can set up to 100 fixed places with no entry-fee minimum",
      "Claim your USDC directly from the contract on the Rewards page",
      "Positive LP becomes XP (boosted by your badge) and climbs the global leaderboard",
    ],
  },
];

/**
 * Whether the first-run carousel is due.
 *
 * **Once per ACCOUNT, not per device** — the founder chose that wording over
 * the two alternatives they were offered, so the latch is a server column
 * (`users.onboarded_at`) rather than the localStorage latch every other
 * one-shot prompt in this app uses. A player who signs in on their phone after
 * seeing it on a laptop has already been onboarded, and a browser's storage
 * being cleared is not a reason to teach them the game again.
 *
 * **No profile means no carousel**, and that covers two different absences:
 *
 *  - `undefined` — TanStack Query has not resolved yet. Opening on this would
 *    flash the carousel over the dashboard for one frame on every cold load,
 *    for a player who was onboarded months ago.
 *  - `null` — the API client's `json<T>` hands back `null` (cast to `T`) for a
 *    2xx with no parseable body, so a `User` can be null at RUNTIME however
 *    the type reads. This is not hypothetical: it is what
 *    `AppRoutes.test.tsx` produces, and reading `.onboarded_at` off it threw
 *    inside a render and took the whole route down behind an error boundary.
 *    A widened parameter is the honest fix — narrowing it back to `User`
 *    would be re-asserting something the client does not guarantee.
 *
 * Either way there is no account to stamp, so there is nothing to show.
 */
export function shouldShowOnboarding(input: {
  isAuthenticated: boolean;
  /** `/users/self` — null or undefined until there is a profile to read. */
  user: { onboarded_at: string | null } | null | undefined;
}): boolean {
  if (!input.isAuthenticated) return false;
  if (input.user == null) return false;
  return input.user.onboarded_at === null;
}
