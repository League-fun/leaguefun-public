import { adminApi, type ProCode, type ProCodeListOptions, unwrap } from "./api";

/** The batch sizes the form offers as one click. */
export const PRO_CODE_PRESETS = [5, 10, 20] as const;

/** The API's limits: `procode.MaxBatch` and `maxProCodeLabel` in apps/api. */
export const MAX_PRO_CODE_BATCH = 500;
const MAX_PRO_CODE_LABEL = 80;

/** Why a batch request cannot be sent, or null when it can. */
export function batchIssue(count: number, label: string): string | null {
  if (!Number.isInteger(count) || count < 1 || count > MAX_PRO_CODE_BATCH) {
    return `Enter a number of codes from 1 to ${MAX_PRO_CODE_BATCH}.`;
  }
  const trimmed = label.trim();
  if (trimmed === "") return "Name the campaign, for example the contest.";
  if ([...trimmed].length > MAX_PRO_CODE_LABEL) {
    return `Keep the campaign name to ${MAX_PRO_CODE_LABEL} characters.`;
  }
  return null;
}

/** One page of the code list, the API's default. */
export const PRO_CODE_PAGE_SIZE = 50;
/** The API's largest page: `adminLeaguesMaxLimit` in apps/api. */
const PRO_CODE_PAGE_MAX = 200;

export type ProCodeListFilter = Omit<ProCodeListOptions, "limit" | "offset">;

/** Every code that matches the filter, page by page, for a CSV export. */
export async function fetchAllProCodes(
  filter: ProCodeListFilter,
): Promise<ProCode[]> {
  const out: ProCode[] = [];
  for (;;) {
    const page = await unwrap(
      adminApi.proCodes({
        ...filter,
        limit: PRO_CODE_PAGE_MAX,
        offset: out.length,
      }),
    );
    out.push(...page.codes);
    if (page.codes.length === 0 || out.length >= page.total) return out;
  }
}
