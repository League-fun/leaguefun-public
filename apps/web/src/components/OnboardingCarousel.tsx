import {
  completeOnboardingMutation,
  ONBOARDING_SLIDES,
  type OnboardingSlide,
  onboardingStepCta,
  selfQuery,
  shouldShowOnboarding,
} from "@leaguefun/core";
import { Button, cx, Sheet } from "@leaguefun/ui";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useState } from "react";
import { useNavigate } from "react-router";
import { useAuth } from "../host/AuthProvider";
import { apiClient } from "../lib/api";

/**
 * The first-run onboarding carousel (docs/DECISIONS.md #61 A1).
 *
 * Once per account, not per device: the latch is `users.onboarded_at`, a
 * server column, rather than the localStorage pattern the other one-shot
 * prompts use. A player who signs in on a phone after seeing this on a laptop
 * has been onboarded.
 *
 * The slides are core's `ONBOARDING_SLIDES`, Figma `2264:434`'s own six. This
 * carousel persuades and `/tutorial` explains, so the words differ on purpose;
 * the rules they state must agree.
 *
 * It opens over the dashboard rather than at a route: a `/welcome` page would
 * be linkable, bookmarkable and re-enterable, which is three ways to make a
 * once-per-account screen appear twice. The profile replays it through the
 * same component, and the completion endpoint is write-once, so a replay
 * cannot rewind the original stamp.
 *
 * Every dismissal completes it — the last slide, Escape, the scrim — because a
 * carousel that comes back when you press Escape nags.
 */

export interface OnboardingCarouselProps {
  open: boolean;
  /** Called after the carousel has been dismissed, however it was dismissed. */
  onClose: () => void;
}

export function OnboardingCarousel({ open, onClose }: OnboardingCarouselProps) {
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const complete = useMutation(
    completeOnboardingMutation(apiClient, queryClient),
  );
  const [index, setIndex] = useState(0);

  const slides = ONBOARDING_SLIDES;
  const slide = slides[index];
  const cta = onboardingStepCta(index, slides.length);

  const dismiss = useCallback(() => {
    // Optimistic: the carousel closes on the click, not on the round trip. The
    // worst case of a failed write is that it opens once more.
    onClose();
    setIndex(0);
    complete.mutate();
  }, [onClose, complete]);

  if (!slide) return null;

  return (
    <Sheet
      open={open}
      onClose={dismiss}
      placement="center"
      glass
      title={slide.title}
      description={`Step ${index + 1} of ${slides.length}`}
      footer={
        <div className="flex flex-col gap-3">
          {/*
            One centered forward control on every slide, no Back and no Skip.
            Which one it is comes from core (`onboardingStepCta`): an outlined
            "next" while there is more to read, then a filled finish CTA that
            dismisses the carousel and lands the player on the leagues list.
          */}
          <div className="flex justify-center">
            <Button
              variant={cta.kind === "finish" ? "primary" : "ghost"}
              // Clamped as defence in depth, next to the state it bounds.
              // `onboardingStepCta` swaps the button on the last slide, so an
              // index past the end — `slide` undefined, the early return
              // unmounting the Sheet without ever dismissing — cannot be
              // reached by clicking. Deliberately untested: no interaction can
              // produce that state.
              onClick={() => {
                if (cta.kind === "next") {
                  setIndex((i) => Math.min(i + 1, slides.length - 1));
                  return;
                }
                // Finishing is a dismissal like any other, and then puts the
                // player where there is something to do. The navigation
                // matters on the replay path from the profile; on the first
                // run the dashboard is already underneath.
                dismiss();
                void navigate(cta.to);
              }}
            >
              {cta.label}
            </Button>
          </div>
          <Dots count={slides.length} activeIndex={index} />
        </div>
      }
    >
      {/* Keyed so a new slide mounts, and its fade is the page turn. */}
      <Slide key={slide.id} slide={slide} />
    </Sheet>
  );
}

/**
 * Decorative art per slide, exported from Figma `2264:434` (each panel is its
 * own node — welcome `2264:685`, then 972 / 1252 / 1545 / 1860 / 2192).
 *
 * The paths live here, not in core: they are `apps/web/public`, and core has
 * to run under Expo, which resolves art differently. Core supplies the slide
 * id; this map supplies the file.
 *
 * Each panel is one flattened 720x240 export rather than the layered SVGs
 * Figma composes it from — reassembling those means ~48 absolutely-positioned
 * leaves, where one wrong offset is a silently broken illustration.
 */
const SLIDE_ART: Record<string, string> = {
  welcome: "/onboarding/welcome.webp",
  join: "/onboarding/join.webp",
  captain: "/onboarding/captain.webp",
  team: "/onboarding/team.webp",
  win: "/onboarding/win.webp",
  "lp-xp": "/onboarding/lp-xp.webp",
};

function Slide({ slide }: { slide: OnboardingSlide }) {
  const art = SLIDE_ART[slide.id];
  return (
    <div className="flex animate-(--lf-anim-fade-in) flex-col gap-3">
      {art ? (
        <img
          src={art}
          alt=""
          aria-hidden="true"
          width={720}
          height={240}
          // 3:1 keeps Figma's proportions at every width rather than
          // letterboxing on a phone. `aria-hidden` because the panel
          // illustrates the words below rather than adding to them.
          className="aspect-[3/1] w-full rounded-lg border border-line object-cover"
        />
      ) : null}
      <p className="text-xs uppercase tracking-wide text-text-muted">
        {slide.eyebrow}
      </p>
      <p className="text-sm text-text-secondary">
        {slide.body.map((segment) => (
          <span
            // Segments are fragments of one sentence, so the text is their
            // only stable identity. Valid as a key because no fragment repeats
            // inside a slide, which `onboardingSlides.test.ts` asserts.
            key={`${slide.id}-${segment.text}`}
            className={
              segment.emphasis ? "font-semibold text-accent" : undefined
            }
          >
            {segment.text}
          </span>
        ))}
      </p>
      {slide.outro ? (
        <p className="text-sm text-text-secondary">{slide.outro}</p>
      ) : null}
    </div>
  );
}

/**
 * Progress, and only progress. `aria-hidden` because the header already says
 * "Step 2 of 6" in words.
 *
 * Figma fills the dots cumulatively — five green on slide five — so it reads
 * as a progress bar rather than a position indicator.
 */
function Dots({ count, activeIndex }: { count: number; activeIndex: number }) {
  return (
    <div
      aria-hidden="true"
      className="flex items-center justify-center gap-1.5"
    >
      {ONBOARDING_SLIDES.slice(0, count).map((slide, i) => (
        <span
          key={slide.id}
          className={cx(
            "size-1.5 rounded-full transition-colors",
            i <= activeIndex ? "bg-accent" : "bg-surface-bright",
          )}
        />
      ))}
    </div>
  );
}

/**
 * The first-run trigger, mounted on the dashboard. `LeaguesPage` renders it
 * and knows nothing else about it. Core decides whether it is due
 * (`shouldShowOnboarding`), the profile is ordinary query state, and
 * `dismissed` closes the panel on the click rather than a round trip later.
 */
export function FirstRunOnboarding() {
  const { isAuthenticated } = useAuth();
  const profile = useQuery(selfQuery(apiClient, isAuthenticated));
  const [dismissed, setDismissed] = useState(false);

  const due =
    !dismissed && shouldShowOnboarding({ isAuthenticated, user: profile.data });

  return <OnboardingCarousel open={due} onClose={() => setDismissed(true)} />;
}
