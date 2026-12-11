import { formatUsdc } from "@leaguefun/core";
import type { DailyReportCsvRow, ProCode, ReferralRow } from "./api";

/**
 * Client-side CSV export for the referrals table. Pure functions (tested in
 * csv.test.ts); the download side effect lives in downloadCsv, called from a
 * click handler only.
 */

/** RFC 4180 field escaping: quote when the value contains , " or newlines. */
export function escapeCsvField(value: string): string {
  if (/[",\n\r]/.test(value)) {
    return `"${value.replaceAll('"', '""')}"`;
  }
  return value;
}

/**
 * Escapes a free-text field that a player or an admin typed. A leading
 * = + - @ tab or CR makes a spreadsheet run the cell as a formula (OWASP CSV
 * injection), so a leading quote keeps it text. Numeric columns skip this: a
 * negative amount must stay a number.
 */
function escapeCsvText(value: string): string {
  return escapeCsvField(/^[=+\-@\t\r]/.test(value) ? `'${value}` : value);
}

export const REFERRAL_CSV_HEADER = [
  "username",
  "referral_code",
  "is_influencer",
  "note",
  "referees_count",
  "fees_generated_decimal",
  "fees_assigned_decimal",
  "fees_pending_decimal",
  "fees_claimed_decimal",
  "current_split_bps",
  "referrals_to_next_split",
] as const;

/** Serializes the referrals table to CSV (header + one line per row). */
export function referralsToCsv(rows: ReferralRow[]): string {
  const lines = [REFERRAL_CSV_HEADER.join(",")];
  for (const row of rows) {
    lines.push(
      [
        escapeCsvText(row.username),
        escapeCsvText(row.referral_code),
        String(row.is_influencer),
        escapeCsvText(row.note),
        String(row.referees_count),
        escapeCsvField(row.fees_generated_decimal),
        escapeCsvField(row.fees_assigned_decimal),
        escapeCsvField(row.fees_pending_decimal),
        escapeCsvField(row.fees_claimed_decimal),
        String(row.current_split_bps),
        String(row.referrals_to_next_split),
      ].join(","),
    );
  }
  return `${lines.join("\r\n")}\r\n`;
}

const splitHeaders = (metric: string) => [
  `${metric} (Base)`,
  `${metric} (Solana)`,
  `${metric} (Total)`,
];

export const DAILY_REPORT_CSV_HEADER = [
  "Day",
  "Computed at (UTC)",
  "Active DAU",
  "Active MAU",
  ...splitHeaders("Transacting DAU"),
  ...splitHeaders("Transacting MAU"),
  "New signups",
  ...splitHeaders("Deposit count"),
  ...splitHeaders("Deposit volume"),
  ...splitHeaders("Withdrawal count"),
  ...splitHeaders("Withdrawal volume"),
  ...splitHeaders("Net deposits"),
  ...splitHeaders("Protocol fee revenue"),
  ...splitHeaders("PRO badge revenue"),
  ...splitHeaders("Total revenue"),
  ...splitHeaders("Free entries"),
  ...splitHeaders("Paid entries"),
  ...splitHeaders("Free-to-paid conversion").map((header) => `${header} (%)`),
  ...splitHeaders("Revenue per transacting user"),
  "Page views",
  "Visits",
  "Visits source",
  "Missing",
  "Notes",
] as const;

function numberCell(value: number | null): string {
  return value === null ? "" : String(value);
}

function moneyCell(value: string | null): string {
  if (value === null) return "";
  return formatUsdc(BigInt(value)).replaceAll(",", "");
}

function percentageCell(value: number | null): string {
  return value === null ? "" : (value / 100).toFixed(2);
}

function splitCells(
  split: { base: number | null; solana: number | null; total: number | null },
  format = numberCell,
): string[] {
  return [format(split.base), format(split.solana), format(split.total)];
}

function moneyCells(split: {
  base: string | null;
  solana: string | null;
  total: string | null;
}): string[] {
  return [
    moneyCell(split.base),
    moneyCell(split.solana),
    moneyCell(split.total),
  ];
}

function dailyReportCsvCells(row: DailyReportCsvRow): string[] {
  return [
    escapeCsvText(row.day),
    escapeCsvText(row.computed_at),
    numberCell(row.active_dau),
    numberCell(row.active_mau),
    ...splitCells(row.transacting_dau),
    ...splitCells(row.transacting_mau),
    numberCell(row.new_signups),
    ...splitCells(row.deposit_count),
    ...moneyCells(row.deposit_volume),
    ...splitCells(row.withdrawal_count),
    ...moneyCells(row.withdrawal_volume),
    ...moneyCells(row.net_deposits),
    ...moneyCells(row.protocol_fee_revenue),
    ...moneyCells(row.pro_revenue),
    ...moneyCells(row.total_revenue),
    ...splitCells(row.free_entries),
    ...splitCells(row.paid_entries),
    ...splitCells(row.free_to_paid_conversion_bps, percentageCell),
    ...moneyCells(row.revenue_per_transacting_user),
    numberCell(row.page_views),
    numberCell(row.visits),
    escapeCsvText(row.visits_source),
    escapeCsvText(row.missing),
    escapeCsvText(row.notes),
  ];
}

/** Serializes one UTC month of daily KPI rows for spreadsheet import. */
export function dailyReportCsv(rows: DailyReportCsvRow[]): string {
  const lines = [DAILY_REPORT_CSV_HEADER.join(",")];
  for (const row of rows) {
    lines.push(dailyReportCsvCells(row).join(","));
  }
  return `${lines.join("\r\n")}\r\n`;
}

const PRO_CODE_CSV_HEADER = [
  "code",
  "redeem_link",
  "batch",
  "status",
  "created_at",
  "redeemed_by_username",
  "redeemed_at",
  "revoked_at",
] as const;

/**
 * Serializes PRO codes to CSV. `redeem_link` is the contest link a winner
 * opens; `appOrigin` is the player app's origin.
 */
export function proCodesToCsv(rows: ProCode[], appOrigin: string): string {
  const lines = [PRO_CODE_CSV_HEADER.join(",")];
  for (const row of rows) {
    lines.push(
      [
        escapeCsvText(row.code),
        escapeCsvText(proCodeLink(appOrigin, row.code)),
        escapeCsvText(row.batch_label),
        row.status,
        escapeCsvText(row.created_at),
        escapeCsvText(row.redeemed_username ?? ""),
        escapeCsvText(row.redeemed_at ?? ""),
        escapeCsvText(row.revoked_at ?? ""),
      ].join(","),
    );
  }
  return `${lines.join("\r\n")}\r\n`;
}

/** The contest link for one code: the player app's `/redeem?code=`. */
export function proCodeLink(appOrigin: string, code: string): string {
  return `${appOrigin.replace(/\/+$/, "")}/redeem?code=${encodeURIComponent(code)}`;
}

/** Triggers a browser download of csv content. Click-handler only. */
export function downloadCsv(filename: string, csv: string): void {
  const blob = new Blob([csv], { type: "text/csv;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = filename;
  anchor.click();
  URL.revokeObjectURL(url);
}
