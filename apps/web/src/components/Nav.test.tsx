import { cleanup, render, screen, within } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { afterEach, describe, expect, it } from "vitest";
import {
  BottomTabBar,
  HEADER_NAV_ITEMS,
  HeaderNav,
  InviteFriendsButton,
  NAV_ITEMS,
  navItemsFor,
} from "./Nav";

afterEach(cleanup);

function renderNav(component: React.ReactNode, path = "/leagues") {
  return render(
    <MemoryRouter initialEntries={[path]}>{component}</MemoryRouter>,
  );
}

describe("navigation", () => {
  it("exposes exactly the designed destinations, in the designed order", () => {
    // Figma's app bar (120:16): Leagues,
    // Leaderboard, Invite friends, then the account control. Home is the logo.
    expect(NAV_ITEMS.map((item) => item.to)).toEqual([
      "/leagues",
      "/leaderboard",
      "/referral",
      "/reward-hub",
      "/profile",
    ]);
  });

  it("puts the Reward Hub in the tab bar as XP, for every visitor", () => {
    // The page pitches to a signed-out visitor, so it is not requiresAuth.
    const hub = NAV_ITEMS.find((item) => item.to === "/reward-hub");
    expect(hub?.label).toBe("XP");
    expect(hub?.requiresAuth).toBeUndefined();
  });

  it("names the Reward Hub in full on its header pill", () => {
    renderNav(<HeaderNav />, "/reward-hub");
    const pill = screen.getByRole("link", { name: "Reward Hub" });

    expect(pill.getAttribute("href")).toBe("/reward-hub");
    expect(pill.getAttribute("aria-current")).toBe("page");
    expect(screen.queryByRole("link", { name: "XP" })).toBeNull();
  });

  it("keeps Rewards OUT of the nav — it is a route, not a destination", () => {
    // No Rewards pill: the design has none. The route stays
    // reachable (the wallet and a league_completed notification go there);
    // the top nav does not carry it.
    expect(NAV_ITEMS.map((item) => item.to)).not.toContain("/rewards");
    expect(HEADER_NAV_ITEMS.map((item) => item.to)).not.toContain("/rewards");
  });

  it("puts exactly three pills in the desktop header", () => {
    // The rest of the menu is not a pill: Invite friends is its own button,
    // notifications is the bell, Profile is the avatar dropdown.
    expect(HEADER_NAV_ITEMS.map((item) => item.to)).toEqual([
      "/leagues",
      "/leaderboard",
      "/reward-hub",
    ]);
  });

  it("sends Invite friends to the referral page, desktop only", () => {
    renderNav(<InviteFriendsButton isAuthenticated />);
    const invite = screen.getByRole("link", { name: "Invite friends" });
    expect(invite.getAttribute("href")).toBe("/referral");

    // The phone reaches the same place from the tab bar's Invite tab. The
    // responsive switch has to live on a WRAPPER with no display utility of
    // its own: `buttonClasses()` opens with an unconditional `inline-flex`,
    // and `cx` does not dedupe conflicting classes (see its doc comment), so
    // `hidden md:inline-flex` directly on the link would leave two display
    // utilities on one element — jsdom can't see which one a real
    // stylesheet picks, and the button would stay on screen below its
    // breakpoint, overlapping the logo. See mobile.spec.ts for the
    // layout-aware assertion that actually catches that.
    //
    // `lg`, not `sm`: below 1024px the logo, three pills, the bell and the
    // account pill fill the bar, and this button would overlap the pills.
    // tablet.spec.ts measures the gap.
    const wrapper = invite.parentElement;
    expect(wrapper?.className).toContain("hidden");
    expect(wrapper?.className).toContain("lg:inline-flex");
    expect(invite.className.split(/\s+/)).not.toContain("hidden");
  });

  it("has NO admin entry — admin lives in apps/admin on its own subdomain", () => {
    // Admin must never be reachable from the player bundle, so this is
    // asserted rather than assumed.
    const routes = NAV_ITEMS.map((item) => item.to.toLowerCase()).join(" ");
    expect(routes).not.toContain("admin");
  });

  it("draws both surfaces from one list, so they cannot drift apart", () => {
    // The tab bar carries every destination (a phone has no Invite button and
    // no avatar dropdown to hide them in); the header shows the pill subset,
    // in the same relative order.
    const { unmount } = renderNav(<BottomTabBar isAuthenticated />);
    const bottom = screen
      .getAllByRole("link")
      .map((link) => link.getAttribute("href"));
    unmount();

    renderNav(<HeaderNav />);
    const header = screen
      .getAllByRole("link")
      .map((link) => link.getAttribute("href"));

    expect(bottom).toEqual(NAV_ITEMS.map((item) => item.to));
    expect(header).toEqual(bottom.filter((href) => header.includes(href)));
  });

  it("fills the active header pill instead of only tinting its text", () => {
    // The active pill is a solid acid-green fill with a dark label.
    renderNav(<HeaderNav />, "/leaderboard");
    const active = screen.getByRole("link", { name: "Leaderboard" });

    expect(active.getAttribute("aria-current")).toBe("page");
    expect(active.className).toContain("bg-accent");
    expect(active.className).toContain("text-text-inverse");
  });

  it("marks the current route as the active page", () => {
    renderNav(<BottomTabBar isAuthenticated />, "/referral");
    const nav = screen.getByRole("navigation", { name: "Main" });
    const active = within(nav)
      .getAllByRole("link")
      .filter((link) => link.getAttribute("aria-current") === "page");

    expect(active).toHaveLength(1);
    expect(active[0]?.getAttribute("href")).toBe("/referral");
  });

  it("keeps a league detail route from lighting up the Leagues tab twice", () => {
    renderNav(<BottomTabBar isAuthenticated />, "/leagues/abc-123");
    const active = screen
      .getAllByRole("link")
      .filter((link) => link.getAttribute("aria-current") === "page");
    expect(active).toHaveLength(1);
  });

  it("gives every tab a label, not an icon alone", () => {
    // An icon-only tab bar is unusable for anyone who doesn't already know the
    // glyphs, and unreadable to a screen reader.
    renderNav(<BottomTabBar isAuthenticated />);
    for (const item of NAV_ITEMS) {
      expect(screen.getByRole("link", { name: item.label })).toBeTruthy();
    }
  });
});

/**
 * Who sees what (owner, 2026-09-01).
 *
 * "Invite friends" must not render for anonymous visitors on either surface.
 * It is a referral link minted from the signed-in player's own account, so
 * for somebody with no account it is a dead end dressed as a destination. One
 * rule, `navItemsFor`, and both surfaces obey it — which is the part worth
 * testing, because a rule that lives at only one of the two render sites is
 * the failure mode.
 */
describe("navigation — signed out", () => {
  it("drops Invite from the list, and keeps everything else", () => {
    expect(navItemsFor(false).map((item) => item.to)).toEqual([
      "/leagues",
      "/leaderboard",
      "/reward-hub",
      "/profile",
    ]);
    expect(navItemsFor(true).map((item) => item.to)).toEqual(
      NAV_ITEMS.map((item) => item.to),
    );
  });

  it("renders no Invite friends button in the header", () => {
    const { unmount } = renderNav(<InviteFriendsButton isAuthenticated />);
    expect(screen.getByRole("link", { name: "Invite friends" })).toBeTruthy();
    unmount();

    const { container } = renderNav(
      <InviteFriendsButton isAuthenticated={false} />,
    );
    expect(screen.queryByRole("link", { name: "Invite friends" })).toBeNull();
    // Nothing at all, not an empty wrapper: a `hidden md:inline-flex` span
    // with no child would still take part in the header's flex gap.
    expect(container.innerHTML).toBe("");
  });

  it("renders no Invite tab in the bottom tab bar either", () => {
    // The tab bar is a phone's whole navigation, so a rule enforced only in
    // the desktop header would hold at ≥640px and nowhere else.
    renderNav(<BottomTabBar isAuthenticated={false} />);
    const nav = screen.getByRole("navigation", { name: "Main" });
    const hrefs = within(nav)
      .getAllByRole("link")
      .map((link) => link.getAttribute("href"));

    expect(hrefs).not.toContain("/referral");
    expect(hrefs).toEqual([
      "/leagues",
      "/leaderboard",
      "/reward-hub",
      "/profile",
    ]);
  });

  it("keeps /profile, which guards itself into a sign-in prompt", () => {
    // Deliberately not `requiresAuth`: a signed-out tap lands on /login,
    // which is a way IN rather than a dead end, and on a phone it is the tab
    // bar's only account affordance.
    expect(
      NAV_ITEMS.find((item) => item.to === "/profile")?.requiresAuth,
    ).toBeUndefined();
  });
});
