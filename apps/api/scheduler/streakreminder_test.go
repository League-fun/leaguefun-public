package main

import (
	"context"
	"encoding/json"
	"errors"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/League-fun/leaguefun/apps/api/pkg/models"
	"github.com/League-fun/leaguefun/apps/api/pkg/notifications"
	"github.com/League-fun/leaguefun/apps/api/pkg/store"
)

/*
The last-chance streak warning.

badges.WalkStreak gives a streak a cliff rather than a slope: an OPEN wave you
have not joined is skipped and costs nothing, and the instant it closes
unjoined the whole streak goes to zero. Nothing else in the app says so before
it happens, which is what this tick is for — and which is why the tests that
matter are about WHO is warned, not whether a notification renders.

The bar throughout: never warn somebody whose streak is not actually at stake
(the app would be lying about their standing), and never miss somebody whose
is (the warning has one chance and then the streak is gone).
*/

const streakTestHour = time.Hour

func streakNow() time.Time { return time.Date(2026, 8, 19, 12, 0, 0, 0, time.UTC) }

/* --------------------------------- the fake -------------------------------- */

type streakFakeStore struct {
	store.Store
	waves []store.Wave
	// usersByWave is confirmed participation: wave -> users.
	usersByWave map[uuid.UUID][]models.UserID
	created     []models.Notification
	// seen backs CreateOnce's uniqueness, keyed the way
	// idx_notifications_streak_at_risk_once is.
	seen      map[string]bool
	createErr error
}

func newStreakStore(waves []store.Wave, usersByWave map[uuid.UUID][]models.UserID) *streakFakeStore {
	return &streakFakeStore{waves: waves, usersByWave: usersByWave, seen: map[string]bool{}}
}

func (f *streakFakeStore) League() store.LeagueRepo { return &streakLeagueRepo{f: f} }
func (f *streakFakeStore) LeagueParticipant() store.LeagueParticipantRepo {
	return &streakPartRepo{f: f}
}
func (f *streakFakeStore) Notification() store.NotificationRepo { return &streakNotifRepo{f: f} }

// Embeds the interface so only the one method the tick uses is real; every
// other call panics on a nil embedded value, which is the loud failure we want
// if this tick ever starts reaching for something else.
type streakLeagueRepo struct {
	store.LeagueRepo
	f *streakFakeStore
}

func (r *streakLeagueRepo) ListWavesAfterEnrollmentStart(context.Context) ([]store.Wave, error) {
	return r.f.waves, nil
}

type streakPartRepo struct {
	store.LeagueParticipantRepo
	f *streakFakeStore
}

func (r *streakPartRepo) ListUserIDsByWave(_ context.Context, waveID uuid.UUID) ([]models.UserID, error) {
	return r.f.usersByWave[waveID], nil
}

func (r *streakPartRepo) ListConfirmedJoinedWaveIDsBulk(_ context.Context, userIDs []models.UserID) (map[models.UserID][]uuid.UUID, error) {
	want := make(map[models.UserID]bool, len(userIDs))
	for _, id := range userIDs {
		want[id] = true
	}
	out := map[models.UserID][]uuid.UUID{}
	for waveID, users := range r.f.usersByWave {
		for _, u := range users {
			if want[u] {
				out[u] = append(out[u], waveID)
			}
		}
	}
	return out, nil
}

type streakNotifRepo struct {
	store.NotificationRepo
	f *streakFakeStore
}

// Mirrors idx_notifications_streak_at_risk_once + ON CONFLICT DO NOTHING.
func (r *streakNotifRepo) CreateOnce(_ context.Context, n models.Notification) (bool, error) {
	if r.f.createErr != nil {
		return false, r.f.createErr
	}
	var payload notifications.StreakAtRiskPayload
	_ = json.Unmarshal([]byte(n.Payload), &payload)
	key := string(n.UserID) + "|" + payload.WaveID.String()
	if r.f.seen[key] {
		return false, nil
	}
	r.f.seen[key] = true
	r.f.created = append(r.f.created, n)
	return true, nil
}

func (f *streakFakeStore) warned() map[models.UserID]notifications.StreakAtRiskPayload {
	out := map[models.UserID]notifications.StreakAtRiskPayload{}
	for _, n := range f.created {
		var p notifications.StreakAtRiskPayload
		_ = json.Unmarshal([]byte(n.Payload), &p)
		out[n.UserID] = p
	}
	return out
}

/* ---------------------------------- tests ---------------------------------- */

// The core case: a player who played the last wave, has not joined the one
// closing within the hour, and therefore loses everything at the deadline.
func TestStreakReminders_WarnsAPlayerAboutToLoseTheirStreak(t *testing.T) {
	now := streakNow()
	closing := store.Wave{WaveID: uuid.New(), EnrollmentEnd: now.Add(30 * time.Minute)}
	previous := store.Wave{WaveID: uuid.New(), EnrollmentEnd: now.Add(-48 * time.Hour)}
	older := store.Wave{WaveID: uuid.New(), EnrollmentEnd: now.Add(-96 * time.Hour)}

	f := newStreakStore(
		// Newest-first, as ListWavesAfterEnrollmentStart returns them.
		[]store.Wave{closing, previous, older},
		map[uuid.UUID][]models.UserID{
			closing.WaveID:  {"enrolled"},
			previous.WaveID: {"enrolled", "lapsing"},
			older.WaveID:    {"enrolled", "lapsing"},
		},
	)

	runStreakReminders(context.Background(), f, now)

	warned := f.warned()
	if _, ok := warned["lapsing"]; !ok {
		t.Fatal("the player about to lose a 2-wave streak was not warned")
	}
	// Two joined waves behind the open one.
	if got := warned["lapsing"].Streak; got != 2 {
		t.Errorf("streak = %d, want 2", got)
	}
	if warned["lapsing"].WaveID != closing.WaveID {
		t.Error("payload names the wrong wave")
	}
	if !warned["lapsing"].EnrollmentEnd.Equal(closing.EnrollmentEnd) {
		t.Error("payload carries the wrong deadline")
	}
}

// Already in the closing wave: the streak is safe and the notification would be
// asking them to do something they have done.
func TestStreakReminders_SkipsPlayersAlreadyEnrolled(t *testing.T) {
	now := streakNow()
	closing := store.Wave{WaveID: uuid.New(), EnrollmentEnd: now.Add(30 * time.Minute)}
	previous := store.Wave{WaveID: uuid.New(), EnrollmentEnd: now.Add(-48 * time.Hour)}

	f := newStreakStore(
		[]store.Wave{closing, previous},
		map[uuid.UUID][]models.UserID{
			closing.WaveID:  {"enrolled"},
			previous.WaveID: {"enrolled"},
		},
	)

	runStreakReminders(context.Background(), f, now)

	if len(f.created) != 0 {
		t.Fatalf("warned %d enrolled players", len(f.created))
	}
}

// Nothing to lose. Somebody who sat out the last closed wave already has a
// streak of zero, so this deadline costs them nothing and the warning would be
// a false claim about their standing.
func TestStreakReminders_SkipsPlayersWithNoStreakLeft(t *testing.T) {
	now := streakNow()
	closing := store.Wave{WaveID: uuid.New(), EnrollmentEnd: now.Add(30 * time.Minute)}
	previous := store.Wave{WaveID: uuid.New(), EnrollmentEnd: now.Add(-48 * time.Hour)}
	older := store.Wave{WaveID: uuid.New(), EnrollmentEnd: now.Add(-96 * time.Hour)}

	f := newStreakStore(
		[]store.Wave{closing, previous, older},
		map[uuid.UUID][]models.UserID{
			// `lapsed` played `older` but skipped `previous`, which has since
			// closed — WalkStreak already broke on it.
			older.WaveID: {"lapsed"},
		},
	)

	runStreakReminders(context.Background(), f, now)

	if len(f.created) != 0 {
		t.Fatalf("warned a player whose streak was already gone: %+v", f.warned())
	}
}

// The tick runs every five minutes for the whole final hour. Warning once is
// the entire difference between a reminder and harassment.
func TestStreakReminders_WarnsAtMostOncePerWave(t *testing.T) {
	now := streakNow()
	closing := store.Wave{WaveID: uuid.New(), EnrollmentEnd: now.Add(45 * time.Minute)}
	previous := store.Wave{WaveID: uuid.New(), EnrollmentEnd: now.Add(-48 * time.Hour)}

	f := newStreakStore(
		[]store.Wave{closing, previous},
		map[uuid.UUID][]models.UserID{previous.WaveID: {"lapsing"}},
	)

	// Twelve passes across the hour, as the real ticker would.
	for i := 0; i < 12; i++ {
		runStreakReminders(context.Background(), f, now.Add(time.Duration(i)*5*time.Minute))
	}

	if len(f.created) != 1 {
		t.Fatalf("created %d notifications across 12 ticks, want 1", len(f.created))
	}
}

// Outside the window the tick must do nothing at all: too early is a deadline
// nobody feels, and after the close the streak is already gone.
func TestStreakReminders_OnlyFiresInsideTheWindow(t *testing.T) {
	now := streakNow()
	previous := store.Wave{WaveID: uuid.New(), EnrollmentEnd: now.Add(-48 * time.Hour)}

	for name, closesIn := range map[string]time.Duration{
		"a day out":            24 * time.Hour,
		"just too early":       streakTestHour + time.Minute,
		"already closed":       -time.Minute,
		"closed long ago":      -72 * time.Hour,
		"closing this instant": 0,
	} {
		t.Run(name, func(t *testing.T) {
			closing := store.Wave{WaveID: uuid.New(), EnrollmentEnd: now.Add(closesIn)}
			f := newStreakStore(
				[]store.Wave{closing, previous},
				map[uuid.UUID][]models.UserID{previous.WaveID: {"lapsing"}},
			)

			runStreakReminders(context.Background(), f, now)

			if len(f.created) != 0 {
				t.Fatalf("fired %s (closes in %s)", name, closesIn)
			}
		})
	}

	// ...and the boundary that MUST fire, so the window is not simply closed.
	closing := store.Wave{WaveID: uuid.New(), EnrollmentEnd: now.Add(streakTestHour)}
	f := newStreakStore(
		[]store.Wave{closing, previous},
		map[uuid.UUID][]models.UserID{previous.WaveID: {"lapsing"}},
	)
	runStreakReminders(context.Background(), f, now)
	if len(f.created) != 1 {
		t.Fatalf("exactly one lead-time out did not fire")
	}
}

// The tick shares a process with league creation, snapshots and prize
// distribution. A database hiccup here must not escape as a panic.
func TestStreakReminders_SurvivesAWriteFailure(t *testing.T) {
	now := streakNow()
	closing := store.Wave{WaveID: uuid.New(), EnrollmentEnd: now.Add(30 * time.Minute)}
	previous := store.Wave{WaveID: uuid.New(), EnrollmentEnd: now.Add(-48 * time.Hour)}

	f := newStreakStore(
		[]store.Wave{closing, previous},
		map[uuid.UUID][]models.UserID{previous.WaveID: {"a", "b"}},
	)
	f.createErr = errors.New("db down")

	runStreakReminders(context.Background(), f, now)

	if len(f.created) != 0 {
		t.Fatal("recorded a notification the store rejected")
	}
}

// A wave with no history behind it (the first ever) has nobody with a streak,
// and the candidate walk must not fall over looking for one.
func TestStreakReminders_FirstWaveEverWarnsNobody(t *testing.T) {
	now := streakNow()
	closing := store.Wave{WaveID: uuid.New(), EnrollmentEnd: now.Add(30 * time.Minute)}

	f := newStreakStore([]store.Wave{closing}, map[uuid.UUID][]models.UserID{})
	runStreakReminders(context.Background(), f, now)

	if len(f.created) != 0 {
		t.Fatal("warned somebody about the first wave ever")
	}
}
