package handlers

import (
	"context"
	"errors"
	"fmt"
	"math"
	"net/http"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/League-fun/leaguefun/apps/api/pkg/discord"
	"github.com/League-fun/leaguefun/apps/api/pkg/models"
	"github.com/League-fun/leaguefun/apps/api/pkg/privy"
	"github.com/gin-gonic/gin"
)

type Refusal string

const (
	RefusalEntryCodeInvalid      Refusal = "entry_code_invalid"
	RefusalXPTooLow              Refusal = "xp_too_low"
	RefusalDiscordNotLinked      Refusal = "discord_not_linked"
	RefusalDiscordNotMember      Refusal = "discord_not_member"
	RefusalDiscordMissingRole    Refusal = "discord_missing_role"
	RefusalDiscordAccountTooNew  Refusal = "discord_account_too_new"
	RefusalDiscordAlreadyEntered Refusal = "discord_already_entered"
	RefusalDiscordUnavailable    Refusal = "discord_unavailable"
)

var errDiscordEligibilityUnconfigured = errors.New("the Discord eligibility check is not configured")

type discordMembers interface {
	GuildMember(ctx context.Context, guildID, userID string) (discord.Member, error)
}

type discordMemberCacheKey struct {
	guildID string
	userID  string
}

type discordMemberCacheEntry struct {
	member  discord.Member
	err     error
	expires time.Time
}

type discordMemberCache struct {
	mu      sync.Mutex
	entries map[discordMemberCacheKey]discordMemberCacheEntry
}

const discordEligibilityCacheTTL = 30 * time.Second

func newDiscordMemberCache() *discordMemberCache {
	return &discordMemberCache{entries: make(map[discordMemberCacheKey]discordMemberCacheEntry)}
}

func (c *discordMemberCache) get(key discordMemberCacheKey, now time.Time) (discord.Member, error, bool) {
	c.mu.Lock()
	defer c.mu.Unlock()
	entry, ok := c.entries[key]
	if !ok || !now.Before(entry.expires) {
		delete(c.entries, key)
		return discord.Member{}, nil, false
	}
	return entry.member, entry.err, true
}

func (c *discordMemberCache) set(key discordMemberCacheKey, member discord.Member, err error, now time.Time) {
	c.mu.Lock()
	c.entries[key] = discordMemberCacheEntry{member: member, err: err, expires: now.Add(discordEligibilityCacheTTL)}
	c.mu.Unlock()
}

type eligibilityDiscordMembers struct{ app *App }

func (m eligibilityDiscordMembers) GuildMember(ctx context.Context, guildID, userID string) (discord.Member, error) {
	key := discordMemberCacheKey{guildID: guildID, userID: userID}
	now := time.Now()
	if member, err, ok := m.app.discordEligibilityCache.get(key, now); ok {
		return member, err
	}
	member, err := m.app.discordMembers.GuildMember(ctx, guildID, userID)
	m.app.discordEligibilityCache.set(key, member, err, now)
	return member, err
}

func (app *App) ConfigureDiscordEligibility(members discordMembers, minAccountAgeDays int) {
	app.discordMembers = members
	app.discordEligibilityCache = newDiscordMemberCache()
	app.discordMinAccountAgeDays = minAccountAgeDays
}

// checkEligibility returns the caller's Discord user ID and the refusal, if
// any. A RefusalDiscordUnavailable refusal also returns its cause.
func (app *App) checkEligibility(ctx context.Context, user models.User, league models.League, entryCode string, now time.Time) (string, Refusal, error) {
	if league.EntryCode != nil && (!entryCodeRegex.MatchString(entryCode) || !entryCodeMatches(entryCode, *league.EntryCode)) {
		return "", RefusalEntryCodeInvalid, nil
	}
	return app.checkEntryRequirements(ctx, user, league, now, app.discordMembers)
}

// checkEntryRequirements is checkEligibility without the entry code, which
// the eligibility preview does not know. The league keeps its entry code,
// because the code decides whether the free-league XP gate applies.
func (app *App) checkEntryRequirements(ctx context.Context, user models.User, league models.League, now time.Time, members discordMembers) (string, Refusal, error) {
	// Before Discord, so a player below the XP gate costs no Privy or Discord call.
	if user.XP < float64(app.leagueMinXP(league)) {
		return "", RefusalXPTooLow, nil
	}
	if league.DiscordGuildID == nil {
		return "", "", nil
	}
	if app.PrivyDiscord == nil || members == nil {
		return "", RefusalDiscordUnavailable, errDiscordEligibilityUnconfigured
	}
	discordUserID, err := app.PrivyDiscord.GetDiscordUserID(ctx, user.PrivyUserID)
	if errors.Is(err, privy.ErrNoDiscordAccount) {
		return "", RefusalDiscordNotLinked, nil
	}
	if err != nil {
		return "", RefusalDiscordUnavailable, fmt.Errorf("read the Discord account from Privy: %w", err)
	}
	createdAt, err := discord.AccountCreatedAt(discordUserID)
	if err != nil {
		return "", RefusalDiscordUnavailable, err
	}
	minAge := app.discordMinAccountAgeDays
	if minAge == 0 {
		minAge = 30
	}
	if now.Before(createdAt.Add(time.Duration(minAge) * 24 * time.Hour)) {
		return discordUserID, RefusalDiscordAccountTooNew, nil
	}
	entered, err := app.store.LeagueParticipant().ExistsDiscordUser(ctx, league.ID, user.PrivyUserID, discordUserID)
	if err != nil {
		return discordUserID, RefusalDiscordUnavailable, fmt.Errorf("read Discord entries: %w", err)
	}
	if entered {
		return discordUserID, RefusalDiscordAlreadyEntered, nil
	}
	member, err := members.GuildMember(ctx, *league.DiscordGuildID, discordUserID)
	if errors.Is(err, discord.ErrNotMember) {
		return discordUserID, RefusalDiscordNotMember, nil
	}
	if err != nil {
		return discordUserID, RefusalDiscordUnavailable, fmt.Errorf("read the Discord guild member: %w", err)
	}
	if len(league.DiscordRoleIDs) == 0 {
		return discordUserID, "", nil
	}
	roles := make(map[string]struct{}, len(member.Roles))
	for _, role := range member.Roles {
		roles[role] = struct{}{}
	}
	for _, required := range league.DiscordRoleIDs {
		if _, ok := roles[required]; ok {
			return discordUserID, "", nil
		}
	}
	return discordUserID, RefusalDiscordMissingRole, nil
}

func (app *App) refusalMessage(refusal Refusal, league models.League, user models.User) string {
	switch refusal {
	case RefusalEntryCodeInvalid:
		return "Invalid or missing entry code"
	case RefusalXPTooLow:
		return fmt.Sprintf("You need %s XP to enter this league. You have %s.", groupInteger(strconv.FormatInt(int64(app.leagueMinXP(league)), 10)), groupedXP(displayXP(user)))
	case RefusalDiscordNotLinked:
		return "Link your Discord account to join."
	case RefusalDiscordNotMember:
		return "Join the " + discordGuildName(league) + " Discord to enter."
	case RefusalDiscordMissingRole:
		roles := make([]string, 0, len(league.DiscordRoleNames))
		for _, role := range league.DiscordRoleNames {
			if role = strings.TrimSpace(role); role != "" {
				roles = append(roles, role)
			}
		}
		if len(roles) == 0 {
			roles = append(roles, "required")
		}
		return "You need the " + strings.Join(roles, " or ") + " role in " + discordGuildName(league) + "."
	case RefusalDiscordAccountTooNew:
		return "Your Discord account is too new for this league."
	case RefusalDiscordAlreadyEntered:
		return "This Discord account already entered this league."
	default:
		return "We could not check Discord. Try again."
	}
}

func discordGuildName(league models.League) string {
	if league.DiscordGuildName != nil && strings.TrimSpace(*league.DiscordGuildName) != "" {
		return *league.DiscordGuildName
	}
	return "community"
}

// displayXP rounds down, so a refused player never appears to meet the gate.
func displayXP(user models.User) float64 {
	return math.Floor(math.Round(user.XP*10000)/100) / 100
}

func groupInteger(digits string) string {
	for i := len(digits) - 3; i > 0; i -= 3 {
		digits = digits[:i] + "," + digits[i:]
	}
	return digits
}

func groupedXP(value float64) string {
	formatted := strconv.FormatFloat(value, 'f', 2, 64)
	dot := strings.IndexByte(formatted, '.')
	return groupInteger(formatted[:dot]) + formatted[dot:]
}

// respondEligibilityRefusal answers a join refusal. cause is the error behind a
// RefusalDiscordUnavailable refusal.
func (app *App) respondEligibilityRefusal(c *gin.Context, refusal Refusal, cause error, league models.League, user models.User) {
	body := gin.H{"error": app.refusalMessage(refusal, league, user), "code": refusal}
	if refusal == RefusalDiscordUnavailable {
		app.respondJoinUnavailable(c, league, causeDiscordUnavailable, cause, body)
		return
	}
	c.JSON(http.StatusForbidden, body)
}

func (app *App) HandleLeagueEligibility(c *gin.Context) {
	user := c.MustGet("user").(models.User)
	leagueID, ok := parseLeagueID(c)
	if !ok {
		return
	}
	league, ok := app.fetchVisibleLeague(c, models.LeagueID(leagueID), &user)
	if !ok {
		return
	}
	members := app.discordMembers
	if app.discordEligibilityCache != nil && app.discordMembers != nil {
		members = eligibilityDiscordMembers{app: app}
	}
	_, refusal, _ := app.checkEntryRequirements(c.Request.Context(), user, league, time.Now(), members)
	if refusal == "" {
		c.JSON(http.StatusOK, gin.H{"eligible": true, "refusal": nil, "xp": displayXP(user)})
		return
	}
	c.JSON(http.StatusOK, gin.H{"eligible": false, "refusal": refusal, "xp": displayXP(user)})
}
