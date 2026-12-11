import { ClaimError } from "@leaguefun/core";
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ClaimErrorNotice } from "./ClaimErrorNotice";

/**
 * The claim notice from the verdict side: a timeout that proves
 * pre-broadcast says nothing was sent beside a live retry, while a
 * possibly-broadcast one keeps the cautious line and the don't-resend badge.
 */

afterEach(() => {
  cleanup();
});

function renderNotice(error: ClaimError) {
  return render(
    <ClaimErrorNotice error={error} onRetry={vi.fn()} onDismiss={vi.fn()} />,
  );
}

describe("ClaimErrorNotice — timeout copy follows the verdict", () => {
  it("says nothing was sent, with a retry, after a warm-up timeout", () => {
    renderNotice(
      new ClaimError(
        "timeout",
        "send",
        "POST /api/v1/wallets/authenticate timed out",
        true,
      ),
    );

    expect(screen.getByText("Still confirming")).toBeTruthy();
    expect(screen.getByText(/Nothing was sent/)).toBeTruthy();
    expect(screen.getByRole("button", { name: "Try again" })).toBeTruthy();
  });

  it("offers no retry for a claim card's send that may have broadcast, though it is retryable", () => {
    // Core holds the wallet for minutes after such a send, so a retry now
    // would only answer "still confirming" (docs/DECISIONS.md, 2026-12-01).
    renderNotice(
      new ClaimError("timeout", "send", "blockhash expired", true, {
        mayHaveBroadcast: true,
      }),
    );

    expect(screen.queryByText(/Nothing was sent/)).toBeNull();
    expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
    expect(screen.getByText(/Don't resend/)).toBeTruthy();
  });

  it("keeps the cautious copy, without a retry, past a possible broadcast", () => {
    renderNotice(new ClaimError("timeout", "send", "wallet timed out", false));

    expect(screen.getByText("Still confirming")).toBeTruthy();
    expect(screen.getByText(/may already be on its way/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
  });
});

describe("ClaimErrorNotice — a card the chain already paid", () => {
  it("says the prize is paid, with no retry and no wait", () => {
    renderNotice(
      new ClaimError("already_paid", "preflight", "already paid", false),
    );

    expect(screen.getByText("Already claimed")).toBeTruthy();
    expect(screen.getByText(/Nothing was sent/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
    expect(screen.queryByText(/check back shortly/)).toBeNull();
  });
});
