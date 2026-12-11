import { act } from "@testing-library/react";
import { vi } from "vitest";

/**
 * A controllable `window.matchMedia`.
 *
 * jsdom ships one, but it answers `false` to everything and never changes, so a
 * test can neither describe a desktop viewport nor resize one. One stub for
 * every suite that branches on a breakpoint (invariant 6).
 *
 * Call `vi.unstubAllGlobals()` in `afterEach`.
 */

interface FakeQueryList {
  matches: boolean;
  addEventListener: (type: string, listener: () => void) => void;
  removeEventListener: (type: string, listener: () => void) => void;
}

export interface MatchMediaStub {
  /** The mock itself, for asserting which query was asked. */
  matchMedia: ReturnType<typeof vi.fn>;
  /** Live listener set, so a suite can prove it unsubscribes. */
  listeners: Set<() => void>;
  /** Cross the breakpoint, and let React react to it. */
  resize(matches: boolean): void;
}

export function stubMatchMedia(initial: boolean): MatchMediaStub {
  const listeners = new Set<() => void>();
  const list: FakeQueryList = {
    matches: initial,
    addEventListener: (_type, listener) => {
      listeners.add(listener);
    },
    removeEventListener: (_type, listener) => {
      listeners.delete(listener);
    },
  };

  const matchMedia = vi.fn(() => list);
  vi.stubGlobal("matchMedia", matchMedia);

  return {
    matchMedia,
    listeners,
    resize(matches: boolean) {
      list.matches = matches;
      act(() => {
        for (const listener of listeners) listener();
      });
    },
  };
}
