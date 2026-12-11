import type { ReactNode } from "react";
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { cx } from "./cx";
import { glassSurface } from "./glass";

/**
 * Toast — transient status messages. State is a list, an id counter and a
 * timer per toast, kept here rather than in a store the whole app knows about.
 *
 * The region is `aria-live`, so a message is announced without stealing focus:
 * `assertive` for an error the user must know about now, `polite` otherwise,
 * which does not interrupt a screen reader mid-sentence.
 *
 * A toast with an action never auto-dismisses — a countdown the user cannot
 * see is a trap when there is something to click. The PWA update prompt relies
 * on this.
 */

export type ToastTone = "info" | "success" | "error";

export interface ToastOptions {
  message: string;
  tone?: ToastTone;
  /** Milliseconds. Ignored when `action` is set. 0 also means "never". */
  duration?: number;
  /** A single call to action, e.g. "Reload" on the update prompt. */
  action?: { label: string; onClick: () => void };
}

interface ToastRecord extends ToastOptions {
  id: number;
}

interface ToastContextValue {
  /** Show a toast. Returns its id so the caller can dismiss it early. */
  toast: (options: ToastOptions) => number;
  dismiss: (id: number) => void;
}

const ToastContext = createContext<ToastContextValue | null>(null);

const DEFAULT_DURATION_MS = 5_000;

export function ToastProvider({ children }: { children: ReactNode }) {
  const [toasts, setToasts] = useState<ToastRecord[]>([]);
  const nextId = useRef(1);
  const timers = useRef(new Map<number, ReturnType<typeof setTimeout>>());

  const dismiss = useCallback((id: number) => {
    const timer = timers.current.get(id);
    if (timer) {
      clearTimeout(timer);
      timers.current.delete(id);
    }
    setToasts((current) => current.filter((item) => item.id !== id));
  }, []);

  const toast = useCallback(
    (options: ToastOptions): number => {
      const id = nextId.current++;
      setToasts((current) => [...current, { ...options, id }]);

      // An actionable toast waits for the user. Everything else expires.
      const duration = options.action
        ? 0
        : (options.duration ?? DEFAULT_DURATION_MS);
      if (duration > 0) {
        timers.current.set(
          id,
          setTimeout(() => dismiss(id), duration),
        );
      }
      return id;
    },
    [dismiss],
  );

  // Clear pending timers on unmount so a late fire cannot setState on a dead
  // tree. DOM lifecycle, which invariant 4 permits.
  const timersRef = timers.current;
  useEffect(
    () => () => {
      for (const timer of timersRef.values()) clearTimeout(timer);
      timersRef.clear();
    },
    [timersRef],
  );

  const value = useMemo(() => ({ toast, dismiss }), [toast, dismiss]);

  return (
    <ToastContext.Provider value={value}>
      {children}
      <Toaster toasts={toasts} onDismiss={dismiss} />
    </ToastContext.Provider>
  );
}

export function useToast(): ToastContextValue {
  const context = useContext(ToastContext);
  if (!context) {
    throw new Error("useToast must be used inside a <ToastProvider>");
  }
  return context;
}

/*
 * Figma's Toast section (652:464) holds one specimen: a solid accent-green
 * card, radius 20, 20px padding all round. That is the success tone, and its
 * geometry is why the shared container is `rounded-lg p-5`.
 *
 * Info and error keep the dark-surface treatment because the file has no
 * specimen for them. Pull 652:464's siblings to settle whether the green card
 * is the universal toast or the success variant of three.
 */
const toneClasses: Record<ToastTone, string> = {
  info: cx("border-line text-text", glassSurface.shell),
  success: "border-accent bg-accent text-text-inverse",
  error: cx("border-danger/50 text-text", glassSurface.shell),
};

const toneIconClasses: Record<ToastTone, string> = {
  info: "text-text-muted",
  success: "text-text-inverse",
  error: "text-danger",
};

/** The action and dismiss controls have to invert on the solid green card. */
const toneActionClasses: Record<ToastTone, string> = {
  info: "text-accent hover:text-accent-bright",
  success: "text-text-inverse hover:text-text-inverse/70",
  error: "text-accent hover:text-accent-bright",
};

const toneDismissClasses: Record<ToastTone, string> = {
  info: "text-text-muted hover:text-text",
  success: "text-text-inverse/70 hover:text-text-inverse",
  error: "text-text-muted hover:text-text",
};

export interface ToasterProps {
  toasts: readonly ToastRecord[];
  onDismiss: (id: number) => void;
}

/**
 * The rendered stack. Exported so it can be tested and rendered in a design
 * page without standing up a provider. Positioned above the mobile tab bar,
 * because a toast that covers the navigation blocks the app.
 */
export function Toaster({ toasts, onDismiss }: ToasterProps) {
  return (
    <div
      className={cx(
        "pointer-events-none fixed inset-x-0 z-60 flex flex-col items-center gap-2 px-4",
        "bottom-[calc(var(--lf-tabbar-height,4rem)+var(--lf-safe-bottom)+0.75rem)]",
        "sm:bottom-6 sm:items-end sm:px-6",
      )}
    >
      {toasts.map((item) => {
        const tone = item.tone ?? "info";
        return (
          <div
            key={item.id}
            role={tone === "error" ? "alert" : "status"}
            aria-live={tone === "error" ? "assertive" : "polite"}
            className={cx(
              "pointer-events-auto flex w-full max-w-sm animate-(--lf-anim-sheet-up) items-start gap-3 rounded-lg border p-5 shadow-glow",
              toneClasses[tone],
            )}
          >
            <ToastIcon tone={tone} />
            <p className="min-w-0 flex-1 text-sm">{item.message}</p>
            {item.action ? (
              <button
                type="button"
                onClick={() => {
                  item.action?.onClick();
                  onDismiss(item.id);
                }}
                className={cx(
                  "shrink-0 rounded-sm px-2 py-1 text-sm font-semibold focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent",
                  toneActionClasses[tone],
                )}
              >
                {item.action.label}
              </button>
            ) : null}
            <button
              type="button"
              onClick={() => onDismiss(item.id)}
              aria-label="Dismiss"
              className={cx(
                "-my-1 -mr-1 inline-flex size-11 shrink-0 items-center justify-center rounded-sm focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent",
                toneDismissClasses[tone],
              )}
            >
              <svg
                aria-hidden="true"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="2"
                strokeLinecap="round"
                className="size-4"
              >
                <path d="M18 6 6 18M6 6l12 12" />
              </svg>
            </button>
          </div>
        );
      })}
    </div>
  );
}

function ToastIcon({ tone }: { tone: ToastTone }) {
  return (
    <svg
      aria-hidden="true"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      className={cx("mt-0.5 size-4 shrink-0", toneIconClasses[tone])}
    >
      {tone === "success" ? (
        <path d="M20 6 9 17l-5-5" />
      ) : (
        <>
          <circle cx="12" cy="12" r="10" />
          <path d="M12 8v4M12 16h.01" />
        </>
      )}
    </svg>
  );
}
