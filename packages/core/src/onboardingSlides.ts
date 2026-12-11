/**
 * The first-run carousel's own words — Figma `2264:434`, six slides.
 *
 * These are not `HOW_TO_PLAY_STEPS`. The carousel persuades and `/tutorial`
 * explains, so the two carry their own voice and structure. What must not
 * drift between them is the rules, not the prose: `onboardingSlides.test.ts`
 * asserts the captain scoring double, four teammates, and both prize shapes
 * appear on both sides.
 *
 * The "every 12 hours" cadence stays outside that pinned set. It appears only
 * here and is a scheduler tunable (`MatchmakingInterval`), so pinning prose
 * against it would pin a config default.
 *
 * Body text is segmented, not marked up: Figma highlights key phrases in
 * accent green mid-sentence, and an HTML string would put markup in core,
 * which must run under Expo. `{ text, emphasis }` segments render natively on
 * both surfaces.
 */

export interface OnboardingSegment {
  text: string;
  /** Accent-coloured in the design. */
  emphasis?: true;
}

export interface OnboardingSlide {
  id: string;
  /** Uppercased at render, like every other Title in the app. */
  title: string;
  /** The small caps line above the body — "STEP TWO: SELECT A CAPTAIN". */
  eyebrow: string;
  body: readonly OnboardingSegment[];
  /** A closing line under the body. Only the last slide has one. */
  outro?: string;
}

const t = (text: string): OnboardingSegment => ({ text });
const em = (text: string): OnboardingSegment => ({ text, emphasis: true });

/**
 * Verbatim from the frame, with one deviation on slide six. Figma reads "the
 * right to ... invite new users", but every user has a referral code and only
 * PRO users and appointed influencers earn from it (`docs/PRODUCT.md` §5), so
 * the clause reads "to earn from inviting new users".
 */
export const ONBOARDING_SLIDES: readonly OnboardingSlide[] = [
  {
    id: "welcome",
    title: "Welcome!",
    eyebrow: "This is League.fun",
    body: [
      em("League.fun"),
      t(" is fantasy sports, but crypto. You're the coach, your chosen "),
      em("tokens"),
      t(" are the "),
      em("players"),
      t(
        " in your team - USDC is the prize! Now, click to find out how to play!",
      ),
    ],
  },
  {
    id: "join",
    title: "So, how do you play?",
    eyebrow: "Step one: join a league",
    body: [
      t("You can join a "),
      em("free league"),
      t(
        " with sponsored USDC prizes to get a handle of it before the big Leagues, or pay an ",
      ),
      em("entry fee"),
      t(" and raise the stakes. You can join instantly in the "),
      em("Upcoming Leagues section"),
      t("."),
    ],
  },
  {
    id: "captain",
    title: "So, how do you play?",
    eyebrow: "Step two: select a captain",
    body: [
      t("Once in the League, you'll have to "),
      em("select your team"),
      t(". The captain is the most important, as its performance is "),
      em("worth double"),
      t(
        " - both if it pumps, and if it dumps. You can name a new captain mid-league.",
      ),
    ],
  },
  {
    id: "team",
    title: "So, how do you play?",
    eyebrow: "Step three: select the team",
    body: [
      t(
        "Now it's the team's turn. Pick four tokens to accompany your captain in the League - market analysis and strategy is crucial. You then win by forming the team with the ",
      ),
      em("best performing tokens"),
      t(" in the League's timeframe."),
    ],
  },
  {
    id: "win",
    title: "So, how do you play?",
    eyebrow: "Step four: how to win",
    body: [
      t("You accumulate "),
      em("League Points"),
      t(
        " (LP) from your team's Market Performance and from matches against your competitors every 12 hours. By default, the ",
      ),
      em("top 30%"),
      t(" of users at the end of the League win the entire "),
      em("prize pool"),
      t(
        ". An admin or player creator can instead set fixed paid places with no entry-fee minimum. The more players participate, the bigger the prize pool.",
      ),
    ],
  },
  {
    id: "lp-xp",
    title: "One last thing",
    eyebrow: "LPs and XP",
    body: [
      em("League Points"),
      t(
        " (LP) are internal to single leagues, and are then converted to XP which form League.fun's general leaderboard. If you play consecutive leagues, you get ",
      ),
      em("badges"),
      t(
        " which grant you XP multipliers - and eventually, the right to use super sub tokens and to earn from inviting new users.",
      ),
    ],
    outro: "You're ready. Let's have fun!",
  },
];

/**
 * The forward control on a given slide. The last slide carries a real call to
 * action rather than stopping and asking the player to find the close control.
 *
 * `to` is a route, and it lives here rather than in `OnboardingCarousel`
 * because the carousel is replayable from the profile page: finishing must
 * land on the leagues list wherever it was opened, and on Expo too.
 */
export type OnboardingStepCta =
  | { kind: "next"; label: string }
  | { kind: "finish"; label: string; to: "/leagues" };

/**
 * Which control slide `index` gets, out of `total` slides. Anything at or past
 * the last slide is the finish, so an out-of-range step cannot render a "Next
 * step" that leads nowhere.
 */
export function onboardingStepCta(
  index: number,
  total: number = ONBOARDING_SLIDES.length,
): OnboardingStepCta {
  return index >= total - 1
    ? { kind: "finish", label: "Let's play!", to: "/leagues" }
    : { kind: "next", label: "Next step" };
}

/** Plain text of a slide's body — for tests and for an accessible summary. */
export function slideBodyText(slide: OnboardingSlide): string {
  return slide.body.map((segment) => segment.text).join("");
}
