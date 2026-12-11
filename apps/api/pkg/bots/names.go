package bots

// givenNames and memeTokens mirror GIVEN_NAMES and MEME_TOKENS in
// packages/core/src/username.ts, which draws a new player's default name.
// A bot that draws from the same lists has a name of the same shape.
// TestNameListsMatchCore keeps the two copies equal.
var givenNames = []string{
	"Gino", "Enzo", "Vito", "Rocco", "Mario", "Luigi", "Bruno", "Franco",
	"Sergio", "Alberto", "Dino", "Nino", "Carlo", "Angelo", "Salvatore",
	"Vincenzo", "Maria", "Lucia", "Gina", "Carmela", "Rosa", "Sofia",
	"Giulia", "Chiara", "Francesca", "Paola", "Silvia", "Valentina", "Bianca",
	"Serena", "Nina", "Gerald", "Bartholomew", "Reginald", "Cornelius",
	"Wendell", "Norm", "Gary", "Todd", "Kyle", "Dwayne", "Nigel", "Winston",
	"Clyde", "Milton", "Herbert", "Eugene", "Dexter", "Trevor", "Barry",
	"Doris", "Ethel", "Gertrude", "Norma", "Bonnie", "Peggy", "Shirley",
	"Mildred", "Brenda", "Sharon", "Wanda", "Mavis", "Enid", "Vivian", "Rhonda",
}

var memeTokens = []string{
	"Diamond Hands", "Wagmi", "Ngmi", "Moonboy", "Rugpull", "Hodl",
	"To The Moon", "Bagholder", "Exit Liquidity", "Gigachad", "Tokenomics",
	"Slippage", "Alt Season", "Btfd", "Ape", "Degen", "Whale", "Airdrop",
	"Gwei", "Sigma", "Ohio", "Rizz", "Aura", "Skibidi", "Fanum Tax", "Mewing",
	"Cooked", "Sussy", "Delulu", "Goated", "Based", "Cracked", "Mid", "Ratio",
	"Touch Grass", "Skill Issue", "Diff", "Menace", "Grindset", "Hustle",
	"5am Club", "Monk Mode", "Outwork", "Optimize", "Updog", "Rickroll",
	"Yeet", "Poggers", "Kek", "Doge", "Clutch", "Speedrun", "Respawn", "Elo",
	"Smurf", "Tryhard", "Gg",
}

// wordDenylist holds fragments that never go into a bot name, even when a
// real username carries them. A bot name is public on every leaderboard.
var wordDenylist = []string{
	"admin", "support", "official", "league", "leaguefun", "mod", "staff",
	"team", "bot", "fuck", "shit", "nazi", "hitler", "rape", "porn", "sex",
	"nigg", "fag", "cunt", "kill", "suicide", "guido", "gyatt", "ligma",
}
