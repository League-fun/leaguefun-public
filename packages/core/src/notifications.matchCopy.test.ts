import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { Notification, NotificationType } from "./api/types.ts";
import { describeNotification, notificationTarget } from "./notifications.ts";
import { repoRoot } from "./repoRootForTests.ts";

/**
 * The panel and the lock screen say one sentence about a round.
 *
 * A player reads both minutes apart, so two wordings of one result read as two
 * results. The cases live in notifications.matchCopy.json, and
 * apps/api/pkg/push/matchcopy_conformance_test.go renders the same file
 * through the push dispatcher — change the copy on one side and the other
 * side's test fails. See that JSON file's own "note" for what the fixture
 * does and does not prove: it is a shared test list, not a shared
 * implementation — describeNotification (here) and matchMessage (push.go)
 * are still two hand-written functions, the way OWNER_FEE_BPS is still seven
 * hand-copied mirrors (apps/api/CLAUDE.md).
 *
 * The model is money.conformance.test.ts: a mirror asserted only against its
 * own literals proves that it equals itself.
 */

interface CopyCase {
  name: string;
  type: NotificationType;
  payload: Record<string, unknown>;
  title: string;
  body: string;
  url: string;
  must_not_contain?: string[];
}

interface CopyFixture {
  requiredCaseNames: string[];
  cases: CopyCase[];
}

const fixture: CopyFixture = JSON.parse(
  readFileSync(
    join(
      repoRoot(import.meta.url),
      "packages/core/src/notifications.matchCopy.json",
    ),
    "utf8",
  ),
);
const { cases, requiredCaseNames } = fixture;

describe("match result copy conformance with the push dispatcher", () => {
  // A count guard ("at least N cases") passes silently the day someone adds
  // an unrelated 10th case and a real branch — a missing round number, say —
  // stays uncovered forever. Naming every required case fails loudly instead:
  // removing "a missing round number falls back..." fails THIS check, not
  // just a shrinking count.
  it("keeps a case for every fallback the copy has", () => {
    const names = new Set(cases.map((c) => c.name));
    for (const required of requiredCaseNames) {
      expect(names, `missing required case: ${required}`).toContain(required);
    }
  });

  it("names no case twice", () => {
    const names = cases.map((c) => c.name);
    expect(new Set(names).size).toBe(names.length);
  });

  for (const c of cases) {
    it(c.name, () => {
      const n: Notification = {
        id: "n1",
        type: c.type,
        payload: c.payload,
        created_at: "2026-09-18T12:00:00Z",
        read_at: null,
      };
      const content = describeNotification(n);
      expect(content.title).toBe(c.title);
      expect(content.message).toBe(c.body);
      expect(notificationTarget(n)).toBe(c.url);
      for (const unwanted of c.must_not_contain ?? []) {
        expect(content.message.toLowerCase()).not.toContain(unwanted);
      }
    });
  }
});
