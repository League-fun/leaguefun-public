import { ErrorState } from "@leaguefun/ui";
import { Component, type ErrorInfo, type ReactNode } from "react";
import { captureException } from "../lib/errorTracking";

interface Props {
  children: ReactNode;
}

interface State {
  hasError: boolean;
}

/**
 * Catches render-time exceptions anywhere below it and shows a recoverable
 * error state instead of React's blank white page.
 *
 * Hand-rolled rather than `@sentry/react`'s `ErrorBoundary`: that one would
 * pull the SDK into this module's import graph, and therefore onto the critical
 * path of first paint — which is precisely what `errorTracking.ts` exists to
 * avoid. This class reaches the SDK the same lazy way everything else does,
 * through `captureException`, so a build with no `VITE_SENTRY_DSN` renders this
 * boundary with zero Sentry bytes attached.
 *
 * Reporting is deliberately fire-and-forget: `captureException` is async
 * (it may still be fetching the chunk) and nothing about showing the user an
 * error should wait on, or be able to fail because of, error tracking.
 */
export class AppErrorBoundary extends Component<Props, State> {
  state: State = { hasError: false };

  static getDerivedStateFromError(): State {
    return { hasError: true };
  }

  componentDidCatch(error: Error, info: ErrorInfo): void {
    // The component stack is genuinely useful and carries no user data — it is
    // a list of component names. It still passes through the scrubber like
    // every other field.
    void captureException(
      Object.assign(error, { componentStack: info.componentStack }),
    );
  }

  private readonly handleRetry = (): void => {
    // A full reload rather than clearing `hasError`: a crashed admin render is
    // most often a bad cached query or a stale chunk after a deploy, and
    // re-mounting the same broken tree just crashes again.
    window.location.reload();
  };

  render(): ReactNode {
    if (this.state.hasError) {
      return (
        <div className="flex min-h-screen items-center justify-center p-6">
          <ErrorState
            message="Something went wrong in the admin panel."
            onRetry={this.handleRetry}
            retryLabel="Reload"
          />
        </div>
      );
    }
    return this.props.children;
  }
}
