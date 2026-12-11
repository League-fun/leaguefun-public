package handlers

import (
	"fmt"
	"os"
	"regexp"
	"strings"
	"testing"

	"github.com/League-fun/leaguefun/apps/api/pkg/bots"
	"github.com/League-fun/leaguefun/apps/api/pkg/models"
)

// The bot limit and the bot id prefix live in Go and in the SQL checks. A
// change to one copy alone fails a save with a 500, so the copies must agree.
func TestBotSQLChecksMatchGo(t *testing.T) {
	for _, path := range []string{"../../db/migrations/059_league_bots.sql", "../../cmd/migrate/post_migrate.sql"} {
		src, err := os.ReadFile(path)
		if err != nil {
			t.Fatalf("read %s: %v", path, err)
		}
		limits := regexp.MustCompile(`target_count <= (\d+)`).FindAllStringSubmatch(string(src), -1)
		if len(limits) != 1 || limits[0][1] != fmt.Sprint(MaxBotsPerCompetition) {
			t.Errorf("%s: target_count checks %v, want one of %d", path, limits, MaxBotsPerCompetition)
		}
		likes := regexp.MustCompile(`bot_user_id LIKE '([^']*)'`).FindAllStringSubmatch(string(src), -1)
		if len(likes) != 1 || likes[0][1] != models.BotUserIDLike {
			t.Errorf("%s: bot_user_id checks %v, want one of %q", path, likes, models.BotUserIDLike)
		}
	}
}

// The panel names each code the bot endpoints return. A code it lacks shows
// as a bare code, and a code it keeps after the API drops it is dead text.
func TestPanelNamesEveryBotCode(t *testing.T) {
	const path = "../../../admin/src/lib/bots.ts"
	src, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("read %s: %v", path, err)
	}
	block := regexp.MustCompile(`const BOT_REFUSALS[^=]*=\s*\{([\s\S]*?)\n\};`).FindStringSubmatch(string(src))
	if block == nil {
		t.Fatalf("%s does not declare BOT_REFUSALS", path)
	}
	panel := map[string]bool{}
	for _, m := range regexp.MustCompile(`(?m)^\s*(\w+):`).FindAllStringSubmatch(block[1], -1) {
		panel[m[1]] = true
	}
	api := []string{
		bots.RefusalNotXPOnly, bots.RefusalNotLive, bots.RefusalHidden, bots.RefusalCancelled,
		bots.RefusalDiscordGated, bots.RefusalEnrollmentClosed, bots.RefusalTooFewCoins,
		bots.RefusalEnrollmentClosing,
		errBotModeNotBuilt, errBotLeagueStarted, errBotNoFreeName, errBotsChanged,
	}
	for _, code := range api {
		if !panel[code] {
			t.Errorf("%s does not name %q", path, code)
		}
		delete(panel, code)
	}
	if len(panel) > 0 {
		keys := make([]string, 0, len(panel))
		for k := range panel {
			keys = append(keys, k)
		}
		t.Errorf("%s names codes the API does not return: %s", path, strings.Join(keys, ", "))
	}
}
