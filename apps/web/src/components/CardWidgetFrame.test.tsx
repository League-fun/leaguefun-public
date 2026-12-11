import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CardWidgetUpdate } from "../lib/cardWidget";
import { REPLAY_BLOCK_SELECTOR } from "../lib/errorTracking";
import { CardWidgetFrame } from "./CardWidgetFrame";

const WIDGET = {
  clientSecret: "cos_test000001_secret_standin1",
  publishableKey: "pk_test_fixture",
};
const mock = vi.hoisted(() => ({
  load: vi.fn(),
  createSession: vi.fn(),
  mount: vi.fn(),
  listener: null as ((event: CardWidgetUpdate) => void) | null,
}));
vi.mock("../lib/cardWidget", () => ({ loadCardWidget: mock.load }));

beforeEach(() => {
  vi.clearAllMocks();
  mock.listener = null;
  const session = {
    addEventListener: (_: string, listener: (e: CardWidgetUpdate) => void) => {
      mock.listener = listener;
      return session;
    },
    mount: mock.mount,
  };
  mock.mount.mockReturnValue(session);
  mock.createSession.mockReturnValue(session);
  mock.load.mockResolvedValue(() => ({ createSession: mock.createSession }));
});
afterEach(cleanup);

function renderFrame() {
  const props = { onClose: vi.fn(), onSettled: vi.fn(), onFallback: vi.fn() };
  render(<CardWidgetFrame widget={WIDGET} {...props} />);
  return props;
}

const update = (status: string) =>
  mock.listener?.({ payload: { session: { status } } });

describe("the card payment widget", () => {
  it("mounts the widget with the session secret in the dark theme, hidden from replay", async () => {
    renderFrame();
    await vi.waitFor(() => expect(mock.mount).toHaveBeenCalled());
    expect(mock.createSession).toHaveBeenCalledWith({
      clientSecret: WIDGET.clientSecret,
      appearance: { theme: "dark" },
    });
    const target = screen.getByTestId("card-widget");
    expect(mock.mount.mock.calls[0]?.[0]).toBe(target);
    expect(target.matches(REPLAY_BLOCK_SELECTOR)).toBe(true);
  });

  it("always offers the hosted page and a way to close", async () => {
    const props = renderFrame();
    fireEvent.click(
      screen.getByRole("button", { name: "Open the payment page instead" }),
    );
    fireEvent.click(screen.getByRole("button", { name: "Close payment form" }));
    expect(props.onFallback).toHaveBeenCalledTimes(1);
    expect(props.onClose).toHaveBeenCalledTimes(1);
  });

  it("asks for the real result only when the widget reports a settled status", async () => {
    const props = renderFrame();
    await vi.waitFor(() => expect(mock.listener).not.toBeNull());
    update("requires_payment");
    expect(props.onSettled).not.toHaveBeenCalled();
    update("fulfillment_processing");
    expect(props.onSettled).toHaveBeenCalledTimes(1);
  });

  it("says the form failed when the provider script cannot load", async () => {
    mock.load.mockRejectedValue(new Error("blocked"));
    renderFrame();
    expect((await screen.findByRole("alert")).textContent).toMatch(
      /could not load/,
    );
    expect(mock.mount).not.toHaveBeenCalled();
  });
});
