import { describe, expect, it } from "vitest";
import {
  accountMenuIdentity,
  displayIdentity,
  isChosenUsername,
  planXHandleSync,
  rankMovement,
  rankMovementLabel,
  shortenDid,
  xFollowBlock,
  xFollowUrl,
  xProfileUrl,
  xRecheckReply,
} from "./identity.ts";

/**
 * The naming rule, pinned: the X handle for a player who links an X account,
 * the chosen username otherwise (docs/DECISIONS.md #61 B3).
 */
describe("displayIdentity", () => {
  it("prefers a linked X handle, and adds the @ itself", () => {
    expect(
      displayIdentity({ username: "satoshi", x_handle: "satoshi" }),
    ).toEqual({
      label: "@satoshi",
      source: "x",
    });
  });

  it("never renders a doubled sigil, whatever the row holds", () => {
    // The API cannot store a sigil (NormalizeXHandle strips one and
    // ValidateXHandle rejects what is left), so this guards rows that predate
    // that validation. "@@satoshi" on a public leaderboard is the failure.
    for (const stored of ["@satoshi", "@@satoshi", "  @satoshi  "]) {
      expect(displayIdentity({ username: "n", x_handle: stored }).label).toBe(
        "@satoshi",
      );
    }
  });

  it("shows the username when the player prefers it over the handle", () => {
    expect(
      displayIdentity({
        username: "Davide",
        x_handle: "satoshi",
        prefers_username: true,
      }),
    ).toEqual({ label: "Davide", source: "username" });
  });

  it("keeps the handle when the preferred username was never chosen", () => {
    expect(
      displayIdentity({
        username: "did:privy:cmqzabcdefghngsc",
        x_handle: "satoshi",
        prefers_username: true,
      }),
    ).toEqual({ label: "@satoshi", source: "x" });
  });

  it("falls back to the username when no X account is linked", () => {
    expect(displayIdentity({ username: "satoshi", x_handle: null })).toEqual({
      label: "satoshi",
      source: "username",
    });
    expect(displayIdentity({ username: "satoshi" })).toEqual({
      label: "satoshi",
      source: "username",
    });
  });

  it("treats a blank handle as absent rather than rendering a bare @", () => {
    // The column is validated on write, so this should be unreachable. A
    // display path that trusts a bad row renders "@" as somebody's name, which
    // is worse than the fallback.
    for (const blank of ["   ", "@", "@@", " @ "]) {
      expect(displayIdentity({ username: "satoshi", x_handle: blank })).toEqual(
        { label: "satoshi", source: "username" },
      );
    }
  });

  it("reports which field won, so a surface can style the X case", () => {
    expect(displayIdentity({ username: "a", x_handle: "b" }).source).toBe("x");
    expect(displayIdentity({ username: "a" }).source).toBe("username");
  });

  /**
   * Stored whitespace must not reach the screen: a leading space pushes a name
   * out of alignment in a standings column, and an all-whitespace username
   * that keeps the "has a username" branch renders as blank, with no DID
   * fallback.
   */
  it("returns the trimmed username, not the stored one", () => {
    expect(
      displayIdentity({ username: "  satoshi  ", x_handle: null }),
    ).toEqual({ label: "satoshi", source: "username" });
  });

  it("treats an all-whitespace username as no username at all", () => {
    expect(
      displayIdentity({
        username: "   ",
        x_handle: null,
        privy_user_id: "did:privy:cmqzabcdefngsc",
      }),
    ).toEqual({ label: shortenDid("did:privy:cmqzabcdefngsc"), source: "did" });
  });

  it("shortens the DID when the stored username is a v1 registration artifact", () => {
    // Production holds rows whose username is the raw DID, written by v1's
    // auto-registration. Every DID shares its first ten characters, so the
    // column rendered verbatim paints one "did:priv…" on many rows. The
    // fallback must be per-player, and v1's own shortening so the identifier a
    // player knows carries over.
    const row = displayIdentity({
      username: "did:privy:cmqzabcdefngsc",
      privy_user_id: "did:privy:cmqzabcdefngsc",
    });
    expect(row.label).toBe("cmqz…ngsc");
    expect(row.source).toBe("did");

    // Blank usernames take the same fallback.
    expect(
      displayIdentity({
        username: "  ",
        privy_user_id: "did:privy:cmqzabcdefngsc",
      }).label,
    ).toBe("cmqz…ngsc");

    // Without a caller-supplied DID, the artifact string itself is shortened,
    // which still beats the shared literal.
    expect(
      displayIdentity({ username: "did:privy:cmqzabcdefngsc" }).label,
    ).toBe("cmqz…ngsc");
  });

  it("still prefers a real name over the DID fallback", () => {
    // The fallback exists only for rows with no chosen name.
    expect(
      displayIdentity({
        username: "hal_finney",
        privy_user_id: "did:privy:cmqzabcdefngsc",
      }).label,
    ).toBe("hal_finney");
    expect(
      displayIdentity({
        username: "did:privy:cmqzabcdefngsc",
        x_handle: "satoshi",
        privy_user_id: "did:privy:cmqzabcdefngsc",
      }).label,
    ).toBe("@satoshi");
  });

  it("says Player only when the row carries nothing at all", () => {
    expect(displayIdentity({ username: "" }).label).toBe("Player");
  });
});

describe("isChosenUsername", () => {
  it("accepts a real name and refuses a blank or DID username", () => {
    expect(isChosenUsername(" Davide ")).toBe(true);
    expect(isChosenUsername("")).toBe(false);
    expect(isChosenUsername("   ")).toBe(false);
    expect(isChosenUsername("did:privy:cmqzabcdngsc")).toBe(false);
    expect(isChosenUsername("DID:privy:cmqzabcdngsc")).toBe(false);
  });
});

describe("shortenDid", () => {
  it("matches v1's shortenPrivyUserId byte for byte", () => {
    // first-4…last-4 of the segment after the last ":".
    expect(shortenDid("did:privy:cmqzabcdefngsc")).toBe("cmqz…ngsc");
    // Short suffixes render whole — an ellipsis that hides nothing is noise.
    expect(shortenDid("did:privy:abc123")).toBe("abc123");
    // No colon at all: the id is its own suffix.
    expect(shortenDid("plainidentifier")).toBe("plai…fier");
  });
});

describe("xProfileUrl", () => {
  it("builds a profile link, with or without the sigil", () => {
    expect(xProfileUrl("satoshi")).toBe("https://x.com/satoshi");
    expect(xProfileUrl("@satoshi")).toBe("https://x.com/satoshi");
  });

  it("is null when there is nothing to link to", () => {
    expect(xProfileUrl(null)).toBeNull();
    expect(xProfileUrl(undefined)).toBeNull();
    expect(xProfileUrl("  ")).toBeNull();
  });
});

describe("xFollowBlock", () => {
  it("blocks with the remedy as the button label", () => {
    expect(
      xFollowBlock({ status: "x_not_linked", handle: "Leaguedotfun" }),
    ).toEqual({
      status: "x_not_linked",
      handle: "Leaguedotfun",
      cta: "Connect X to join",
      reason: null,
    });
    expect(
      xFollowBlock({ status: "x_not_following", handle: "Leaguedotfun" })?.cta,
    ).toBe("Follow @Leaguedotfun on X to join");
    expect(
      xFollowBlock({ status: "x_account_not_eligible", handle: "Leaguedotfun" })
        ?.cta,
    ).toBe("Check my X account again");
    expect(
      xFollowBlock({ status: "x_check_unavailable", handle: "Leaguedotfun" })
        ?.cta,
    ).toBe("Check my X account again");
  });

  it("gives a reason only where the page has no remedy", () => {
    const reason = (status: string) =>
      xFollowBlock({ status, handle: "Leaguedotfun" })?.reason;
    expect(reason("x_not_linked")).toBeNull();
    expect(reason("x_not_following")).toBeNull();
    expect(reason("x_account_not_eligible")?.body).toMatch(
      /active, established X account/,
    );
    expect(reason("x_check_unavailable")?.title).toBe("Try again in a minute");
  });

  it("blocks nothing on a pass, an unknown status or no answer", () => {
    expect(xFollowBlock({ status: "pass", handle: "Leaguedotfun" })).toBeNull();
    expect(
      xFollowBlock({ status: "later", handle: "Leaguedotfun" }),
    ).toBeNull();
    expect(xFollowBlock(undefined)).toBeNull();
  });
});

describe("xRecheckReply", () => {
  it("names the check time after a press", () => {
    expect(
      xRecheckReply({
        failed: false,
        checkedAt: Date.UTC(2026, 10, 30, 17, 47, 30),
      }),
    ).toMatch(/^Checked at .+\.$/);
  });

  it("says nothing before a press, and says a failed press failed", () => {
    expect(xRecheckReply({ failed: false, checkedAt: null })).toBeNull();
    expect(xRecheckReply({ failed: true, checkedAt: null })).toBe(
      "We couldn't check your X account. Try again.",
    );
  });
});

describe("xFollowUrl", () => {
  it("opens X's follow page for the handle", () => {
    expect(xFollowUrl("Leaguedotfun")).toBe(
      "https://x.com/intent/follow?screen_name=Leaguedotfun",
    );
    expect(xFollowUrl("@Leaguedotfun")).toBe(
      "https://x.com/intent/follow?screen_name=Leaguedotfun",
    );
  });
});

describe("planXHandleSync", () => {
  const ready = { linked: true, privyHandle: "satoshi", storedHandle: null };

  it("asks when the backend has no handle", () => {
    expect(planXHandleSync(ready)).toEqual({ action: "sync" });
  });

  it("asks when the handle changed", () => {
    expect(
      planXHandleSync({
        ...ready,
        privyHandle: "hal",
        storedHandle: "satoshi",
      }),
    ).toEqual({ action: "sync" });
  });

  it("does nothing when they already agree", () => {
    expect(planXHandleSync({ ...ready, storedHandle: "satoshi" })).toEqual({
      action: "none",
    });
  });

  it("ignores case, because X handles do", () => {
    // Otherwise every reconciliation would ask, forever.
    expect(
      planXHandleSync({
        ...ready,
        privyHandle: "Satoshi",
        storedHandle: "satoshi",
      }),
    ).toEqual({ action: "none" });
  });

  it("asks to clear once Privy says nothing is linked", () => {
    expect(
      planXHandleSync({
        linked: false,
        privyHandle: null,
        storedHandle: "satoshi",
      }),
    ).toEqual({ action: "sync" });
  });

  it("LEAVES a stored handle alone when the account is linked but unnamed", () => {
    // Privy types `twitter_oauth.username` as `string | null`, so
    // linked-with-no-handle is reachable. Reading only the handle makes this
    // state look like "unlinked" and wipes a good handle on the next snapshot,
    // while the profile row still shows "Connected".
    expect(
      planXHandleSync({
        linked: true,
        privyHandle: null,
        storedHandle: "satoshi",
      }),
    ).toEqual({ action: "none" });
  });

  it("does nothing when neither side has a handle", () => {
    expect(
      planXHandleSync({ linked: false, privyHandle: null, storedHandle: null }),
    ).toEqual({ action: "none" });
  });
});

describe("rankMovement", () => {
  it("splits up, down and flat from the signed API field", () => {
    expect(rankMovement(5)).toEqual({ direction: "up", places: 5 });
    expect(rankMovement(-3)).toEqual({ direction: "down", places: 3 });
    expect(rankMovement(0)).toEqual({ direction: "flat" });
  });

  it("keeps UNKNOWN apart from flat", () => {
    // Null means "not known", and it must reach the renderer as its own case:
    // a flat arrow tells a player with no rank history that they did not move.
    expect(rankMovement(null)).toEqual({ direction: "unknown" });
    expect(rankMovement(undefined)).toEqual({ direction: "unknown" });
  });

  it("reports magnitude unsigned, because the direction already carries it", () => {
    expect(rankMovement(-1)).toEqual({ direction: "down", places: 1 });
  });
});

describe("rankMovementLabel", () => {
  it("says it in words, and gets the plural right", () => {
    expect(rankMovementLabel(rankMovement(1))).toBe(
      "Up 1 place since yesterday",
    );
    expect(rankMovementLabel(rankMovement(4))).toBe(
      "Up 4 places since yesterday",
    );
    expect(rankMovementLabel(rankMovement(-1))).toBe(
      "Down 1 place since yesterday",
    );
    expect(rankMovementLabel(rankMovement(0))).toBe(
      "No change since yesterday",
    );
  });

  it("has nothing to say about an unknown movement", () => {
    // Null here is what stops a screen reader announcing a movement that was
    // never measured.
    expect(rankMovementLabel(rankMovement(null))).toBeNull();
  });
});

/**
 * The header's account dropdown: the player's name, their email under it, and
 * the wallet address under that.
 */
describe("accountMenuIdentity", () => {
  const ME = "did:privy:cmqz1234abcd5678ngsc";

  it("names the player the way the rest of the app does", () => {
    // `displayIdentity`'s rule, not a second one, so the dropdown and a
    // leaderboard row cannot call the same person two different things.
    expect(
      accountMenuIdentity({
        user: { username: "player_one", x_handle: "satoshi" },
        did: ME,
        email: "player@league.fun",
      }).name,
    ).toBe("@satoshi");

    expect(
      accountMenuIdentity({
        user: { username: "player_one", x_handle: null },
        did: ME,
      }).name,
    ).toBe("player_one");
  });

  it("shows the email under the name, and both wallets under that", () => {
    const identity = accountMenuIdentity({
      user: { username: "player_one", x_handle: null },
      did: ME,
      email: "player@league.fun",
      walletAddress: "0x1234567890abcdef1234567890abcdef12345678",
      solanaWalletAddress: "7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU",
    });
    expect(identity.name).toBe("player_one");
    expect(identity.email).toBe("player@league.fun");
    expect(identity.wallets.map((w) => [w.network.id, w.address])).toEqual([
      ["base", "0x1234567890abcdef1234567890abcdef12345678"],
      ["solana", "7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU"],
    ]);
  });

  it("omits the email it does not have, and keeps both wallets listed", () => {
    // A Farcaster or wallet-only session has no email: one line fewer. A
    // wallet not created yet stays listed with no address, so the dropdown
    // shows it as being set up.
    const noEmail = accountMenuIdentity({
      user: { username: "player_one", x_handle: null },
      did: ME,
      walletAddress: "0x1234567890abcdef1234567890abcdef12345678",
    });
    expect(noEmail.email).toBeNull();
    expect(noEmail.wallets.map((w) => w.address)).toEqual([
      "0x1234567890abcdef1234567890abcdef12345678",
      null,
    ]);

    // Whitespace is absence: a stored " " must not render as a blank line.
    const blank = accountMenuIdentity({
      did: ME,
      email: "  ",
      walletAddress: " ",
      solanaWalletAddress: " ",
    });
    expect(blank.name).toBe("cmqz…ngsc");
    expect(blank.email).toBeNull();
    expect(blank.wallets.map((w) => w.address)).toEqual([null, null]);
  });

  it("falls back to the email's local part before the DID", () => {
    // While `/users/self` is loading there is no row to read, and the local
    // part is the name the player knows themselves by. The shortened DID stays
    // the last resort.
    expect(
      accountMenuIdentity({ did: ME, email: "player@league.fun" }).name,
    ).toBe("player");
    expect(accountMenuIdentity({ did: ME }).name).toBe("cmqz…ngsc");
    expect(accountMenuIdentity({}).name).toBe("Player");
  });

  it("prefers the email to a DID-artifact username, but never to a real one", () => {
    // Production holds rows whose `username` is a raw DID. `displayIdentity`
    // reports that case as source "did", and this is the one place the answer
    // is overridden, because here there is something better to say.
    expect(
      accountMenuIdentity({
        user: { username: ME, x_handle: null },
        did: ME,
        email: "player@league.fun",
      }).name,
    ).toBe("player");

    expect(
      accountMenuIdentity({
        user: { username: "player_one", x_handle: null },
        did: ME,
        email: "someone.else@league.fun",
      }).name,
    ).toBe("player_one");
  });
});
