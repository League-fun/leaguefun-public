import { describe, expect, it } from "vitest";
import type { DailyReportCsvRow, ReferralRow } from "./api";
import {
  DAILY_REPORT_CSV_HEADER,
  dailyReportCsv,
  escapeCsvField,
  REFERRAL_CSV_HEADER,
  referralsToCsv,
} from "./csv";

function row(overrides: Partial<ReferralRow> = {}): ReferralRow {
  return {
    user_id: "did:privy:alice",
    username: "alice",
    referral_code: "ALICE1",
    is_influencer: false,
    note: "",
    referees_count: 3,
    fees_generated: "1500000",
    fees_generated_decimal: "1.50",
    fees_assigned: "500000",
    fees_assigned_decimal: "0.50",
    fees_pending: "300000",
    fees_pending_decimal: "0.30",
    fees_claimed: "200000",
    fees_claimed_decimal: "0.20",
    current_split_bps: 500,
    referrals_to_next_split: 7,
    ...overrides,
  };
}

describe("escapeCsvField", () => {
  it("passes plain values through unquoted", () => {
    expect(escapeCsvField("alice")).toBe("alice");
    expect(escapeCsvField("1.50")).toBe("1.50");
  });

  it("quotes values containing commas, quotes, and newlines", () => {
    expect(escapeCsvField("a,b")).toBe('"a,b"');
    expect(escapeCsvField('say "hi"')).toBe('"say ""hi"""');
    expect(escapeCsvField("line1\nline2")).toBe('"line1\nline2"');
  });
});

describe("referralsToCsv", () => {
  it("emits the header and one CRLF-terminated line per row", () => {
    const csv = referralsToCsv([row(), row({ username: "bob" })]);
    const lines = csv.split("\r\n");
    expect(lines[0]).toBe(REFERRAL_CSV_HEADER.join(","));
    expect(lines).toHaveLength(4); // header + 2 rows + trailing empty
    expect(lines[1]).toBe("alice,ALICE1,false,,3,1.50,0.50,0.30,0.20,500,7");
    expect(lines[2]?.startsWith("bob,")).toBe(true);
    expect(lines[3]).toBe("");
  });

  it("escapes hostile note content instead of corrupting columns", () => {
    const csv = referralsToCsv([
      row({ note: 'VIP, "big spender"\ncontact: x' }),
    ]);
    const dataLine = csv.split("\r\n")[1];
    expect(dataLine).toContain('"VIP, ""big spender""\ncontact: x"');
    // A parser splitting on unquoted commas must still see 11 columns: the
    // quoted note keeps its comma internal.
    expect(csv).toContain("alice,ALICE1,false,");
  });

  it("keeps a formula-leading username, code or note as text", () => {
    const csv = referralsToCsv([
      row({
        username: "=HYPERLINK(1)",
        referral_code: "+SUM(A1)",
        note: "@cmd",
        fees_generated_decimal: "-1.50",
      }),
    ]);
    const dataLine = csv.split("\r\n")[1] ?? "";
    expect(dataLine.startsWith("'=HYPERLINK(1),'+SUM(A1),false,'@cmd,")).toBe(
      true,
    );
    // A numeric column keeps its sign, so the cell stays a number.
    expect(dataLine).toContain(",-1.50,");
    for (const lead of ["-", "\t", "\r"]) {
      expect(referralsToCsv([row({ username: `${lead}x` })])).toContain(
        `'${lead}x`,
      );
    }
  });

  it("emits only the header for an empty table", () => {
    expect(referralsToCsv([])).toBe(`${REFERRAL_CSV_HEADER.join(",")}\r\n`);
  });
});

function dailyRow(
  overrides: Partial<DailyReportCsvRow> = {},
): DailyReportCsvRow {
  const split = { base: 1, solana: 2, total: 3 };
  const money = { base: "10000000", solana: "20000000", total: "30000000" };
  return {
    day: "2026-10-01",
    computed_at: "2026-10-01T08:00:00Z",
    active_dau: 4,
    active_mau: 5,
    transacting_dau: split,
    transacting_mau: split,
    new_signups: 6,
    deposit_count: split,
    deposit_volume: money,
    withdrawal_count: split,
    withdrawal_volume: money,
    net_deposits: money,
    protocol_fee_revenue: money,
    pro_revenue: money,
    total_revenue: money,
    free_entries: split,
    paid_entries: split,
    free_to_paid_conversion_bps: split,
    revenue_per_transacting_user: money,
    page_views: 7,
    visits: 8,
    visits_source: "Web Analytics",
    missing: "Active DAU: seen data is unavailable",
    notes: "Wallet sync errors: 2",
    ...overrides,
  };
}

describe("dailyReportCsv", () => {
  it("uses the fixed plain-English header order", () => {
    const [header] = dailyReportCsv([]).split("\r\n");
    expect(header).toBe(DAILY_REPORT_CSV_HEADER.join(","));
    expect(DAILY_REPORT_CSV_HEADER).toEqual([
      "Day",
      "Computed at (UTC)",
      "Active DAU",
      "Active MAU",
      "Transacting DAU (Base)",
      "Transacting DAU (Solana)",
      "Transacting DAU (Total)",
      "Transacting MAU (Base)",
      "Transacting MAU (Solana)",
      "Transacting MAU (Total)",
      "New signups",
      "Deposit count (Base)",
      "Deposit count (Solana)",
      "Deposit count (Total)",
      "Deposit volume (Base)",
      "Deposit volume (Solana)",
      "Deposit volume (Total)",
      "Withdrawal count (Base)",
      "Withdrawal count (Solana)",
      "Withdrawal count (Total)",
      "Withdrawal volume (Base)",
      "Withdrawal volume (Solana)",
      "Withdrawal volume (Total)",
      "Net deposits (Base)",
      "Net deposits (Solana)",
      "Net deposits (Total)",
      "Protocol fee revenue (Base)",
      "Protocol fee revenue (Solana)",
      "Protocol fee revenue (Total)",
      "PRO badge revenue (Base)",
      "PRO badge revenue (Solana)",
      "PRO badge revenue (Total)",
      "Total revenue (Base)",
      "Total revenue (Solana)",
      "Total revenue (Total)",
      "Free entries (Base)",
      "Free entries (Solana)",
      "Free entries (Total)",
      "Paid entries (Base)",
      "Paid entries (Solana)",
      "Paid entries (Total)",
      "Free-to-paid conversion (Base) (%)",
      "Free-to-paid conversion (Solana) (%)",
      "Free-to-paid conversion (Total) (%)",
      "Revenue per transacting user (Base)",
      "Revenue per transacting user (Solana)",
      "Revenue per transacting user (Total)",
      "Page views",
      "Visits",
      "Visits source",
      "Missing",
      "Notes",
    ]);
  });

  it("formats atomic USDC with two decimals", () => {
    const csv = dailyReportCsv([dailyRow()]);
    const header = DAILY_REPORT_CSV_HEADER.indexOf("Deposit volume (Base)");
    const values = csv.split("\r\n")[1]?.split(",") ?? [];
    expect(values[header]).toBe("10.00");
  });

  it("writes a missing metric as an empty numeric cell", () => {
    const csv = dailyReportCsv([
      dailyRow({
        deposit_volume: { base: null, solana: "20000000", total: null },
      }),
    ]);
    const header = DAILY_REPORT_CSV_HEADER.indexOf("Deposit volume (Base)");
    const values = csv.split("\r\n")[1]?.split(",") ?? [];
    expect(values[header]).toBe("");
    expect(values[header + 1]).toBe("20.00");
    expect(values[header + 2]).toBe("");
  });

  it("protects text cells from formulas but keeps negative numbers numeric", () => {
    const csv = dailyReportCsv([
      dailyRow({
        net_deposits: { base: "-10000000", solana: null, total: "-10000000" },
        notes: "=WEBSERVICE(1)",
      }),
    ]);
    const values = csv.split("\r\n")[1]?.split(",") ?? [];
    expect(values[DAILY_REPORT_CSV_HEADER.indexOf("Net deposits (Base)")]).toBe(
      "-10.00",
    );
    expect(values[DAILY_REPORT_CSV_HEADER.indexOf("Notes")]).toBe(
      "'=WEBSERVICE(1)",
    );
  });
});
