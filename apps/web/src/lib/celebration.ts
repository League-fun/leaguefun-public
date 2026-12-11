import { color, rank } from "@leaguefun/tokens";

/**
 * The drawing behind the prize reveal: the confetti burst and the scratch
 * foil. Both are canvas, because invariant 3 bans `style={{}}` and a CSS
 * particle needs a per-particle position. The colors come from
 * `@leaguefun/tokens`, as `lib/pnlCard.ts` does.
 *
 * Plain functions over a canvas, so the components only mount and unmount
 * them. jsdom has no 2D context: each function returns early without one.
 */

const CONFETTI_COLORS = [
  color.accent,
  color.accentBright,
  color.brand,
  color.violet,
  color.warn,
  rank.master.solid,
] as const;

interface Particle {
  x: number;
  y: number;
  vx: number;
  vy: number;
  size: number;
  spin: number;
  angle: number;
  color: string;
}

const GRAVITY = 0.32;
const DRAG = 0.985;

/** Fits the canvas backing store to its box at the device pixel ratio. */
function fitCanvas(canvas: HTMLCanvasElement): CanvasRenderingContext2D | null {
  const ctx = canvas.getContext("2d");
  if (!ctx) return null;
  const ratio = window.devicePixelRatio || 1;
  const { width, height } = canvas.getBoundingClientRect();
  canvas.width = Math.max(1, Math.round(width * ratio));
  canvas.height = Math.max(1, Math.round(height * ratio));
  ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
  return ctx;
}

/**
 * Fires one burst from both lower corners of the canvas toward its middle.
 * Returns a function that stops the burst early.
 */
export function burstConfetti(canvas: HTMLCanvasElement): () => void {
  const count = 160;
  const durationMs = 2400;
  const ctx = fitCanvas(canvas);
  if (!ctx) return () => {};
  const { width, height } = canvas.getBoundingClientRect();
  const particles: Particle[] = Array.from({ length: count }, (_, index) => {
    const fromLeft = index % 2 === 0;
    // Aim up and inward, 50 to 80 degrees above the horizontal.
    const angle = ((50 + Math.random() * 30) * Math.PI) / 180;
    const speed = 11 + Math.random() * 9;
    return {
      x: fromLeft ? 0 : width,
      y: height,
      vx: Math.cos(angle) * speed * (fromLeft ? 1 : -1),
      vy: -Math.sin(angle) * speed,
      size: 5 + Math.random() * 6,
      spin: (Math.random() - 0.5) * 0.4,
      angle: Math.random() * Math.PI,
      color: CONFETTI_COLORS[index % CONFETTI_COLORS.length] ?? color.accent,
    };
  });

  const start = performance.now();
  let frame = 0;
  const tick = (now: number) => {
    const elapsed = now - start;
    ctx.clearRect(0, 0, width, height);
    // The last third fades out, so the burst never stops on a frozen frame.
    ctx.globalAlpha = Math.min(
      1,
      Math.max(0, (durationMs - elapsed) / (durationMs / 3)),
    );
    for (const p of particles) {
      p.vx *= DRAG;
      p.vy = p.vy * DRAG + GRAVITY;
      p.x += p.vx;
      p.y += p.vy;
      p.angle += p.spin;
      ctx.save();
      ctx.translate(p.x, p.y);
      ctx.rotate(p.angle);
      ctx.fillStyle = p.color;
      // A flat strip whose height follows the spin reads as paper turning.
      ctx.fillRect(
        -p.size / 2,
        -p.size / 4,
        p.size,
        (p.size / 2) * Math.abs(Math.cos(p.angle * 2)) + 1,
      );
      ctx.restore();
    }
    if (elapsed < durationMs) {
      frame = requestAnimationFrame(tick);
    } else {
      ctx.clearRect(0, 0, width, height);
    }
  };
  frame = requestAnimationFrame(tick);
  return () => {
    cancelAnimationFrame(frame);
    ctx.clearRect(0, 0, width, height);
  };
}

/** The share of the foil a player must clear before the prize counts as seen. */
export const SCRATCH_THRESHOLD = 0.5;
const SCRATCH_RADIUS = 22;

export interface ScratchFoil {
  /** Clears the foil along a stroke from the last point to this one. */
  scratch(x: number, y: number): void;
  /** Ends the current stroke. */
  lift(): void;
  /** The cleared share of the foil, from 0 to 1. */
  cleared(): number;
}

/**
 * Paints the silver foil over the canvas and returns the scratch handle, or
 * null with no 2D context. `x` and `y` are in CSS pixels, relative to the
 * canvas box.
 */
export function paintScratchFoil(
  canvas: HTMLCanvasElement,
  label: string,
): ScratchFoil | null {
  const ctx = fitCanvas(canvas);
  if (!ctx) return null;
  const { width, height } = canvas.getBoundingClientRect();

  // The silver of the Expert tier, so the foil is a color the app already has.
  const fill = ctx.createLinearGradient(0, 0, width, height);
  fill.addColorStop(0, color.buttonDisabled);
  fill.addColorStop(0.5, rank.expert.solid);
  fill.addColorStop(1, color.buttonDisabled);
  ctx.fillStyle = fill;
  ctx.fillRect(0, 0, width, height);

  ctx.fillStyle = color.textInverse;
  ctx.font = `700 15px ${getComputedStyle(canvas).fontFamily}`;
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  ctx.fillText(label, width / 2, height / 2);

  ctx.globalCompositeOperation = "destination-out";
  ctx.lineCap = "round";
  ctx.lineJoin = "round";
  ctx.lineWidth = SCRATCH_RADIUS * 2;

  let last: { x: number; y: number } | null = null;
  return {
    scratch(x, y) {
      ctx.beginPath();
      if (last) {
        ctx.moveTo(last.x, last.y);
        ctx.lineTo(x, y);
        ctx.stroke();
      } else {
        ctx.arc(x, y, SCRATCH_RADIUS, 0, Math.PI * 2);
        ctx.fill();
      }
      last = { x, y };
    },
    lift() {
      last = null;
    },
    cleared() {
      // Every 16th pixel is enough to judge the share, and costs a 16th.
      const { data } = ctx.getImageData(0, 0, canvas.width, canvas.height);
      let clear = 0;
      let total = 0;
      for (let index = 3; index < data.length; index += 64) {
        total += 1;
        if ((data[index] ?? 0) === 0) clear += 1;
      }
      return total === 0 ? 1 : clear / total;
    },
  };
}

/**
 * The value a count-up shows at `progress` (0 to 1) of its run, in atomic
 * USDC. It eases out, so the last cents settle rather than stop dead. BigInt
 * all the way: a float would print a cent the prize does not have.
 */
export function countUpValue(target: bigint, progress: number): bigint {
  if (progress >= 1) return target;
  if (progress <= 0) return 0n;
  const eased = 1 - (1 - progress) ** 3;
  return (target * BigInt(Math.round(eased * 10_000))) / 10_000n;
}
