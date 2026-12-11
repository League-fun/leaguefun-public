/**
 * Random default usernames for first registration.
 *
 * v1's fallback was the email's local part, or the literal string "Player"
 * for everyone without a linked email (see git history of `signup.ts`).
 * Common local parts collided constantly, and every email-less signup landed
 * on the exact same "Player" — the duplicate-default problem this replaces.
 *
 * A name drawn from ~70 given names paired with one of ~70 short tokens, in
 * either order, is a few-thousand-entry space — collisions are rare without
 * needing a uniqueness constraint on `username` (deliberately absent). This
 * is only a starting value; the profile editor renames it.
 */

/**
 * A mundane human first name, mixed Italian/English and mixed gender. Kept
 * internationally recognizable (no regional Italian names) so the seam
 * against the token half actually reads.
 */
export const GIVEN_NAMES: readonly string[] = [
  "Gino",
  "Enzo",
  "Vito",
  "Rocco",
  "Mario",
  "Luigi",
  "Bruno",
  "Franco",
  "Sergio",
  "Alberto",
  "Dino",
  "Nino",
  "Carlo",
  "Angelo",
  "Salvatore",
  "Vincenzo",
  "Maria",
  "Lucia",
  "Gina",
  "Carmela",
  "Rosa",
  "Sofia",
  "Giulia",
  "Chiara",
  "Francesca",
  "Paola",
  "Silvia",
  "Valentina",
  "Bianca",
  "Serena",
  "Nina",
  "Gerald",
  "Bartholomew",
  "Reginald",
  "Cornelius",
  "Wendell",
  "Norm",
  "Gary",
  "Todd",
  "Kyle",
  "Dwayne",
  "Nigel",
  "Winston",
  "Clyde",
  "Milton",
  "Herbert",
  "Eugene",
  "Dexter",
  "Trevor",
  "Barry",
  "Doris",
  "Ethel",
  "Gertrude",
  "Norma",
  "Bonnie",
  "Peggy",
  "Shirley",
  "Mildred",
  "Brenda",
  "Sharon",
  "Wanda",
  "Mavis",
  "Enid",
  "Vivian",
  "Rhonda",
];

/**
 * A short internet-meme token, publishable register (crypto/degen and
 * brainrot slang, since this is a crypto product — no slurs, no explicit or
 * self-harm content, nothing borderline).
 *
 * That claim is ENFORCED, not merely asserted: `username.test.ts` runs a
 * denylist over both lists. It was only a claim at first, and the lists shipped
 * "Guido" (an ethnic slur, sitting among genuine Italian given names where it
 * read as deliberate), plus "Gyatt" and "Ligma". Nothing here is opt-in — the
 * name goes straight onto the public leaderboard and the shareable PnL card —
 * so the guardrail needs a test, not a sentence.
 *
 * Exported for that test alone. `generateUsername` stays the only way to draw
 * one, so no caller can assemble its own.
 */
export const MEME_TOKENS: readonly string[] = [
  "Diamond Hands",
  "Wagmi",
  "Ngmi",
  "Moonboy",
  "Rugpull",
  "Hodl",
  "To The Moon",
  "Bagholder",
  "Exit Liquidity",
  "Gigachad",
  "Tokenomics",
  "Slippage",
  "Alt Season",
  "Btfd",
  "Ape",
  "Degen",
  "Whale",
  "Airdrop",
  "Gwei",
  "Sigma",
  "Ohio",
  "Rizz",
  "Aura",
  "Skibidi",
  "Fanum Tax",
  "Mewing",
  "Cooked",
  "Sussy",
  "Delulu",
  "Goated",
  "Based",
  "Cracked",
  "Mid",
  "Ratio",
  "Touch Grass",
  "Skill Issue",
  "Diff",
  "Menace",
  "Grindset",
  "Hustle",
  "5am Club",
  "Monk Mode",
  "Outwork",
  "Optimize",
  "Updog",
  "Rickroll",
  "Yeet",
  "Poggers",
  "Kek",
  "Doge",
  "Clutch",
  "Speedrun",
  "Respawn",
  "Elo",
  "Smurf",
  "Tryhard",
  "Gg",
];

function pick<T>(items: readonly T[], random: () => number): T {
  const index = Math.min(items.length - 1, Math.floor(random() * items.length));
  return items[index] as T;
}

/**
 * Generates a two-word "Name Token" or "Token Name" username with the given RNG
 * (defaults to `Math.random`, injectable for tests).
 *
 * Each word is capitalised as it appears in the lists rather than strictly
 * Title Case — "5am Club" is a real entry, and the earlier "Title Case" claim
 * here was contradicted by a format assertion that only ever saw index 0.
 */
export function generateUsername(random: () => number = Math.random): string {
  const name = pick(GIVEN_NAMES, random);
  const token = pick(MEME_TOKENS, random);
  return random() < 0.5 ? `${token} ${name}` : `${name} ${token}`;
}
