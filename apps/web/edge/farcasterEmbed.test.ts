import { describe, expect, it } from "vitest";
import { BUTTON_TITLE, buildFarcasterEmbed } from "./farcasterEmbed";

/**
 * The embed is read by a THIRD PARTY before a line of our code runs, so
 * nothing in the app can notice when it is wrong: a bad payload just means a
 * cast renders as a bare link.
 */

const ORIGIN = "https://league.fun";

describe("buildFarcasterEmbed", () => {
  it("launches at the page it is on, not at the homepage", () => {
    // Why the embed is per page and not a build-time constant: one payload
    // stamped on every URL would make `action.url` always `<appUrl>/`, so
    // tapping a shared LEAGUE link would open the mini app on the dashboard.
    const embed: unknown = JSON.parse(
      buildFarcasterEmbed({
        origin: ORIGIN,
        pageUrl: `${ORIGIN}/leagues/11111111-1111-4111-8111-111111111111`,
        imageUrl: `${ORIGIN}/og/league/11111111-1111-4111-8111-111111111111/embed.png`,
        actionType: "launch_miniapp",
      }),
    );

    expect(embed).toEqual({
      version: "1",
      imageUrl: `${ORIGIN}/og/league/11111111-1111-4111-8111-111111111111/embed.png`,
      button: {
        title: BUTTON_TITLE,
        action: {
          type: "launch_miniapp",
          name: "League.fun",
          url: `${ORIGIN}/leagues/11111111-1111-4111-8111-111111111111`,
          splashImageUrl: `${ORIGIN}/farcaster/splash.png`,
          splashBackgroundColor: "#0a0015",
        },
      },
    });
  });

  it("differs from the legacy frame embed ONLY in the action type", () => {
    const shared = {
      origin: ORIGIN,
      pageUrl: `${ORIGIN}/`,
      imageUrl: `${ORIGIN}/farcaster/hero.png`,
    } as const;
    const miniapp = JSON.parse(
      buildFarcasterEmbed({ ...shared, actionType: "launch_miniapp" }),
    ) as { button: { action: { type: string } } };
    const frame = JSON.parse(
      buildFarcasterEmbed({ ...shared, actionType: "launch_frame" }),
    ) as typeof miniapp;

    expect(frame.button.action.type).toBe("launch_frame");
    frame.button.action.type = "launch_miniapp";
    expect(frame).toEqual(miniapp);
  });

  it("keeps the button inside Farcaster's 32-character cap", () => {
    expect(BUTTON_TITLE.length).toBeLessThanOrEqual(32);
  });
});
