import { afterEach, describe, expect, it, vi } from "vitest";
import { ClaimError } from "./claim.ts";
import {
  BROADCAST_HOLD_MS,
  claimFlightKey,
  isClaimInFlight,
  resetClaimFlights,
  runGuardedClaim,
  subscribeClaimFlights,
} from "./claimFlight.ts";

/** A claim that settles when the test says so. */
function pendingClaim<T>() {
  let settle!: (value: T) => void;
  let fail!: (error: Error) => void;
  const promise = new Promise<T>((resolve, reject) => {
    settle = resolve;
    fail = reject;
  });
  return { run: () => promise, settle, fail };
}

describe("claimFlightKey", () => {
  it("lowercases an EVM wallet, so one wallet has one key", () => {
    expect(claimFlightKey("prize", "eip155:8453", "0xAbC")).toBe(
      claimFlightKey("prize", "eip155:8453", "0xabc"),
    );
  });

  it("keeps a Solana wallet's case, which is part of the address", () => {
    expect(claimFlightKey("referral", "solana:x", "AbC")).not.toBe(
      claimFlightKey("referral", "solana:x", "abc"),
    );
  });

  it("separates kinds and chains", () => {
    const prize = claimFlightKey("prize", "eip155:8453", "0xa");
    expect(claimFlightKey("referral", "eip155:8453", "0xa")).not.toBe(prize);
    expect(claimFlightKey("prize", "eip155:84532", "0xa")).not.toBe(prize);
  });
});

describe("runGuardedClaim", () => {
  it("refuses a second claim on a key in flight, before it runs", async () => {
    const key = claimFlightKey("prize", "eip155:1", "0xrefuse");
    const first = pendingClaim<string>();
    const running = runGuardedClaim(key, first.run);
    const second = vi.fn(async () => "second");

    const refused = await runGuardedClaim(key, second).catch((e) => e);
    expect(refused).toBeInstanceOf(ClaimError);
    expect((refused as ClaimError).kind).toBe("in_flight");
    expect((refused as ClaimError).step).toBe("preflight");
    // The second claim never ran, so it never preflighted or sent.
    expect(second).not.toHaveBeenCalled();

    first.settle("first");
    await expect(running).resolves.toBe("first");
  });

  it("releases the key when the claim succeeds", async () => {
    const key = claimFlightKey("prize", "eip155:1", "0xsucceed");
    const claim = pendingClaim<number>();
    const running = runGuardedClaim(key, claim.run);
    expect(isClaimInFlight(key)).toBe(true);

    claim.settle(1);
    await running;
    expect(isClaimInFlight(key)).toBe(false);
    await expect(runGuardedClaim(key, async () => 2)).resolves.toBe(2);
  });

  it("releases the key when the claim fails, so the player can retry", async () => {
    const key = claimFlightKey("prize", "eip155:1", "0xfail");
    const claim = pendingClaim<number>();
    const running = runGuardedClaim(key, claim.run);

    claim.fail(new Error("rejected"));
    await expect(running).rejects.toThrow("rejected");
    expect(isClaimInFlight(key)).toBe(false);
  });

  it("does not block a claim on another key", async () => {
    const busy = claimFlightKey("prize", "eip155:1", "0xbusy");
    const claim = pendingClaim<number>();
    const running = runGuardedClaim(busy, claim.run);

    const other = claimFlightKey("prize", "eip155:1", "0xother");
    await expect(runGuardedClaim(other, async () => 7)).resolves.toBe(7);

    claim.settle(0);
    await running;
  });

  it("tells subscribers when a claim starts and settles", async () => {
    const key = claimFlightKey("prize", "eip155:1", "0xnotify");
    const seen: boolean[] = [];
    const unsubscribe = subscribeClaimFlights(() =>
      seen.push(isClaimInFlight(key)),
    );
    const claim = pendingClaim<number>();
    const running = runGuardedClaim(key, claim.run);
    claim.settle(0);
    await running;
    unsubscribe();

    expect(seen).toEqual([true, false]);
  });
});

describe("runGuardedClaim — a failure that may have broadcast", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  async function failWith(key: string, error: ClaimError) {
    await runGuardedClaim(key, async () => {
      throw error;
    }).catch(() => {});
  }

  it("holds the key after the legacy claim's 'may still be confirming'", async () => {
    vi.useFakeTimers();
    const key = claimFlightKey("prize", "eip155:1", "0xconfirming");
    await failWith(
      key,
      new ClaimError("timeout", "verify", "may still be confirming", false),
    );
    expect(isClaimInFlight(key)).toBe(true);

    vi.advanceTimersByTime(BROADCAST_HOLD_MS - 1);
    expect(isClaimInFlight(key)).toBe(true);
    vi.advanceTimersByTime(1);
    expect(isClaimInFlight(key)).toBe(false);
  });

  it("holds the key after a claim card's send that may have broadcast, though it is retryable", async () => {
    // Any kind: an RPC error after the broadcast is "unknown", not "timeout".
    vi.useFakeTimers();
    const key = claimFlightKey("prize", "eip155:1", "0xcardtimeout");
    await failWith(
      key,
      new ClaimError("unknown", "send", "HTTP request failed", true, {
        mayHaveBroadcast: true,
      }),
    );
    expect(isClaimInFlight(key)).toBe(true);
    vi.advanceTimersByTime(BROADCAST_HOLD_MS);
    expect(isClaimInFlight(key)).toBe(false);
  });

  it("releases at once after a preflight refusal, which sent nothing", async () => {
    const key = claimFlightKey("prize", "eip155:1", "0xnothing");
    await failWith(
      key,
      new ClaimError("nothing_to_claim", "preflight", "zero", false),
    );
    expect(isClaimInFlight(key)).toBe(false);
  });

  it("releases at once after the player rejects the prompt", async () => {
    const key = claimFlightKey("prize", "eip155:1", "0xrejected");
    await failWith(key, new ClaimError("rejected", "send", "rejected", true));
    expect(isClaimInFlight(key)).toBe(false);
  });
});

describe("resetClaimFlights", () => {
  it("clears a held key and its timer", async () => {
    vi.useFakeTimers();
    const key = claimFlightKey("prize", "eip155:1", "0xreset");
    await runGuardedClaim(key, async () => {
      throw new ClaimError("timeout", "send", "timed out", true, {
        mayHaveBroadcast: true,
      });
    }).catch(() => {});
    expect(isClaimInFlight(key)).toBe(true);

    resetClaimFlights();
    expect(isClaimInFlight(key)).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
    vi.useRealTimers();
  });
});

describe("runGuardedClaim — a listener that throws", () => {
  it("still runs the claim and releases its key", async () => {
    const key = claimFlightKey("prize", "eip155:1", "0xbadlistener");
    const unsubscribe = subscribeClaimFlights(() => {
      throw new Error("listener failed");
    });
    await expect(runGuardedClaim(key, async () => "paid")).resolves.toBe(
      "paid",
    );
    unsubscribe();
    expect(isClaimInFlight(key)).toBe(false);
  });
});
