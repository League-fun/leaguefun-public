package bots

import (
	"math/rand/v2"
	"strconv"
	"strings"
	"unicode"
)

// NameStyle is what the real usernames look like, measured from a sample.
// A bot name follows it, so bots read like the players beside them.
type NameStyle struct {
	// DefaultShare is the share of real names that are still the sign-up
	// default: a given name and a meme token (packages/core/src/username.ts).
	DefaultShare float64
	// Words are fragments taken from the real names that are not defaults.
	Words []string
	// LowerShare, UnderscoreShare and DigitShare are shares of the custom
	// names that are all lower case, carry "_", and end in digits.
	LowerShare      float64
	UnderscoreShare float64
	DigitShare      float64
}

// MeasureNameStyle reads the style of real usernames. It takes real names
// only: a bot name in the sample would feed bots on bots.
func MeasureNameStyle(realNames []string) NameStyle {
	var style NameStyle
	if len(realNames) == 0 {
		style.DefaultShare = 1
		return style
	}
	seen := map[string]bool{}
	custom := 0
	defaults := 0
	for _, name := range realNames {
		name = strings.TrimSpace(name)
		if name == "" {
			continue
		}
		if isDefaultName(name) {
			defaults++
			continue
		}
		custom++
		if name == strings.ToLower(name) {
			style.LowerShare++
		}
		if strings.Contains(name, "_") {
			style.UnderscoreShare++
		}
		if last := name[len(name)-1]; last >= '0' && last <= '9' {
			style.DigitShare++
		}
		for _, word := range splitWords(name) {
			key := strings.ToLower(word)
			if seen[key] || !usableWord(key) {
				continue
			}
			seen[key] = true
			style.Words = append(style.Words, word)
		}
	}
	total := defaults + custom
	if total == 0 {
		style.DefaultShare = 1
		return style
	}
	style.DefaultShare = float64(defaults) / float64(total)
	if custom > 0 {
		style.LowerShare /= float64(custom)
		style.UnderscoreShare /= float64(custom)
		style.DigitShare /= float64(custom)
	}
	return style
}

// defaultNames is every "Token Name" and "Name Token" the sign-up lists can
// draw.
var defaultNames = func() map[string]bool {
	out := make(map[string]bool, 2*len(givenNames)*len(memeTokens))
	for _, given := range givenNames {
		for _, token := range memeTokens {
			out[token+" "+given] = true
			out[given+" "+token] = true
		}
	}
	return out
}()

// isDefaultName reports whether name is a sign-up default.
func isDefaultName(name string) bool {
	return defaultNames[name]
}

// splitWords cuts a username at spaces, "_", "." , "-", digits and
// lower-to-upper case changes.
func splitWords(name string) []string {
	var words []string
	var current []rune
	flush := func() {
		if len(current) > 0 {
			words = append(words, string(current))
			current = current[:0]
		}
	}
	var prev rune
	for _, r := range name {
		switch {
		case unicode.IsLetter(r):
			if unicode.IsUpper(r) && unicode.IsLower(prev) {
				flush()
			}
			current = append(current, r)
		default:
			flush()
		}
		prev = r
	}
	flush()
	return words
}

// usableWord keeps ASCII letter fragments of 3 to 10 letters that carry no
// denylisted part.
func usableWord(lower string) bool {
	if len(lower) < 3 || len(lower) > 10 {
		return false
	}
	for _, r := range lower {
		if r < 'a' || r > 'z' {
			return false
		}
	}
	for _, bad := range wordDenylist {
		if strings.Contains(lower, bad) {
			return false
		}
	}
	return true
}

// Taken answers whether a candidate username is too close to a name that
// already exists. It holds the normalized form of every existing name.
type Taken struct {
	byLength map[int][]string
	exact    map[string]bool
}

// NewTaken indexes the existing usernames, real and bot.
func NewTaken(existing []string) *Taken {
	t := &Taken{byLength: map[int][]string{}, exact: map[string]bool{}}
	for _, name := range existing {
		t.Add(name)
	}
	return t
}

// Add records a name, so the next candidate is checked against it too.
func (t *Taken) Add(name string) {
	key := normalizeName(name)
	if key == "" || t.exact[key] {
		return
	}
	t.exact[key] = true
	t.byLength[len(key)] = append(t.byLength[len(key)], key)
}

// Collides reports whether name equals an existing name or is one edit away
// from it, after case, spaces and symbols are removed. One edit away is a
// look-alike: a player could take the bot for someone they know.
func (t *Taken) Collides(name string) bool {
	key := normalizeName(name)
	if key == "" || t.exact[key] {
		return true
	}
	if len(key) < 4 {
		return false
	}
	for n := len(key) - 1; n <= len(key)+1; n++ {
		for _, other := range t.byLength[n] {
			if withinOneEdit(key, other) {
				return true
			}
		}
	}
	return false
}

func normalizeName(name string) string {
	var b strings.Builder
	for _, r := range strings.ToLower(name) {
		if unicode.IsLetter(r) || unicode.IsDigit(r) {
			b.WriteRune(r)
		}
	}
	return b.String()
}

// withinOneEdit reports whether a and b differ by at most one insert, delete
// or substitution.
func withinOneEdit(a, b string) bool {
	if len(a) > len(b) {
		a, b = b, a
	}
	if len(b)-len(a) > 1 {
		return false
	}
	i, j, edits := 0, 0, 0
	for i < len(a) && j < len(b) {
		if a[i] == b[j] {
			i++
			j++
			continue
		}
		edits++
		if edits > 1 {
			return false
		}
		if len(a) == len(b) {
			i++
		}
		j++
	}
	return edits+(len(b)-j)+(len(a)-i) <= 1
}

// maxNameAttempts bounds the draws for one name. The space is large, so a
// miss means the taken set is close to full.
const maxNameAttempts = 200

// NewUsername draws a name in the measured style that does not collide with
// taken, and adds it to taken. It returns false when no free name was found.
func NewUsername(rng *rand.Rand, style NameStyle, taken *Taken) (string, bool) {
	for range maxNameAttempts {
		var name string
		if len(style.Words) == 0 || rng.Float64() < style.DefaultShare {
			name = defaultName(rng)
		} else {
			name = customName(rng, style)
		}
		if !taken.Collides(name) {
			taken.Add(name)
			return name, true
		}
	}
	return "", false
}

func defaultName(rng *rand.Rand) string {
	given := givenNames[rng.IntN(len(givenNames))]
	token := memeTokens[rng.IntN(len(memeTokens))]
	if rng.Float64() < 0.5 {
		return token + " " + given
	}
	return given + " " + token
}

// customName joins one or two words. A word comes from the real names, or
// from the sign-up lists, so no bot name is only a real player's fragments.
func customName(rng *rand.Rand, style NameStyle) string {
	parts := []string{style.Words[rng.IntN(len(style.Words))]}
	if rng.Float64() < 0.6 {
		var second string
		switch rng.IntN(3) {
		case 0:
			second = style.Words[rng.IntN(len(style.Words))]
		case 1:
			second = firstWord(memeTokens[rng.IntN(len(memeTokens))])
		default:
			second = givenNames[rng.IntN(len(givenNames))]
		}
		if rng.Float64() < 0.5 {
			parts = append(parts, second)
		} else {
			parts = append([]string{second}, parts...)
		}
	}
	lower := rng.Float64() < style.LowerShare
	for i, part := range parts {
		if lower {
			parts[i] = strings.ToLower(part)
		} else {
			parts[i] = capitalize(part)
		}
	}
	sep := ""
	if rng.Float64() < style.UnderscoreShare {
		sep = "_"
	}
	name := strings.Join(parts, sep)
	if rng.Float64() < style.DigitShare {
		if rng.Float64() < 0.7 {
			name += strconv.Itoa(rng.IntN(90) + 10)
		} else {
			name += strconv.Itoa(rng.IntN(30) + 1990)
		}
	}
	return name
}

func firstWord(s string) string {
	word, _, _ := strings.Cut(s, " ")
	return word
}

func capitalize(s string) string {
	if s == "" {
		return s
	}
	r := []rune(strings.ToLower(s))
	r[0] = unicode.ToUpper(r[0])
	return string(r)
}
