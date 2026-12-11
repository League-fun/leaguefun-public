import { ErrorState } from "@leaguefun/ui";
import { Component, type ErrorInfo, type ReactNode } from "react";
import { captureException } from "../lib/errorTracking";
import {
  forceReloadOntoLatestBuild,
  isStaleChunkError,
  recoverFromStaleChunk,
  reloadOntoLatestBuild,
} from "../lib/staleBuild";

interface Props {
  children: ReactNode;
}

interface State {
  hasError: boolean;
  /** The deploy moved out from under this tab — not a bug in the app. */
  staleBuild: boolean;
}

/**
 * Catches render-time exceptions below it and shows a recoverable error state
 * instead of React's blank page.
 *
 * Hand-rolled rather than `@sentry/react`'s `ErrorBoundary`, which would pull
 * the SDK into this module's import graph and onto the first-paint critical
 * path. It reaches the SDK lazily through `captureException`, fire-and-forget:
 * showing the user an error must not wait on error tracking or fail with it.
 *
 * A stale-chunk crash is not a bug and gets different treatment. A dynamic
 * import that fails because the deploy renamed its chunk throws a `TypeError`
 * during render, but reporting it fills Sentry with one event per open tab per
 * deploy, and `location.reload()` re-serves the stale shell pointing at the
 * same dead chunk (`lib/staleBuild.ts`). So it gets its own copy, no Sentry
 * event, and two automatic recovery attempts. The screen only appears once
 * both are spent, which is why its button is the FORCE reload — a third plain
 * reload would fail the same way.
 */
export class AppErrorBoundary extends Component<Props, State> {
  state: State = { hasError: false, staleBuild: false };

  static getDerivedStateFromError(error: unknown): State {
    return { hasError: true, staleBuild: isStaleChunkError(error) };
  }

  componentDidCatch(error: Error, info: ErrorInfo): void {
    if (isStaleChunkError(error)) {
      // `recoverFromStaleChunk` refuses when a reload has just been spent, and
      // then this screen is what the user sees.
      recoverFromStaleChunk();
      return;
    }
    // The component stack is a list of component names, no user data, and it
    // still passes through the scrubber like every other field.
    void captureException(
      Object.assign(error, { componentStack: info.componentStack }),
    );
  }

  private readonly handleRetry = (): void => {
    // A full reload rather than clearing `hasError`: a crashed render is
    // usually a bad cached query or a stale chunk, and re-mounting the same
    // tree crashes again. Through `lib/staleBuild.ts` rather than
    // `location.reload()`, so a service worker cannot serve the broken shell
    // straight back.
    void (this.state.staleBuild
      ? forceReloadOntoLatestBuild()
      : reloadOntoLatestBuild());
  };

  render(): ReactNode {
    if (this.state.hasError) {
      return (
        <div className="flex min-h-screen items-center justify-center p-6">
          <ErrorState
            message={
              this.state.staleBuild
                ? "A new version of League.fun was released. Reload to continue — your funds and leagues are safe on-chain."
                : "Something went wrong. Your funds and leagues are safe on-chain."
            }
            onRetry={this.handleRetry}
            retryLabel="Reload"
          />
        </div>
      );
    }
    return this.props.children;
  }
}
