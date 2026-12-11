import { describe, expect, it } from "vitest";
import {
  BOT_PRESETS,
  botChangeSummary,
  botCountIssue,
  botRefusalText,
  scheduleBotProblem,
} from "./bots";

const MAX = 500;

describe("botCountIssue", () => {
  it("accepts every preset, 0 and the maximum", () => {
    for (const preset of BOT_PRESETS) {
      expect(botCountIssue(String(preset), MAX)).toBeNull();
    }
    expect(botCountIssue("0", MAX)).toBeNull();
    expect(botCountIssue(String(MAX), MAX)).toBeNull();
  });

  it("refuses empty, negative, fractional and too large counts", () => {
    expect(botCountIssue("", MAX)).toMatch(/Enter a number/);
    expect(botCountIssue("-1", MAX)).toMatch(/from 0 to/);
    expect(botCountIssue("2.5", MAX)).toMatch(/from 0 to/);
    expect(botCountIssue(String(MAX + 1), MAX)).toMatch(/from 0 to/);
    expect(botCountIssue("abc", MAX)).toMatch(/from 0 to/);
  });
});

describe("botRefusalText", () => {
  it("names a known code and passes an unknown one through", () => {
    expect(botRefusalText("not_xp_only")).toMatch(/XP-only/);
    expect(botRefusalText("something_new")).toBe("something_new");
  });
});

describe("botChangeSummary", () => {
  it("describes adds, removals and a removal the API will refuse", () => {
    expect(botChangeSummary(10, 10, true, 0)).toMatch(/stays the same/);
    expect(botChangeSummary(0, 20, true, 0)).toMatch(/Adds 20 bots/);
    expect(botChangeSummary(20, 5, true, 10)).toMatch(/Removes 15 bots/);
    expect(botChangeSummary(20, 0, false, 10)).toMatch(/refused/);
  });
});

describe("scheduleBotProblem", () => {
  const free = {
    botCount: 20,
    entryFeeCents: 0,
    sponsorAmountCents: 0,
    discordGated: false,
  };

  it("allows bots on a free unsponsored schedule", () => {
    expect(scheduleBotProblem(free)).toBeNull();
    expect(scheduleBotProblem({ ...free, botCount: 0 })).toBeNull();
  });

  it("refuses a paid, sponsored or Discord-gated schedule", () => {
    expect(scheduleBotProblem({ ...free, entryFeeCents: 500 })).toMatch(
      /XP-only/,
    );
    expect(scheduleBotProblem({ ...free, sponsorAmountCents: 100 })).toMatch(
      /XP-only/,
    );
    expect(scheduleBotProblem({ ...free, discordGated: true })).toMatch(
      /Discord/,
    );
  });
});
