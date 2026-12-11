import { leagueResultShareUrl } from "@leaguefun/core";
import { buttonClasses } from "@leaguefun/ui";
import {
  type MouseEvent,
  type PointerEvent,
  type ReactNode,
  useEffect,
  useRef,
  useState,
} from "react";
import { createPortal } from "react-dom";
import { useMediaQuery } from "../hooks/useMediaQuery";
import {
  burstConfetti,
  countUpValue,
  paintScratchFoil,
  SCRATCH_THRESHOLD,
  type ScratchFoil,
} from "../lib/celebration";

/**
 * The prize reveal's moment: a scratch foil over the amount, a count-up, a
 * confetti burst, and the post to share it (`docs/DECISIONS.md`,
 * 2026-12-01). The drawing is `lib/celebration.ts`; this file mounts it.
 *
 * Every piece has a plain path. Reduced motion skips the burst and the
 * count-up. The foil is decoration: the sheet's footer always offers a
 * "Reveal your prize" button, which a keyboard or a screen reader uses.
 */

const REDUCED_MOTION = "(prefers-reduced-motion: reduce)";

/**
 * A full-viewport confetti layer. Each new `burst` value fires once; 0 fires
 * nothing. It sits above the dialogs (z-60, with the toaster) and takes no
 * pointer events, so it never covers the claim button.
 */
export function ConfettiLayer({ burst }: { burst: number }) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const reduced = useMediaQuery(REDUCED_MOTION);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (burst === 0 || reduced || !canvas) return;
    return burstConfetti(canvas);
  }, [burst, reduced]);

  if (burst === 0 || reduced) return null;
  return createPortal(
    <div
      aria-hidden="true"
      data-testid="confetti"
      className="pointer-events-none fixed inset-0 z-60"
    >
      <canvas ref={canvasRef} className="h-full w-full" />
    </div>,
    document.body,
  );
}

/**
 * A silver foil over `children`. Scratching half of it away calls
 * `onUncover` once. The content under the foil is hidden from assistive
 * technology until then, because the foil hides it from sight.
 */
export function ScratchCard({
  children,
  onUncover,
}: {
  children: ReactNode;
  onUncover: () => void;
}) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const foilRef = useRef<ScratchFoil | null>(null);
  const strokes = useRef(0);
  const done = useRef(false);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    foilRef.current = paintScratchFoil(canvas, "SCRATCH TO REVEAL");
  }, []);

  const scratchAt = (event: PointerEvent<HTMLCanvasElement>) => {
    const foil = foilRef.current;
    if (!foil || done.current) return;
    const box = event.currentTarget.getBoundingClientRect();
    foil.scratch(event.clientX - box.left, event.clientY - box.top);
    // Measure every 6th move: a full read of the canvas per move is wasted.
    strokes.current += 1;
    if (strokes.current % 6 === 0 && foil.cleared() >= SCRATCH_THRESHOLD) {
      done.current = true;
      onUncover();
    }
  };

  return (
    <div className="relative">
      <div aria-hidden="true">{children}</div>
      <div
        aria-hidden="true"
        data-testid="scratch-foil"
        className="absolute inset-0"
      >
        <canvas
          ref={canvasRef}
          className="h-full w-full cursor-pointer touch-none rounded-md"
          onPointerDown={(event) => {
            event.currentTarget.setPointerCapture?.(event.pointerId);
            scratchAt(event);
          }}
          onPointerMove={(event) => {
            if (event.buttons === 0 && event.pointerType === "mouse") return;
            scratchAt(event);
          }}
          onPointerUp={() => foilRef.current?.lift()}
          onPointerCancel={() => foilRef.current?.lift()}
        />
      </div>
    </div>
  );
}

/**
 * `target` counted up from zero while `run` is true, in atomic USDC. With
 * reduced motion, or before `run`, it is `target` at once.
 */
const COUNT_UP_MS = 1100;

export function useCountUp(target: bigint, run: boolean) {
  const reduced = useMediaQuery(REDUCED_MOTION);
  const [value, setValue] = useState(target);

  useEffect(() => {
    if (!run || reduced) {
      setValue(target);
      return;
    }
    const start = performance.now();
    let frame = 0;
    const tick = (now: number) => {
      const progress = (now - start) / COUNT_UP_MS;
      setValue(countUpValue(target, progress));
      if (progress < 1) frame = requestAnimationFrame(tick);
    };
    setValue(0n);
    frame = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(frame);
  }, [target, run, reduced]);

  return value;
}

/**
 * "Share on X": X's compose page, filled in with the result and the league's
 * link. A link, so it opens in a new tab on the web. The mini app has no new
 * tab, so there the host opens it.
 */
export function ShareResultLink({
  leagueId,
  leagueName,
  rank,
  totalPlayers,
  prize,
  openInHost,
}: {
  leagueId: string;
  leagueName: string;
  rank: number;
  totalPlayers: number;
  prize: bigint | null;
  /** Set in the mini app, which has no new tab. */
  openInHost?: (url: string) => void;
}) {
  const href = leagueResultShareUrl({
    leagueName,
    rank,
    totalPlayers,
    prize,
    leagueUrl: `${window.location.origin}/leagues/${leagueId}`,
  });
  const onClick = (event: MouseEvent<HTMLAnchorElement>) => {
    if (!openInHost) return;
    event.preventDefault();
    openInHost(href);
  };
  return (
    <a
      href={href}
      target="_blank"
      rel="noreferrer noopener"
      onClick={onClick}
      className={buttonClasses({ variant: "outline" })}
    >
      Share on X
    </a>
  );
}
