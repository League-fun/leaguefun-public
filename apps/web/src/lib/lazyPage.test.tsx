import { cleanup, render, screen } from "@testing-library/react";
import { Component, type ReactNode, Suspense } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { lazyPage } from "./lazyPage";
import { recoverFromStaleChunk } from "./staleBuild";

vi.mock("./staleBuild", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./staleBuild")>()),
  recoverFromStaleChunk: vi.fn(() => true),
}));

const staleError = () =>
  new TypeError(
    "Failed to fetch dynamically imported module: https://league.fun/assets/LeagueDetailPage-EIVNwg2r.js",
  );

function Page() {
  return <p>league detail</p>;
}

afterEach(() => {
  cleanup();
  vi.mocked(recoverFromStaleChunk).mockClear();
  vi.mocked(recoverFromStaleChunk).mockReturnValue(true);
});

/**
 * The behaviour that keeps one dead page chunk from replacing the whole app
 * with the crash screen.
 */
describe("lazyPage", () => {
  it("renders the page when the chunk loads", async () => {
    const Lazy = lazyPage(() => Promise.resolve({ default: Page }));
    render(
      <Suspense fallback={<p>loading</p>}>
        <Lazy />
      </Suspense>,
    );
    expect(await screen.findByText("league detail")).toBeTruthy();
  });

  it("retries once, because a dropped connection is commoner than a deploy", async () => {
    const load = vi
      .fn()
      .mockRejectedValueOnce(staleError())
      .mockResolvedValueOnce({ default: Page });

    const Lazy = lazyPage(load);
    render(
      <Suspense fallback={<p>loading</p>}>
        <Lazy />
      </Suspense>,
    );

    expect(await screen.findByText("league detail")).toBeTruthy();
    expect(load).toHaveBeenCalledTimes(2);
    expect(recoverFromStaleChunk).not.toHaveBeenCalled();
  });

  it("recovers onto the newest build when the chunk is really gone", async () => {
    const load = vi.fn().mockRejectedValue(staleError());
    const Lazy = lazyPage(load);
    render(
      <Suspense fallback={<p>loading</p>}>
        <Lazy />
      </Suspense>,
    );

    await vi.waitFor(() => expect(recoverFromStaleChunk).toHaveBeenCalled());
    expect(load).toHaveBeenCalledTimes(2);
    // The reload is under way; the last frame stays as it was rather than
    // flashing the crash screen on the way out.
    expect(screen.getByText("loading")).toBeTruthy();
  });

  /**
   * A reload already happened and did not help, so the failure has to surface
   * instead of looping. What the user then sees is `AppErrorBoundary`'s job.
   */
  it("throws to the boundary when recovery has already been spent", async () => {
    vi.mocked(recoverFromStaleChunk).mockReturnValue(false);
    const error = staleError();
    const load = vi.fn().mockRejectedValue(error);

    expect(await renderAndCatch(load)).toBe(error);
    expect(load).toHaveBeenCalledTimes(2);
    expect(recoverFromStaleChunk).toHaveBeenCalledOnce();
  });

  it("never reloads for a real bug in the page module", async () => {
    const bug = new TypeError("coins.map is not a function");
    const load = vi.fn().mockRejectedValue(bug);

    expect(await renderAndCatch(load)).toBe(bug);
    // Rethrown on the first try: no retry, no reload, straight to Sentry.
    expect(load).toHaveBeenCalledTimes(1);
    expect(recoverFromStaleChunk).not.toHaveBeenCalled();
  });
});

/**
 * Render a failing page and return the error its boundary caught. A rejected
 * `lazy()` is only observable through a boundary, which is how it reaches the
 * user, so the assertions are made where the app makes them.
 */
async function renderAndCatch(
  load: () => Promise<{ default: typeof Page }>,
): Promise<unknown> {
  const caught: unknown[] = [];
  // React logs every caught render error, and the boundary working is not
  // noise worth printing.
  const quiet = vi.spyOn(console, "error").mockImplementation(() => {});
  const Lazy = lazyPage(load);

  render(
    <Catcher onError={(error) => caught.push(error)}>
      <Suspense fallback={<p>loading</p>}>
        <Lazy />
      </Suspense>
    </Catcher>,
  );

  await screen.findByText("caught");
  quiet.mockRestore();
  return caught[0];
}

class Catcher extends Component<
  { onError: (error: unknown) => void; children: ReactNode },
  { crashed: boolean }
> {
  state = { crashed: false };

  static getDerivedStateFromError() {
    return { crashed: true };
  }

  componentDidCatch(error: unknown) {
    this.props.onError(error);
  }

  render() {
    return this.state.crashed ? <p>caught</p> : this.props.children;
  }
}
