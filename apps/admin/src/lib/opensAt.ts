/**
 * The zones an operator can type a league opening in. `Europe/Rome` is what
 * an operator in Italy calls CET: it follows the summer-time change, a fixed
 * UTC+1 would be one hour wrong from March to October.
 */
export type OpeningZone = "UTC" | "Europe/Rome";

export const OPENING_ZONES: readonly { value: OpeningZone; label: string }[] = [
  { value: "UTC", label: "UTC" },
  { value: "Europe/Rome", label: "Italy (CET/CEST)" },
];

const WALL_TIME = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::\d{2})?$/;

/** How far the zone's clock is ahead of UTC at this instant. */
function offsetMs(instantMs: number, zone: OpeningZone): number {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: zone,
    hourCycle: "h23",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  }).formatToParts(new Date(instantMs));
  const read = (type: string) =>
    Number(parts.find((part) => part.type === type)?.value);
  const clock = Date.UTC(
    read("year"),
    read("month") - 1,
    read("day"),
    read("hour"),
    read("minute"),
  );
  return clock - instantMs;
}

/**
 * The instant a `datetime-local` value names in a zone.
 *
 * Null when the value is not a date and time, or when the zone's clock never
 * shows it: the hour the clocks skip in spring. The hour the clocks repeat in
 * autumn resolves to its second occurrence.
 */
export function wallTimeToInstant(
  wall: string,
  zone: OpeningZone,
): Date | null {
  const match = WALL_TIME.exec(wall);
  if (match === null) return null;
  const [year, month, day, hour, minute] = match.slice(1).map(Number) as [
    number,
    number,
    number,
    number,
    number,
  ];
  const asUtc = Date.UTC(year, month - 1, day, hour, minute);
  // Two passes: the first offset is read at the wrong instant when the wall
  // time is within one offset of a clock change.
  const firstGuess = asUtc - offsetMs(asUtc, zone);
  const instant = asUtc - offsetMs(firstGuess, zone);
  if (instant + offsetMs(instant, zone) !== asUtc) return null;
  return new Date(instant);
}

/** "Dec 1, 18:00" as the zone's clock shows the instant. */
export function formatInZone(instant: Date, zone: OpeningZone): string {
  return new Intl.DateTimeFormat("en-US", {
    timeZone: zone,
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).format(instant);
}
