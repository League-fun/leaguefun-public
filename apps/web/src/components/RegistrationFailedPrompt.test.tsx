import { ToastProvider } from "@leaguefun/ui";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from "@testing-library/react";
import { StrictMode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { registrationStatus } from "../lib/registrationStatus";
import { RegistrationFailedPrompt } from "./RegistrationFailedPrompt";

const ME = "did:privy:me";
const OTHER = "did:privy:other";

const auth = vi.hoisted(() => ({ did: "did:privy:me" as string | null }));
vi.mock("../host/AuthProvider", () => ({ useAuth: () => auth }));

const reload = vi.hoisted(() => vi.fn(() => Promise.resolve()));
vi.mock("../lib/staleBuild", () => ({ reloadOntoLatestBuild: reload }));

const tree = () => (
  <StrictMode>
    <ToastProvider>
      <RegistrationFailedPrompt />
    </ToastProvider>
  </StrictMode>
);

/** Renders the prompt, and returns a way to switch the signed-in DID. */
function renderPrompt() {
  const view = render(tree());
  return (did: string | null) => {
    auth.did = did;
    view.rerender(tree());
  };
}

const MESSAGE = "We couldn't finish setting up your account.";
const toasts = () => screen.queryAllByText(MESSAGE).length;

describe("RegistrationFailedPrompt", () => {
  afterEach(() => {
    cleanup();
    registrationStatus.clear(ME);
    registrationStatus.clear(OTHER);
    auth.did = ME;
    reload.mockClear();
  });

  it("shows nothing while registration has not failed", () => {
    renderPrompt();
    expect(toasts()).toBe(0);
  });

  it("offers one reload when the signed-in DID runs out of retries", () => {
    renderPrompt();
    act(() => registrationStatus.markFailed(ME));

    expect(toasts()).toBe(1);
    // An error toast, so a screen reader announces it at once.
    expect(screen.getByRole("alert").textContent).toContain(MESSAGE);
    fireEvent.click(screen.getByRole("button", { name: "Reload" }));
    expect(reload).toHaveBeenCalledOnce();
  });

  it("stays quiet when another DID failed", () => {
    renderPrompt();
    act(() => registrationStatus.markFailed(OTHER));
    expect(toasts()).toBe(0);
  });

  it("takes the toast down once a later run creates the account", () => {
    renderPrompt();
    act(() => registrationStatus.markFailed(ME));
    act(() => registrationStatus.clear(ME));
    expect(toasts()).toBe(0);
  });

  it("takes the toast down when the player signs out or switches accounts", () => {
    const switchTo = renderPrompt();
    act(() => registrationStatus.markFailed(ME));

    switchTo(null);
    expect(toasts()).toBe(0);

    switchTo(OTHER);
    expect(toasts()).toBe(0);

    // Back as the failed player. In the app the bridge then starts a run,
    // which clears the failure; this test has no bridge, so the failure stays.
    switchTo(ME);
    expect(toasts()).toBe(1);
  });

  it("shows again for a second failure after the first toast was dismissed", () => {
    renderPrompt();
    act(() => registrationStatus.markFailed(ME));
    fireEvent.click(screen.getByRole("button", { name: /dismiss/i }));
    expect(toasts()).toBe(0);

    act(() => registrationStatus.markFailed(ME));
    expect(toasts()).toBe(1);
  });
});
