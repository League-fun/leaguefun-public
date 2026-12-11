import type { KPIRecomputeRequest } from "./api";

export interface RecomputeRange {
  from: string;
  to: string;
}

export interface RecomputeState {
  active: boolean;
  label: string;
}

function dayString(value: Date): string {
  return value.toISOString().slice(0, 10);
}

export function recomputeRange(month: string): RecomputeRange | null {
  const match = /^(\d{4})-(\d{2})$/.exec(month);
  if (!match) return null;
  const year = Number(match[1]);
  const monthIndex = Number(match[2]) - 1;
  if (monthIndex < 0 || monthIndex > 11) return null;

  const first = dayString(new Date(Date.UTC(year, monthIndex, 1)));
  const last = dayString(new Date(Date.UTC(year, monthIndex + 1, 0)));
  return { from: first, to: last };
}

const MONTH_PATTERN = /^(\d{4})-(\d{2})$/;

function monthIndex(month: string): number | null {
  const match = MONTH_PATTERN.exec(month);
  if (!match) return null;
  const index = Number(match[2]) - 1;
  if (index < 0 || index > 11) return null;
  return Number(match[1]) * 12 + index;
}

function monthString(index: number): string {
  const year = Math.floor(index / 12);
  return `${year}-${String((index % 12) + 1).padStart(2, "0")}`;
}

/**
 * Every month from the launch month through the latest month, newest first.
 * The selected month always appears, so the field never shows a value its
 * list lacks.
 */
export function reportMonths(
  launchMonth: string | undefined,
  latestMonth: string,
  selectedMonth: string,
): string[] {
  const latest = monthIndex(latestMonth);
  if (latest === null) return [selectedMonth];
  const launch = launchMonth ? monthIndex(launchMonth) : null;
  const first = launch === null || launch > latest ? latest : launch;
  const months: string[] = [];
  for (let index = latest; index >= first; index -= 1) {
    months.push(monthString(index));
  }
  if (!months.includes(selectedMonth)) months.push(selectedMonth);
  return months;
}

/** "November 2026" for "2026-11". */
export function monthLabel(month: string): string {
  const index = monthIndex(month);
  if (index === null) return month;
  return new Date(
    Date.UTC(Math.floor(index / 12), index % 12, 1),
  ).toLocaleString("en-US", {
    month: "long",
    year: "numeric",
    timeZone: "UTC",
  });
}

function timestampLabel(value: string): string {
  return new Date(value)
    .toISOString()
    .replace("T", " ")
    .replace(".000Z", " UTC");
}

export function recomputeState(
  request: KPIRecomputeRequest | null | undefined,
): RecomputeState {
  if (!request) return { active: false, label: "" };
  if (!request.finished_at) {
    return request.started_at
      ? {
          active: true,
          label: `Running since ${timestampLabel(request.started_at)}`,
        }
      : { active: true, label: "Queued" };
  }
  return request.error
    ? { active: false, label: `Failed: ${request.error}` }
    : {
        active: false,
        label: `Finished at ${timestampLabel(request.finished_at)}`,
      };
}
