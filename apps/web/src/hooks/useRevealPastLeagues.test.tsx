import {
  QueryClient,
  QueryClientProvider,
  useQuery,
} from "@tanstack/react-query";
import { act, cleanup, render, waitFor } from "@testing-library/react";
import { MemoryRouter, useLocation } from "react-router";
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  type MockInstance,
  vi,
} from "vitest";
import { PAST_LEAGUES_ID } from "../lib/leagueOrigin";
import { useRevealPastLeagues } from "./useRevealPastLeagues";

// jsdom has no layout, so it has no scrollIntoView either.
const hadScrollIntoView = "scrollIntoView" in Element.prototype;

describe("useRevealPastLeagues", () => {
  let scrollIntoView: MockInstance<(arg?: unknown) => void>;
  let scrollTo: ReturnType<typeof vi.fn>;
  const seen = { hash: "" };

  beforeEach(() => {
    if (!hadScrollIntoView) Element.prototype.scrollIntoView = () => {};
    scrollIntoView = vi
      .spyOn(Element.prototype, "scrollIntoView")
      .mockImplementation(() => {});
    scrollTo = vi.fn();
    vi.stubGlobal("scrollTo", scrollTo);
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    if (!hadScrollIntoView) {
      delete (Element.prototype as Partial<Element>).scrollIntoView;
    }
  });

  /** A section above the target, still loading. */
  function Slow({ result }: { result: Promise<string> }) {
    useQuery({ queryKey: ["slow"], queryFn: () => result });
    return null;
  }

  function Page({
    settled,
    withSection = true,
    slow,
  }: {
    settled: boolean;
    withSection?: boolean;
    slow?: Promise<string>;
  }) {
    useRevealPastLeagues(settled);
    seen.hash = useLocation().hash;
    return (
      <>
        {slow ? <Slow result={slow} /> : null}
        {withSection ? <section id={PAST_LEAGUES_ID} /> : null}
      </>
    );
  }

  function renderPage(
    entry: string,
    props: Parameters<typeof Page>[0] = { settled: true },
  ) {
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const tree = (next: Parameters<typeof Page>[0]) => (
      <QueryClientProvider client={queryClient}>
        <MemoryRouter initialEntries={[entry]}>
          <Page {...next} />
        </MemoryRouter>
      </QueryClientProvider>
    );
    const view = render(tree(props));
    return {
      rerender: (next: Parameters<typeof Page>[0]) => view.rerender(tree(next)),
    };
  }

  it("scrolls to the section and drops the fragment", () => {
    renderPage("/profile#past-leagues");

    expect(scrollIntoView).toHaveBeenCalledTimes(1);
    expect(scrollIntoView.mock.contexts[0]).toBe(
      document.getElementById(PAST_LEAGUES_ID),
    );
    expect(seen.hash).toBe("");
  });

  it("waits until the sections above stop fetching", async () => {
    let resolve: (value: string) => void = () => {};
    const slow = new Promise<string>((r) => {
      resolve = r;
    });
    // The slow query mounts in the same commit as the hook, so the rendered
    // fetch count is still 0 when the effect first runs.
    renderPage("/profile#past-leagues", { settled: true, slow });
    expect(scrollIntoView).not.toHaveBeenCalled();

    await act(async () => resolve("done"));

    await waitFor(() => expect(scrollIntoView).toHaveBeenCalledTimes(1));
  });

  it("waits for the profile", () => {
    const { rerender } = renderPage("/profile#past-leagues", {
      settled: false,
    });
    expect(scrollIntoView).not.toHaveBeenCalled();

    rerender({ settled: true });

    expect(scrollIntoView).toHaveBeenCalledTimes(1);
  });

  it("scrolls to the top when the profile failed and the section is absent", () => {
    renderPage("/profile#past-leagues", { settled: true, withSection: false });

    expect(scrollIntoView).not.toHaveBeenCalled();
    expect(scrollTo).toHaveBeenCalledWith(0, 0);
  });

  it("stays put without the fragment", () => {
    renderPage("/profile");

    expect(scrollIntoView).not.toHaveBeenCalled();
    expect(scrollTo).not.toHaveBeenCalled();
  });
});
