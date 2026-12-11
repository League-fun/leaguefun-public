import { describe, expect, it } from "vitest";
import { type CardPanelState, cardActions, cardOpenFor } from "./policy.ts";
import { CardError, type CardResult, type CardSession } from "./types.ts";

const session = {} as CardSession;
const base: CardPanelState = {
  result: undefined,
  error: null,
  hasAttempt: false,
  storageError: null,
  locksAvailable: true,
  chainSupported: true,
  enabled: true,
};
const result = (kind: "payable" | "pending" | "complete"): CardResult => ({
  kind,
  session,
});

describe("card panel actions", () => {
  it("offers a first purchase and nothing to discard", () => {
    expect(cardActions(base)).toEqual({
      start: true,
      check: false,
      startAnother: false,
      discard: false,
    });
  });
  it("offers the provider-confirmed reset after a final status", () => {
    const failed: CardResult = { kind: "failed", session, failureCode: null };
    expect(
      cardActions({ ...base, hasAttempt: true, result: failed }),
    ).toMatchObject({ start: false, startAnother: true, discard: false });
  });
  it("offers a discard where the provider cannot end the attempt", () => {
    const pending = { ...base, hasAttempt: true, result: result("pending") };
    expect(cardActions(pending)).toMatchObject({
      start: false,
      check: true,
      discard: true,
    });
    expect(
      cardActions({
        ...base,
        hasAttempt: true,
        error: new CardError("unsupported_customer"),
      }),
    ).toMatchObject({ start: false, check: true, discard: true });
    expect(
      cardActions({
        ...base,
        hasAttempt: true,
        error: new CardError("invalid_response"),
      }),
    ).toMatchObject({ start: true, discard: true });
  });
  it("discards a corrupt attempt but not storage it cannot reach", () => {
    expect(
      cardActions({ ...base, storageError: new CardError("corrupt_attempt") }),
    ).toEqual({
      start: false,
      check: false,
      startAnother: false,
      discard: true,
    });
    expect(
      cardActions({
        ...base,
        storageError: new CardError("storage_unavailable"),
      }),
    ).toMatchObject({ discard: false, start: false });
  });
  it("offers nothing that needs the cross-tab lock without it", () => {
    expect(
      cardActions({ ...base, hasAttempt: true, locksAvailable: false }),
    ).toEqual({
      start: false,
      check: false,
      startAnother: false,
      discard: false,
    });
  });
  it("keeps saved purchases readable when new purchases are off", () => {
    expect(
      cardActions({
        ...base,
        enabled: false,
        hasAttempt: true,
        result: result("complete"),
      }),
    ).toMatchObject({ check: true, startAnother: false, discard: true });
  });
});

describe("cardOpenFor", () => {
  const base = "0x2f8C1e4d6B3A9E0F7C5D2B1A8E6f4c3d0b9A7E51";
  const solana = "4uhcVJyU9pJkvQyS88uRDiswHXSCkY3zQawwpjk2NsNY";

  it("reads the switch of the wallet's own chain", () => {
    const config = { enabled: true, solana: false };
    expect(cardOpenFor(config, base)).toBe(true);
    expect(cardOpenFor(config, solana)).toBe(false);
    expect(cardOpenFor({ enabled: true, solana: true }, solana)).toBe(true);
    expect(cardOpenFor(undefined, base)).toBe(false);
  });
});
