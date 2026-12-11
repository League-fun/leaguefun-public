/**
 * playseed_test.ts — the idempotence rule of the boot seed, in a table.
 *
  * The rule these pin: idempotence through one check — "is the stack already
  * playable" — only recognises the FINISHED state. A run that seated the five
  * players and then died before the time shift leaves no active league, so a
  * naive next boot sees "not playable", re-seats the whole roster, and
  * produces five more participants under the same usernames on a money path.
  *
  * `planSeats` is the guard: the middle row below (a fully seated league that
  * is not yet shifted) is exactly that crash, and it must plan ZERO joins so
  * the rerun finishes the dead run rather than repeating it.
 *
 * These are pure — no stack, no chain, no database. They run under
 * `deno task e2e` with everything else because that is where this suite lives,
 * but they are the one file in it that would pass on a laptop with nothing
 * booted, which is the point: the rule is worth checking without a stack.
 */

import { assertEquals, assertThrows } from "@std/assert";

import { PartiallySeededError, planSeats } from "./playseed.ts";

const PAID_SEATS = [0, 1, 2];
const FREE_SEATS = [3, 4];

Deno.test("Scheduler - playseed plans every seat for an empty league", () => {
	assertEquals(planSeats(0, PAID_SEATS, "Local League"), PAID_SEATS);
	assertEquals(planSeats(0, FREE_SEATS, "Free Local"), FREE_SEATS);
});

Deno.test("Scheduler - playseed plans no seat for a league that is already full", () => {
		// THE CASE. A run that seated everyone and died before the time shift
		// leaves precisely this state, and an all-or-nothing check cannot see it —
		// it looks only for an ACTIVE league, which this is not yet. Zero
		// joins means the rerun goes straight to the shift and finishes the job.
	assertEquals(planSeats(3, PAID_SEATS, "Local League"), []);
	assertEquals(planSeats(2, FREE_SEATS, "Free Local"), []);
});

Deno.test("Scheduler - playseed plans no seat when a league has more players than the roster", () => {
	// The owner taking the free league's third seat is the ordinary way to get
	// here, and it must not read as "needs seeding" on the next boot.
	assertEquals(planSeats(3, FREE_SEATS, "Free Local"), []);
	assertEquals(planSeats(9, PAID_SEATS, "Local League"), []);
});

Deno.test("Scheduler - playseed refuses a partially seated league rather than topping it up", () => {
	for (const taken of [1, 2]) {
		const err = assertThrows(
			() => planSeats(taken, PAID_SEATS, "Local League"),
			PartiallySeededError,
			"partway seeded",
		);
		// The message has to carry the way OUT, not just the diagnosis: this is
		// read off a failing boot by someone who wants their stack back.
		assertEquals(
			err.message.includes("./dev/up.sh (no --keep-db)"),
			true,
			`the refusal must name the fix, got: ${err.message}`,
		);
		assertEquals(
			err.message.includes(`${taken} of 3 seats`),
			true,
			`the refusal must say how far it got, got: ${err.message}`,
		);
	}

	assertThrows(() => planSeats(1, FREE_SEATS, "Free Local"), PartiallySeededError);
});
