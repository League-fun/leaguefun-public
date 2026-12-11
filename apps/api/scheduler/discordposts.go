package main

import (
	"fmt"
	"math/big"
	"sort"
	"strconv"
	"strings"

	"github.com/League-fun/leaguefun/apps/api/pkg/discord"
	"github.com/League-fun/leaguefun/apps/api/pkg/models"
)

const discordEmbedColor = 0x7b00ff

const resultListedPlaces = 10

type leaderRow struct {
	DisplayName string
	Points      float32
}

type prizeRow struct {
	DisplayName  string
	Rank         int
	AmountAtomic string
}

func cardMessage(league models.League, webOrigin string) discord.Message {
	url := discordLeagueURL(webOrigin, league.ID)
	return discord.Message{
		Embed: discord.Embed{
			Title: league.Name,
			Description: strings.Join([]string{
				formatAtomicUSDC(league.PrizePool, false) + " USDC prize pool",
				prizeShape(league),
				entryFeeLine(league.EntryFee),
				fmt.Sprintf("Enrollment ends <t:%d:F>", league.EnrollmentEnd.Unix()),
			}, "\n"),
			Color: discordEmbedColor,
			Image: discord.EmbedImage{URL: strings.TrimRight(webOrigin, "/") + "/og/league/" + league.ID.String() + "/card.png"},
		},
		Button: discord.LinkButton{Label: "Join the league", URL: url},
	}
}

func roundMessage(league models.League, round, totalRounds int, top []leaderRow, webOrigin string) discord.Message {
	rows := append([]leaderRow(nil), top...)
	sort.SliceStable(rows, func(i, j int) bool {
		if rows[i].Points == rows[j].Points {
			return rows[i].DisplayName < rows[j].DisplayName
		}
		return rows[i].Points > rows[j].Points
	})
	if len(rows) > 5 {
		rows = rows[:5]
	}
	lines := make([]string, len(rows))
	for i, row := range rows {
		rank := i + 1
		if i > 0 && row.Points == rows[i-1].Points {
			previous := strings.SplitN(lines[i-1], ".", 2)[0]
			rank, _ = strconv.Atoi(previous)
		}
		lines[i] = fmt.Sprintf("%d. %s — %s points", rank, row.DisplayName, formatPoints(row.Points))
	}
	return discord.Message{
		Embed:  discord.Embed{Title: fmt.Sprintf("Round %d of %d", round, totalRounds), Description: strings.Join(lines, "\n"), Color: discordEmbedColor},
		Button: discord.LinkButton{Label: "View league", URL: discordLeagueURL(webOrigin, league.ID)},
	}
}

func resultMessage(league models.League, winners []prizeRow, webOrigin string) discord.Message {
	rows := append([]prizeRow(nil), winners...)
	sort.SliceStable(rows, func(i, j int) bool {
		if rows[i].Rank == rows[j].Rank {
			return rows[i].DisplayName < rows[j].DisplayName
		}
		return rows[i].Rank < rows[j].Rank
	})
	// Discord rejects a description over 4096 characters, and the claim taken
	// before the send means a rejected result post is never retried.
	shown := rows
	if len(shown) > resultListedPlaces {
		shown = shown[:resultListedPlaces]
	}
	lines := make([]string, len(shown), len(shown)+1)
	for i, row := range shown {
		lines[i] = fmt.Sprintf("%d. %s — %s USDC", row.Rank, row.DisplayName, formatAtomicUSDC(row.AmountAtomic, true))
	}
	if rest := len(rows) - len(shown); rest > 0 {
		lines = append(lines, fmt.Sprintf("%d more winners share the rest of the pool.", rest))
	}
	return discord.Message{
		Embed:  discord.Embed{Title: league.Name + " results", Description: strings.Join(lines, "\n"), Color: discordEmbedColor},
		Button: discord.LinkButton{Label: "View results", URL: discordLeagueURL(webOrigin, league.ID)},
	}
}

func cancelledMessage(league models.League, webOrigin string) discord.Message {
	return discord.Message{
		Embed:  discord.Embed{Title: league.Name, Description: "This league was cancelled. Entries are refunded minus the 5% platform fee.", Color: discordEmbedColor},
		Button: discord.LinkButton{Label: "View league", URL: discordLeagueURL(webOrigin, league.ID)},
	}
}

func discordLeagueURL(origin string, leagueID models.LeagueID) string {
	return strings.TrimRight(origin, "/") + "/leagues/" + leagueID.String()
}

func postDiscordCard(league models.League) {
	if DiscordBot == nil || league.DiscordChannelID == nil {
		return
	}
	msg := discord.Message{Skip: true}
	if TelegramWebAppURL != "" {
		msg = cardMessage(league, TelegramWebAppURL)
	}
	DiscordBot.Post(league.ID, "card", 0, *league.DiscordChannelID, msg)
}

func prizeShape(league models.League) string {
	if len(league.FixedPrizeSplitBps) == 0 {
		share := league.WinnerShareBps
		if share == 0 {
			share = 3000
		}
		return fmt.Sprintf("Top %s paid · power-law split", formatBps(share))
	}
	split := league.FixedPrizeSplitBps
	place := "places"
	if len(split) == 1 {
		place = "place"
	}
	// Mirrors prizeShapeDescription in packages/core/src/prizeShape.ts: a split
	// can pay 100 places, and an embed field holds 1024 characters.
	if len(split) > listedPlaces {
		return fmt.Sprintf("%d paid places · 1st %s, 2nd %s, down to %s for %s",
			len(split), formatBps(split[0]), formatBps(split[1]), formatBps(split[len(split)-1]), ordinal(len(split)))
	}
	parts := make([]string, len(split))
	for i, bps := range split {
		parts[i] = formatBps(bps)
	}
	return fmt.Sprintf("%d paid %s · %s", len(parts), place, strings.Join(parts, " / "))
}

// listedPlaces is LISTED_PLACES in packages/core/src/prizeShape.ts.
const listedPlaces = 4

// ordinal mirrors ordinal in packages/core/src/prizeShape.ts.
func ordinal(n int) string {
	if teen := n % 100; teen >= 11 && teen <= 13 {
		return fmt.Sprintf("%dth", n)
	}
	switch n % 10 {
	case 1:
		return fmt.Sprintf("%dst", n)
	case 2:
		return fmt.Sprintf("%dnd", n)
	case 3:
		return fmt.Sprintf("%drd", n)
	default:
		return fmt.Sprintf("%dth", n)
	}
}

func formatBps(bps int) string {
	if bps%100 == 0 {
		return fmt.Sprintf("%d%%", bps/100)
	}
	return fmt.Sprintf("%.2f%%", float64(bps)/100)
}

func formatPoints(points float32) string {
	return strconv.FormatFloat(float64(points), 'f', -1, 32)
}

func formatAtomicUSDC(value string, keepCents bool) string {
	n, ok := new(big.Int).SetString(value, 10)
	if !ok || n.Sign() < 0 {
		n = new(big.Int)
	}
	const decimals = 6
	digits := n.String()
	if len(digits) <= decimals {
		digits = strings.Repeat("0", decimals-len(digits)+1) + digits
	}
	whole, fraction := digits[:len(digits)-decimals], digits[len(digits)-decimals:]
	fraction = strings.TrimRight(fraction, "0")
	minimum := 0
	if keepCents {
		minimum = 2
	}
	for len(fraction) < minimum {
		fraction += "0"
	}
	if fraction == "" {
		return whole
	}
	return whole + "." + fraction
}
