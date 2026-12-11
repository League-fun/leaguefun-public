// Package bots decides what bot players are and what they do: their
// usernames, their teams and when they join (docs/DECISIONS.md, 2026-12-03).
//
// The package is pure. It reads no database, no chain and no clock: every
// input is an argument, and randomness comes from a *rand.Rand the caller
// seeds. Tests pin a seed and assert on the output.
package bots
