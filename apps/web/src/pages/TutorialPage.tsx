import {
  entryFeeSplitPercents,
  HOW_TO_PLAY_STEPS,
  type HowToPlayStepId,
} from "@leaguefun/core";
import {
  buttonClasses,
  CheckIcon,
  cx,
  glassSurface,
  Title,
} from "@leaguefun/ui";
import type { ReactNode } from "react";
import { Link } from "react-router";
import { useLandingCta } from "../hooks/useLandingCta";

/**
 * How to play, served at /tutorial and /how-to-play.
 *
 * The words live in `@leaguefun/core`'s `HOW_TO_PLAY_STEPS`, because the
 * first-run onboarding carousel renders the same seven steps
 * (docs/DECISIONS.md #61 A1). Edit them there
 * and both surfaces change. This file owns the presentation and the art.
 *
 * The step order is the real join flow: pick league, draft, pay entry, live
 * scoring, claim on-chain.
 */

/**
 * Decorative accent art, per step, keyed by step id.
 *
 * The art stays in this app because the paths are `apps/web/public`, and core
 * must never reference one app's asset directory.
 */
const STEP_ART: Partial<
  Record<HowToPlayStepId, { src: string; width: number; height: number }>
> = {
  draft: { src: "/tutorial/player-badge.svg", width: 72, height: 82 },
  win: { src: "/tutorial/winners-podium.svg", width: 249, height: 251 },
};

function renderStepArt(id: HowToPlayStepId) {
  const art = STEP_ART[id];
  if (!art) return null;
  return (
    <img
      src={art.src}
      alt=""
      aria-hidden="true"
      loading="lazy"
      width={art.width}
      height={art.height}
      className="hidden h-14 w-auto shrink-0 opacity-90 sm:block"
    />
  );
}

// The fee split in words, from the contract constant — one spelling for the
// FAQ and the how-to-play steps it sits beside.
const { pooled: POOLED_PCT, kept: KEPT_PCT } = entryFeeSplitPercents();

const FAQS: ReadonlyArray<{ question: string; answer: ReactNode }> = [
  {
    question: "What happens if there's an odd number of players?",
    answer:
      'If the total number of participants is odd, one player receives a "bye" for that round. A bye means you automatically win the round without playing — it\'s worth a full point, same as a win.',
  },
  {
    question: "How is team performance calculated?",
    answer:
      "Your team's performance comes from the price change of your five starters since the league started, with your captain's performance counted double. A changed captain restarts scoring from the switch. Reserves don't count unless swapped in.",
  },
  {
    question: "Can I change my team during the league?",
    answer:
      "Yes, from Edit team on your league's Team tab, any time before the league ends. Every player can hand the armband to another starter. In leagues where you have a bench, you can also swap a reserve in for a starter. A coin that changes slot scores in its new slot from the moment of the swap — and the points your team already banked stay yours.",
  },
  {
    question: "Can I change my captain mid-league?",
    answer:
      "Yes — name a new captain any time before the league ends, with no bench needed. Both slots restart scoring from the switch.",
  },
  {
    question: "How are prizes distributed?",
    answer: `${POOLED_PCT}% of all entry fees go to the prize pool (${KEPT_PCT}% platform fee). By default, the top ~30% split the pool on a power-law ladder, with an entry-fee minimum. An admin or player creator can instead set up to 100 fixed places with no entry-fee minimum.`,
  },
];

export function TutorialPage() {
  const { link: cta } = useLandingCta();

  return (
    <div className="mx-auto flex max-w-3xl flex-col gap-8 py-4 sm:py-6">
      <header className="flex flex-col items-center gap-3 text-center">
        <span className="rounded-full border border-brand/50 bg-brand-soft px-4 py-1.5 text-sm font-medium text-text-secondary">
          How to play
        </span>
        <Title as="h1" level="page">
          Master fantasy crypto in{" "}
          <span className="text-accent">7 simple steps</span>
        </Title>
        <p className="max-w-xl text-base text-text-secondary sm:text-lg">
          Everything you need to know to start competing, winning, and earning
          rewards.
        </p>
      </header>

      <ol className="flex flex-col gap-4">
        {HOW_TO_PLAY_STEPS.map((step, index) => (
          <li
            key={step.id}
            className={cx(
              "rounded-lg border border-line p-5 sm:p-6",
              glassSurface.card,
            )}
          >
            <div className="flex items-start gap-4">
              <span
                aria-hidden="true"
                className="flex size-11 shrink-0 items-center justify-center rounded-full border border-accent/55 bg-accent-soft font-display text-lg font-bold text-accent"
              >
                {index + 1}
              </span>
              <div className="min-w-0 flex-1">
                <p className="font-display text-xs font-bold uppercase tracking-[0.14em] text-text-muted">
                  Step {index + 1}
                </p>
                <Title as="h2" level="panel" className="mt-1">
                  {step.title}
                </Title>
                <p className="mt-2 text-base text-text-secondary">
                  {step.description}
                </p>
              </div>
              {renderStepArt(step.id)}
            </div>
            <ul className="mt-4 flex flex-col gap-2.5 sm:ml-[3.75rem]">
              {step.details.map((detail) => (
                <li
                  key={detail}
                  className="flex items-start gap-2.5 text-sm text-text-secondary sm:text-base"
                >
                  <CheckIcon
                    className="mt-1 size-4 shrink-0 text-accent"
                    strokeWidth={2.5}
                  />
                  <span>{detail}</span>
                </li>
              ))}
            </ul>
          </li>
        ))}
      </ol>

      <section aria-label="Frequently asked questions">
        <Title as="h2" level="section" className="mb-5 text-center">
          Frequently asked questions
        </Title>
        <div className="flex flex-col gap-3">
          {FAQS.map((faq) => (
            <details
              key={faq.question}
              className={cx(
                "group rounded-md border border-line p-5",
                glassSurface.card,
              )}
            >
              <summary
                className={cx(
                  "flex min-h-11 cursor-pointer list-none items-center justify-between gap-3",
                  "text-base font-medium text-text [&::-webkit-details-marker]:hidden",
                )}
              >
                {faq.question}
                <svg
                  aria-hidden="true"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="2"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  className="size-5 shrink-0 text-brand transition-transform group-open:rotate-90"
                >
                  <path d="m9 6 6 6-6 6" />
                </svg>
              </summary>
              <p className="mt-3 text-base font-light text-text-secondary">
                {faq.answer}
              </p>
            </details>
          ))}
        </div>
      </section>

      <div className="flex flex-col items-center gap-3 py-4 text-center">
        <p className="font-display text-lg font-semibold uppercase text-text">
          Ready to play?
        </p>
        <Link
          {...cta}
          className={cx(
            buttonClasses({ size: "lg" }),
            "min-w-60 font-display shadow-glow-accent",
          )}
        >
          Play now
        </Link>
      </div>
    </div>
  );
}
