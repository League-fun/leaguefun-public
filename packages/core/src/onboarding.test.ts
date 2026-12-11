import { describe, expect, it } from "vitest";
import { HOW_TO_PLAY_STEPS, shouldShowOnboarding } from "./onboarding.ts";

describe("HOW_TO_PLAY_STEPS", () => {
  it("has a unique, stable id per step", () => {
    // Ids are the art key and the test key. Two steps sharing one would make
    // the tutorial page draw the same accent twice and silently.
    const ids = HOW_TO_PLAY_STEPS.map((step) => step.id);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it("tells the player the captain can change during the league", () => {
    // docs/DECISIONS.md, "2026-09-08 — Owner: a player can switch the captain mid-league". A tutorial that calls the captain fixed hides Edit team.
    const draft = HOW_TO_PLAY_STEPS.find((step) => step.id === "draft");
    expect(draft?.details.join(" ")).toMatch(/name a new captain mid-league/);
    expect(draft?.details.join(" ")).not.toMatch(/stays the captain/);
  });

  it("gives every step something to say", () => {
    for (const step of HOW_TO_PLAY_STEPS) {
      expect(step.title.length).toBeGreaterThan(0);
      expect(step.description.length).toBeGreaterThan(0);
      expect(step.details.length).toBeGreaterThan(0);
    }
  });
});

describe("shouldShowOnboarding", () => {
  const never = { onboarded_at: null };
  const done = { onboarded_at: "2026-08-01T00:00:00Z" };

  it("opens for an account that has never seen it", () => {
    expect(shouldShowOnboarding({ isAuthenticated: true, user: never })).toBe(
      true,
    );
  });

  it("stays shut once the account is onboarded — on every device", () => {
    // The whole reason this is a server column rather than a localStorage
    // latch: the scope is once per account, not per device.
    expect(shouldShowOnboarding({ isAuthenticated: true, user: done })).toBe(
      false,
    );
  });

  it("stays shut when the profile came back null", () => {
    // The client's `json<T>` returns `null` cast to `T` for a 2xx with no
    // parseable body, so a `User` can be null at runtime however the type
    // reads. Reading `.onboarded_at` off it would throw inside a render and
    // take the route down behind an error boundary.
    expect(shouldShowOnboarding({ isAuthenticated: true, user: null })).toBe(
      false,
    );
  });

  it("stays shut while the profile is still loading", () => {
    // `undefined` is NOT `null`. Conflating them flashes the carousel over the
    // dashboard for one frame on every cold load, for a player who was
    // onboarded months ago.
    expect(
      shouldShowOnboarding({ isAuthenticated: true, user: undefined }),
    ).toBe(false);
  });

  it("never opens for a signed-out visitor", () => {
    // There is no account to stamp, so it could only ever be shown again.
    expect(shouldShowOnboarding({ isAuthenticated: false, user: never })).toBe(
      false,
    );
  });
});
