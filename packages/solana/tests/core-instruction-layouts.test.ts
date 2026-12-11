import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { expect, test } from "vitest";

// packages/core's transaction verifier test reads this file, because core's
// check runs on a tree with no Anchor build. LF_UPDATE_CORE_LAYOUTS=1 rewrites
// it; otherwise the test fails when the IDL and the checked-in layouts differ.
const LAYOUTS = resolve("../../fixtures/solana-instruction-layouts.json");

type Idl = {
  instructions: {
    name: string;
    discriminator: number[];
    accounts: { name: string }[];
  }[];
};

test("the checked-in instruction layouts match the IDL", () => {
  const idl = JSON.parse(
    readFileSync(resolve("target/idl/leaguefun_solana.json"), "utf8"),
  ) as Idl;
  const layouts = Object.fromEntries(
    idl.instructions.map((instruction) => [
      instruction.name,
      {
        discriminator: Buffer.from(instruction.discriminator).toString("hex"),
        accounts: instruction.accounts.map((account) => account.name),
      },
    ]),
  );
  const expected = `${JSON.stringify(layouts, null, 2)}\n`;
  if (process.env.LF_UPDATE_CORE_LAYOUTS === "1") {
    writeFileSync(LAYOUTS, expected);
  }
  expect(readFileSync(LAYOUTS, "utf8")).toBe(expected);
});
