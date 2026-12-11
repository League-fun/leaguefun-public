import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { captureException } from "../lib/errorTracking";
import {
  forceReloadOntoLatestBuild,
  recoverFromStaleChunk,
  reloadOntoLatestBuild,
} from "../lib/staleBuild";
import { AppErrorBoundary } from "./AppErrorBoundary";

vi.mock("../lib/errorTracking", () => ({
  captureException: vi.fn(() => Promise.resolve()),
}));

vi.mock("../lib/staleBuild", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../lib/staleBuild")>()),
  recoverFromStaleChunk: vi.fn(() => true),
  reloadOntoLatestBuild: vi.fn(() => Promise.resolve()),
  forceReloadOntoLatestBuild: vi.fn(() => Promise.resolve()),
}));

function Boom({ error }: { error: Error }): never {
  throw error;
}

const staleError = new TypeError(
  "Failed to fetch dynamically imported module: https://league.fun/assets/LeagueDetailPage-EIVNwg2r.js",
);

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

/**
 * React logs a caught render error to console.error; the boundary is doing its
 * job, so the noise is not a signal.
 */
function renderCrash(error: Error) {
  const quiet = vi.spyOn(console, "error").mockImplementation(() => {});
  render(
    <AppErrorBoundary>
      <Boom error={error} />
    </AppErrorBoundary>,
  );
  quiet.mockRestore();
}

describe("AppErrorBoundary", () => {
  it("shows the recoverable error state instead of a blank page", () => {
    renderCrash(new TypeError("coins.map is not a function"));

    expect(
      screen.getByText(/Something went wrong\./, { exact: false }),
    ).toBeTruthy();
    expect(captureException).toHaveBeenCalledOnce();
  });

  /**
   * A rejected `import()` for a chunk the deploy renamed reaches this boundary
   * looking like a crash. It is not one, and both of the boundary's crash
   * responses are wrong for it.
   */
  it("treats a stale-build chunk failure as a deploy, not a bug", () => {
    renderCrash(staleError);

    expect(
      screen.getByText(/A new version of League\.fun was released\./, {
        exact: false,
      }),
    ).toBeTruthy();
    // One Sentry event per open tab per deploy is not a bug report.
    expect(captureException).not.toHaveBeenCalled();
    // Recovery is automatic: no user should read an error to get the app back.
    expect(recoverFromStaleChunk).toHaveBeenCalledOnce();
  });

  /**
   * Under `skipWaiting: false` a plain `location.reload()` is served the stale
   * shell by the still-waiting worker, pointing at the same dead chunk.
   */
  it("reloads onto the latest build rather than reloading in place", () => {
    renderCrash(new TypeError("coins.map is not a function"));

    fireEvent.click(screen.getByRole("button", { name: "Reload" }));
    expect(reloadOntoLatestBuild).toHaveBeenCalledOnce();
    // The heavy one is for the failure that has already survived a reload.
    expect(forceReloadOntoLatestBuild).not.toHaveBeenCalled();
  });

  /**
   * The stale-build screen only appears once both automatic attempts are
   * spent, so its button must be the force reload, which takes the service
   * worker out of the loop.
   */
  it("force-reloads from the stale-build screen, where a reload has already failed", () => {
    renderCrash(staleError);

    fireEvent.click(screen.getByRole("button", { name: "Reload" }));
    expect(forceReloadOntoLatestBuild).toHaveBeenCalledOnce();
    expect(reloadOntoLatestBuild).not.toHaveBeenCalled();
  });

  it("renders its children untouched when nothing throws", () => {
    render(
      <AppErrorBoundary>
        <p>the app</p>
      </AppErrorBoundary>,
    );
    expect(screen.getByText("the app")).toBeTruthy();
    expect(captureException).not.toHaveBeenCalled();
  });
});
