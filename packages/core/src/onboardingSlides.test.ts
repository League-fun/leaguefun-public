import { describe, expect, it } from "vitest";
import { HOW_TO_PLAY_STEPS } from "./onboarding.ts";
import {
  ONBOARDING_SLIDES,
  onboardingStepCta,
  slideBodyText,
} from "./onboardingSlides.ts";

/** Figma `2264:434` — six slides, and the carousel renders them verbatim. */
describe("ONBOARDING_SLIDES", () => {
  it("has the six slides the design has, in order", () => {
    expect(ONBOARDING_SLIDES.map((s) => s.id)).toEqual([
      "welcome",
      "join",
      "captain",
      "team",
      "win",
      "lp-xp",
    ]);
  });

  it("gives every slide a title, an eyebrow and a body", () => {
    for (const slide of ONBOARDING_SLIDES) {
      expect(slide.title.length).toBeGreaterThan(0);
      expect(slide.eyebrow.length).toBeGreaterThan(0);
      expect(slideBodyText(slide).length).toBeGreaterThan(0);
    }
  });

  it("closes on the sign-off line, on the last slide only", () => {
    const withOutro = ONBOARDING_SLIDES.filter((s) => s.outro);
    expect(withOutro).toHaveLength(1);
    expect(withOutro[0]?.id).toBe("lp-xp");
    expect(withOutro[0]?.outro).toBe("You're ready. Let's have fun!");
  });

  it("never repeats a body fragment inside one slide", () => {
    // The renderer keys segments by their text, so a duplicate collides two
    // React keys and drops a fragment from the rendered sentence.
    for (const slide of ONBOARDING_SLIDES) {
      const texts = slide.body.map((segment) => segment.text);
      expect(new Set(texts).size).toBe(texts.length);
    }
  });

  it("emphasises the terms the design highlights, and not the whole sentence", () => {
    const emphasised = ONBOARDING_SLIDES.flatMap((s) =>
      s.body.filter((seg) => seg.emphasis).map((seg) => seg.text),
    );
    expect(emphasised).toContain("League.fun");
    expect(emphasised).toContain("worth double");
    expect(emphasised).toContain("top 30%");
    // Emphasising most of the body would be noise, not emphasis.
    const total = ONBOARDING_SLIDES.flatMap((s) => s.body).length;
    expect(emphasised.length).toBeLessThan(total / 2);
  });

  it("is separate from the tutorial's steps, deliberately", () => {
    // Two pieces of content with one voice each; the rules test below is what
    // holds them in step.
    const slideText = ONBOARDING_SLIDES.map(slideBodyText).join(" ");
    const stepText = HOW_TO_PLAY_STEPS.flatMap((s) => s.details).join(" ");
    expect(slideText).not.toEqual(stepText);
  });

  it("says PRO earns from invites, not that PRO grants the right to invite", () => {
    // The one clause this file changes from Figma: every user has a referral
    // code, and only PRO earns from it (docs/PRODUCT.md §5).
    const lpXp = ONBOARDING_SLIDES.find((s) => s.id === "lp-xp");
    const text = lpXp ? slideBodyText(lpXp) : "";
    expect(text).toContain("earn from inviting new users");
    expect(text).not.toMatch(/right to use super sub tokens and invite/);
  });

  it("keeps the rules it states in step with the tutorial's", () => {
    // The prose may differ; the shared rules may not. Each is asserted on both
    // sides, so a rule cannot drift out of one of them unnoticed.
    const slideText = ONBOARDING_SLIDES.map(slideBodyText)
      .join(" ")
      .toLowerCase();
    const stepText = HOW_TO_PLAY_STEPS.flatMap((s) => [
      s.description,
      ...s.details,
    ])
      .join(" ")
      .toLowerCase();

    const shared: ReadonlyArray<{ rule: string; slide: string; step: string }> =
      [
        // The captain scores double, said two different ways.
        {
          rule: "captain scores double",
          slide: "worth double",
          step: "counts twice",
        },
        // Four teammates beside the captain.
        { rule: "four teammates", slide: "four tokens", step: "4 players" },
        // The paying places.
        {
          rule: "default 30% share",
          slide: "by default, the top 30%",
          step: "by default, about 30%",
        },
        {
          rule: "fixed places",
          slide: "fixed paid places",
          step: "fixed places",
        },
        {
          rule: "no fixed-split floor",
          slide: "no entry-fee minimum",
          step: "no entry-fee minimum",
        },
      ];

    for (const { rule, slide, step } of shared) {
      expect(slideText, `carousel lost: ${rule}`).toContain(slide);
      expect(stepText, `tutorial lost: ${rule}`).toContain(step);
    }
  });
});

/**
 * The forward control, and the CTA the walkthrough ends on. The rule lives in
 * core, not the component, so the Expo surface gets the same ending and the
 * destination is testable without a DOM.
 */
describe("onboardingStepCta", () => {
  it("walks forward until the last slide, then offers the CTA", () => {
    const total = ONBOARDING_SLIDES.length;
    for (let i = 0; i < total - 1; i += 1) {
      expect(onboardingStepCta(i), `slide ${i}`).toEqual({
        kind: "next",
        label: "Next step",
      });
    }
    expect(onboardingStepCta(total - 1)).toEqual({
      kind: "finish",
      label: "Let's play!",
      to: "/leagues",
    });
  });

  it("lands the player on the leagues list — v1's own ending", () => {
    // The carousel is replayable from the profile page, so "finish" must name
    // the destination rather than rely on what is behind it.
    const cta = onboardingStepCta(ONBOARDING_SLIDES.length - 1);
    expect(cta.kind === "finish" && cta.to).toBe("/leagues");
  });

  it("treats an out-of-range step as the finish, never as another Next", () => {
    // A "Next step" past the end would lead to a slide that does not exist.
    expect(onboardingStepCta(99).kind).toBe("finish");
    expect(onboardingStepCta(0, 1).kind).toBe("finish");
  });
});
