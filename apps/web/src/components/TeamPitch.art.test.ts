import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

/**
 * The pitch markings, as FILES.
 *
 * `TeamPitch` draws each drawing into a box whose aspect ratio it does not
 * control — square on a phone, 912:490 from `sm` — so whether the markings
 * come out as a pitch or as a funhouse mirror is a property of the pairing,
 * not of either half. The bug this pins: the 913x491 landscape drawing
 * carries `preserveAspectRatio="none"`, and the phone's box is square, so it
 * was stretched 1.86x and the centre circle rendered as a tall ellipse
 * (owner's report).
 *
 * jsdom cannot catch it — it neither loads the SVG nor resolves the media
 * query — and a browser test would have to reach a joined league to see a
 * pitch at all. The geometry is decided in the file, so it is checked there.
 */

/**
 * The file's ROOT TAG, not its whole text. Both files explain the stretch in
 * a comment, quoting `preserveAspectRatio="none"` — so a match against the
 * source would read the prose as the declaration.
 */
const svg = (name: string) => {
  const source = readFileSync(join(process.cwd(), "public", name), "utf8");
  const root = source.match(/<svg[^>]*>/)?.[0];
  if (!root) throw new Error(`${name} has no <svg> tag`);
  return root;
};

/** `viewBox="minX minY width height"` → width / height. */
function viewBoxRatio(source: string): number {
  const box = source.match(/viewBox="([^"]+)"/)?.[1];
  if (!box) throw new Error("no viewBox");
  const [, , width, height] = box.trim().split(/\s+/).map(Number);
  if (!width || !height) throw new Error(`unreadable viewBox: ${box}`);
  return width / height;
}

describe("pitch markings", () => {
  it("draws the phone's pitch on a SQUARE viewBox, so a square box cannot stretch it", () => {
    // The one property that makes the phone's pitch honest: equal scale on
    // both axes, whatever the box does, so the centre circle stays a circle.
    expect(viewBoxRatio(svg("pitch-portrait.svg"))).toBeCloseTo(1, 5);
  });

  it("never lets the phone's pitch stretch to fit", () => {
    // `slice` crops the drawing into the box; `none` squashes it, which is
    // exactly how the landscape file broke on a phone.
    const root = svg("pitch-portrait.svg");
    expect(root).toContain('preserveAspectRatio="xMidYMid slice"');
    expect(root).not.toContain('preserveAspectRatio="none"');
  });

  it("keeps the desktop pitch on the ratio its box gives it", () => {
    // The landscape drawing DOES carry `preserveAspectRatio="none"`, which is
    // safe only while its viewBox matches the `sm:aspect-[912/490]` box in
    // `TeamPitch`. If either moves without the other, it stretches again.
    const root = svg("pitch.svg");
    expect(root).toContain('preserveAspectRatio="none"');
    expect(viewBoxRatio(root)).toBeCloseTo(912 / 490, 2);
  });
});
