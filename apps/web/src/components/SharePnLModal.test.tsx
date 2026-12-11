import type { SharePnLCard } from "@leaguefun/core";
import { ToastProvider } from "@leaguefun/ui";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SharePnLModal } from "./SharePnLModal";

/**
 * The modal from the outside: it waits for the canvas to actually finish
 * painting before offering Save/Share, downloads what it painted, prefers
 * the Web Share API when the platform offers one, and never crashes the page
 * over a failed render or a failed export.
 *
 * `../lib/pnlCard` is mocked at the boundary — the same pattern
 * `BuyProModal.test.tsx` uses for `../lib/chain`: the canvas 2D context and
 * image decoding it needs don't exist in jsdom, so the render itself is
 * covered by `pnlCard.test.ts`'s pure-helper tests instead.
 */

const pnlCardMock = vi.hoisted(() => ({
  render: vi.fn((..._args: unknown[]) => Promise.resolve()),
  blob: vi.fn((..._args: unknown[]) =>
    Promise.resolve(new Blob(["x"], { type: "image/png" })),
  ),
}));

vi.mock("../lib/pnlCard", () => ({
  PNL_CARD_WIDTH: 600,
  PNL_CARD_HEIGHT: 400,
  renderSharePnlCard: pnlCardMock.render,
  canvasToPngBlob: pnlCardMock.blob,
}));

function card(overrides: Partial<SharePnLCard> = {}): SharePnLCard {
  return {
    leagueName: "Degen Summer '26 - #7",
    endedIso: "2026-08-09T00:00:00Z",
    players: 8,
    rank: 2,
    teamCoinIds: ["bitcoin", "ethereum"],
    teamShortCoinIds: [],
    pointsEarned: 7.5,
    totalPrizeAtomic: 120_000_000n,
    roiPercent: 2400,
    tier: "good",
    ...overrides,
  };
}

function renderModal(props: Partial<Parameters<typeof SharePnLModal>[0]> = {}) {
  return render(
    <ToastProvider>
      <SharePnLModal open onClose={() => {}} card={card()} {...props} />
    </ToastProvider>,
  );
}

// Saved/restored explicitly: these are plain property assignments on the
// real `URL` constructor, not `vi.stubGlobal`, so `vi.unstubAllGlobals()`
// below does not revert them — a leaked mock would silently spill into
// whichever test file runs next.
let originalCreateObjectURL: typeof URL.createObjectURL;
let originalRevokeObjectURL: typeof URL.revokeObjectURL;

beforeEach(() => {
  pnlCardMock.render.mockReset().mockResolvedValue(undefined);
  pnlCardMock.blob
    .mockReset()
    .mockResolvedValue(new Blob(["x"], { type: "image/png" }));
  // jsdom doesn't implement the Blob URL pair; stub them directly rather than
  // replacing the whole `URL` global (parsing elsewhere still needs it).
  originalCreateObjectURL = URL.createObjectURL;
  originalRevokeObjectURL = URL.revokeObjectURL;
  URL.createObjectURL = vi.fn(() => "blob:mock");
  URL.revokeObjectURL = vi.fn();
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  URL.createObjectURL = originalCreateObjectURL;
  URL.revokeObjectURL = originalRevokeObjectURL;
  Reflect.deleteProperty(navigator, "share");
  Reflect.deleteProperty(navigator, "canShare");
});

describe("SharePnLModal", () => {
  it("renders nothing when closed or without a card", () => {
    const { rerender } = render(
      <ToastProvider>
        <SharePnLModal open={false} onClose={() => {}} card={card()} />
      </ToastProvider>,
    );
    expect(screen.queryByRole("dialog")).toBeNull();

    rerender(
      <ToastProvider>
        <SharePnLModal open onClose={() => {}} card={null} />
      </ToastProvider>,
    );
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("keeps the actions disabled until the canvas actually finishes painting", async () => {
    let resolveRender: () => void = () => {};
    pnlCardMock.render.mockReturnValue(
      new Promise<void>((resolve) => {
        resolveRender = resolve;
      }),
    );
    renderModal();

    const save = screen.getByRole("button", { name: "Save image" });
    const share = screen.getByRole("button", { name: "Share" });
    expect((save as HTMLButtonElement).disabled).toBe(true);
    expect((share as HTMLButtonElement).disabled).toBe(true);

    resolveRender();
    await waitFor(() => {
      expect((save as HTMLButtonElement).disabled).toBe(false);
      expect((share as HTMLButtonElement).disabled).toBe(false);
    });
  });

  it("downloads the exported PNG on Save", async () => {
    renderModal();

    fireEvent.click(await screen.findByRole("button", { name: "Save image" }));

    await waitFor(() => {
      expect(pnlCardMock.blob).toHaveBeenCalledTimes(1);
      expect(URL.createObjectURL).toHaveBeenCalledTimes(1);
    });
    expect(await screen.findByText("Image downloaded.")).toBeTruthy();
  });

  it("shares the file through the Web Share API when the platform offers one", async () => {
    const share = vi.fn((_data: { files: File[] }) => Promise.resolve());
    Object.defineProperty(navigator, "share", {
      value: share,
      configurable: true,
    });
    Object.defineProperty(navigator, "canShare", {
      value: () => true,
      configurable: true,
    });
    renderModal();

    fireEvent.click(await screen.findByRole("button", { name: "Share" }));

    await waitFor(() => expect(share).toHaveBeenCalledTimes(1));
    const call = share.mock.calls[0]?.[0];
    expect(call?.files[0]?.name).toBe("leaguefun-pnl-degen-summer-26-7.png");
    // The Web Share path never falls back to a same-tab download.
    expect(URL.createObjectURL).not.toHaveBeenCalled();
  });

  it("falls back to a download when the platform has no share sheet", async () => {
    renderModal();

    fireEvent.click(await screen.findByRole("button", { name: "Share" }));

    await waitFor(() => expect(URL.createObjectURL).toHaveBeenCalledTimes(1));
    expect(
      await screen.findByText(
        "Sharing isn't supported here — downloaded instead.",
      ),
    ).toBeTruthy();
  });

  it("surfaces a render failure instead of crashing", async () => {
    pnlCardMock.render.mockReturnValue(
      Promise.reject(new Error("no 2d context")),
    );
    renderModal();

    expect(
      await screen.findByText(
        "Couldn't build the share card. Close and try again.",
      ),
    ).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Save image" })).toBeNull();
  });
});
