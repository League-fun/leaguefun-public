import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  captureLinkRequest,
  clearLinkRequest,
  miniAppLinkPending,
  miniAppLinkUrl,
  pendingLinkRequest,
} from "./oauthLinkTab";

beforeEach(() => window.sessionStorage.clear());
afterEach(() => window.history.replaceState(null, "", "/"));

describe("miniAppLinkUrl", () => {
  it("names the profile page and the mini app's account", () => {
    expect(miniAppLinkUrl("discord", 42)).toBe(
      `${window.location.origin}/profile?lf_link=discord&lf_fid=42`,
    );
  });

  it("drops the query that would force mini app mode in the browser", () => {
    window.history.replaceState(null, "", "/leagues/l1/draft?miniapp=1");

    expect(miniAppLinkUrl("twitter", 42)).not.toContain("miniapp");
  });
});

describe("captureLinkRequest", () => {
  it("moves the request out of the URL and keeps the rest of the URL", () => {
    window.history.replaceState(
      null,
      "",
      "/profile?tab=a&lf_link=twitter&lf_fid=42#top",
    );

    captureLinkRequest();

    expect(`${window.location.search}${window.location.hash}`).toBe(
      "?tab=a#top",
    );
    expect(pendingLinkRequest("twitter")).toEqual({
      provider: "twitter",
      fid: 42,
    });
    expect(pendingLinkRequest("discord")).toBeNull();
    expect(miniAppLinkPending()).toBe(true);
  });

  it("keeps the stored request when the URL has none", () => {
    window.history.replaceState(null, "", "/profile?lf_link=twitter");
    captureLinkRequest();
    window.history.replaceState(null, "", "/login");

    captureLinkRequest();

    expect(pendingLinkRequest("twitter")).toEqual({
      provider: "twitter",
      fid: null,
    });
    expect(miniAppLinkPending()).toBe(false);
  });

  it("treats a malformed Farcaster ID as absent", () => {
    window.history.replaceState(null, "", "/?lf_link=twitter&lf_fid=abc");

    captureLinkRequest();

    expect(pendingLinkRequest("twitter")?.fid).toBeNull();
  });

  it("forgets a cleared request", () => {
    window.history.replaceState(null, "", "/?lf_link=twitter&lf_fid=42");
    captureLinkRequest();

    clearLinkRequest();

    expect(pendingLinkRequest("twitter")).toBeNull();
    expect(miniAppLinkPending()).toBe(false);
  });
});
