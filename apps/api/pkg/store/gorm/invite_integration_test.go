package gormstore_test

import (
	"context"
	"errors"
	"fmt"
	"sync"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/League-fun/leaguefun/apps/api/pkg/invites"
	"github.com/League-fun/leaguefun/apps/api/pkg/models"
	"github.com/League-fun/leaguefun/apps/api/pkg/pgarray"
	"github.com/League-fun/leaguefun/apps/api/pkg/quests"
	"github.com/League-fun/leaguefun/apps/api/pkg/referral"
	"github.com/League-fun/leaguefun/apps/api/pkg/store"
	gormstore "github.com/League-fun/leaguefun/apps/api/pkg/store/gorm"
)

// invitePair is an inviter and a friend who signed up with the inviter's
// invite code. Each holds one Base wallet.
type invitePair struct {
	inviter, friend             models.UserID
	inviterWallet, friendWallet string
}

// kpiTestLock is the advisory lock that the kpireport Base transfer tests hold
// (pkg/kpireport/basetransfers_test.go). Those tests read every kpi_wallets row
// and own the global Base cursors while they hold it. The packages run in
// parallel against one database, and these tests commit KPI rows, so they hold
// it too.
const kpiTestLock = 4_807_202_611

var kpiLocked sync.Map

// lockKPITables holds kpiTestLock on a pinned connection until the test ends.
// It runs once per test: a second session would wait on the first forever.
func (f xpFixture) lockKPITables() {
	f.t.Helper()
	if _, held := kpiLocked.LoadOrStore(f.t, true); held {
		return
	}
	sqlDB, err := f.db.DB()
	if err != nil {
		f.t.Fatal(err)
	}
	ctx := context.Background()
	conn, err := sqlDB.Conn(ctx)
	if err != nil {
		f.t.Fatal(err)
	}
	if _, err := conn.ExecContext(ctx, "SELECT pg_advisory_lock($1)", int64(kpiTestLock)); err != nil {
		f.t.Fatal(err)
	}
	f.t.Cleanup(func() {
		_, _ = conn.ExecContext(ctx, "SELECT pg_advisory_unlock($1)", int64(kpiTestLock))
		_ = conn.Close()
		kpiLocked.Delete(f.t)
	})
}

func (f xpFixture) invitePair() invitePair {
	f.t.Helper()
	f.lockKPITables()
	inviter := f.questUser(0)
	pro := models.BadgeTierPro
	if err := f.db.Model(&models.User{}).Where("privy_user_id = ?", inviter).Update("claimed_badge", pro).Error; err != nil {
		f.t.Fatal(err)
	}
	friend := models.UserID("did:privy:friend-" + uuid.NewString()[:12])
	if _, err := f.st.User().CreateInvited(context.Background(), friend, "fr-"+uuid.NewString()[:8], inviter); err != nil {
		f.t.Fatal(err)
	}
	p := invitePair{
		inviter: inviter, friend: friend,
		inviterWallet: fmt.Sprintf("0x%040x", uuid.New().ID()), friendWallet: fmt.Sprintf("0x%040x", uuid.New().ID()+1),
	}
	f.t.Cleanup(func() {
		for _, id := range []models.UserID{friend, inviter} {
			f.db.Exec("DELETE FROM kpi_transfers WHERE user_id = ?", id)
			f.db.Exec("DELETE FROM kpi_wallets WHERE user_id = ?", id)
			f.db.Exec("DELETE FROM kpi_wallet_sync WHERE user_id = ?", id)
			f.db.Exec("DELETE FROM league_participants WHERE user_id = ?", id)
		}
		f.db.Exec("DELETE FROM xp_ledger WHERE user_id = ?", friend)
		f.db.Exec("DELETE FROM notifications WHERE user_id = ?", friend)
		f.db.Exec("DELETE FROM users WHERE privy_user_id = ?", friend)
	})
	return p
}

// covered makes the reporter's view complete: both players synced with their
// wallets, and the Base cursor past every join. It restores the cursor after.
func (f xpFixture) covered(p invitePair) {
	f.t.Helper()
	// The reporter writes the cursor after the sync in the same run.
	now := time.Now().UTC().Add(-time.Second)
	for id, w := range map[models.UserID]string{p.inviter: p.inviterWallet, p.friend: p.friendWallet} {
		f.mustExec("INSERT INTO kpi_wallets (user_id, family, address, synced_at) VALUES (?, 1, ?, ?)", id, w, now)
		f.mustExec("INSERT INTO kpi_wallet_sync (user_id, synced_at, error) VALUES (?, ?, '')", id, now)
	}
	f.setCursor("base:indexed_through", now.Add(24*time.Hour).Format(time.RFC3339))
}

func (f xpFixture) setCursor(key, value string) {
	f.t.Helper()
	var old []models.KPICursor
	f.db.Where("key = ?", key).Find(&old)
	f.mustExec(`INSERT INTO kpi_cursors (key, value, updated_at) VALUES (?, ?, NOW())
		ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = EXCLUDED.updated_at`, key, value)
	f.t.Cleanup(func() {
		if len(old) == 0 {
			f.db.Exec("DELETE FROM kpi_cursors WHERE key = ?", key)
			return
		}
		f.db.Exec("UPDATE kpi_cursors SET value = ?, updated_at = ? WHERE key = ?", old[0].Value, old[0].UpdatedAt, key)
	})
}

func (f xpFixture) mustExec(sql string, args ...any) {
	f.t.Helper()
	if err := f.db.Exec(sql, args...).Error; err != nil {
		f.t.Fatal(err)
	}
}

// plays finishes a league for the friend, joined from the friend's wallet.
func (f xpFixture) plays(p invitePair, mutate func(*models.League)) models.League {
	f.t.Helper()
	league := f.league(mutate)
	if err := f.db.Create(&models.LeagueParticipant{
		LeagueID: league.ID, UserID: p.friend, JoinedAt: time.Now().UTC(), Captain: "bitcoin",
		Players: pgarray.StringArray{"ethereum", "solana", "dogecoin", "ripple"}, WalletAddress: p.friendWallet,
	}).Error; err != nil {
		f.t.Fatal(err)
	}
	f.mustExec("INSERT INTO xp_ledger (user_id, source, ref_id, delta) VALUES (?, 'league', ?, 0)", p.friend, league.ID.String())
	return league
}

func (f xpFixture) sweep(now time.Time, shared ...string) store.InviteSweepResult {
	f.t.Helper()
	res, err := f.st.XP().AwardInviteXP(context.Background(), store.InviteSweep{Now: now, SharedFunders: invites.SharedFunders(shared)})
	if err != nil {
		f.t.Fatal(err)
	}
	return res
}

func (f xpFixture) inviteRows(id models.UserID) (n int64, sum float64) {
	f.t.Helper()
	var row struct {
		N   int64
		Sum float64
	}
	if err := f.db.Raw("SELECT count(*) AS n, coalesce(sum(delta), 0) AS sum FROM xp_ledger WHERE user_id = ? AND source = 'invite'", id).
		Scan(&row).Error; err != nil {
		f.t.Fatal(err)
	}
	return row.N, row.Sum
}

// waitForRepostWaiters returns once n sessions wait on the repost lock. A
// test then proves that a call waits without a fixed sleep.
func (f xpFixture) waitForRepostWaiters(n int64) {
	f.t.Helper()
	deadline := time.Now().Add(5 * time.Second)
	for {
		var waiting int64
		if err := f.db.Raw(`SELECT count(*) FROM pg_locks
			WHERE locktype = 'advisory' AND NOT granted
			  AND database = (SELECT oid FROM pg_database WHERE datname = current_database())
			  AND (classid::bigint << 32 | objid::bigint) = ?`, gormstore.RepostLockKey).Scan(&waiting).Error; err != nil {
			f.t.Fatal(err)
		}
		if waiting >= n {
			return
		}
		if time.Now().After(deadline) {
			f.t.Fatalf("%d sessions wait on the repost lock, want %d", waiting, n)
		}
		time.Sleep(10 * time.Millisecond)
	}
}

func (f xpFixture) userXP(id models.UserID) float64 {
	xp, _ := f.balance(id)
	return xp
}

// The list stops at 200 rows, and Total still counts every friend: the
// Reward Hub hero shows Total, not the length of the list.
func TestInvitedFriendsTotalCountsPastTheLimit(t *testing.T) {
	f := newXPFixture(t)
	inviter := f.questUser(0)
	prefix := "did:privy:cap-" + uuid.NewString()[:8] + "-"
	f.t.Cleanup(func() { f.db.Exec("DELETE FROM users WHERE privy_user_id LIKE ?", prefix+"%") })
	f.mustExec(`INSERT INTO users (privy_user_id, username, invited_by_user_id)
		SELECT ? || g, 'cap-' || substr(md5(? || g), 1, 12), ? FROM generate_series(1, 201) g`, prefix, prefix, inviter)
	friends, err := f.st.XP().InvitedFriends(context.Background(), inviter)
	if err != nil || len(friends) != 200 || friends[0].Total != 201 {
		t.Fatalf("friends: %d rows, total %d, %v", len(friends), friends[0].Total, err)
	}
}

func TestInviteCodeIsMadeOnceAndFindsItsOwner(t *testing.T) {
	f := newXPFixture(t)
	id := f.user(0)
	ctx := context.Background()
	code, err := f.st.XP().EnsureInviteCode(ctx, id)
	if err != nil || !referral.IsValidInviteCodeShape(code) {
		t.Fatalf("code %q, %v", code, err)
	}
	again, err := f.st.XP().EnsureInviteCode(ctx, id)
	if err != nil || again != code {
		t.Fatalf("second read = %q, %v; want %q", again, err, code)
	}
	owner, err := f.st.XP().InviteCodeOwner(ctx, code)
	if err != nil || owner.PrivyUserID != id {
		t.Fatalf("owner = %s, %v", owner.PrivyUserID, err)
	}
	if _, err := f.st.XP().InviteCodeOwner(ctx, "ZZZZZZ"); !f.st.IsErrNotFound(err) {
		t.Fatalf("unknown code = %v", err)
	}
}

// The invite binding never writes referrer_user_id, which every fee path
// reads. The database refuses both codes on one row and a self-invite.
func TestInvitedFriendOfAProInviterHasNoReferrer(t *testing.T) {
	f := newXPFixture(t)
	p := f.invitePair()
	ctx := context.Background()
	friend, err := f.st.User().GetByPrivyID(ctx, p.friend)
	if err != nil {
		t.Fatal(err)
	}
	if friend.ReferrerUserID != nil || friend.InvitedByUserID == nil || *friend.InvitedByUserID != p.inviter {
		t.Fatalf("friend = referrer %v, invited by %v", friend.ReferrerUserID, friend.InvitedByUserID)
	}
	if n, err := f.st.Referral().CountReferees(ctx, p.inviter); err != nil || n != 0 {
		t.Fatalf("CountReferees(inviter) = %d, %v; an invite must not move the fee ladder", n, err)
	}
	if list, err := f.st.Referral().ListReferees(ctx, p.inviter); err != nil || len(list) != 0 {
		t.Fatalf("ListReferees(inviter) = %d, %v", len(list), err)
	}
	if err := f.st.Referral().SetReferrer(ctx, p.friend, p.inviter); !errors.Is(err, store.ErrReferrerAlreadySet) {
		t.Fatalf("SetReferrer on an invited player = %v", err)
	}
	if err := f.db.Exec("UPDATE users SET referrer_user_id = ? WHERE privy_user_id = ?", p.inviter, p.friend).Error; err == nil {
		t.Fatal("users_one_signup_code let one row hold both codes")
	}
	self := models.UserID("did:privy:self-" + uuid.NewString()[:8])
	t.Cleanup(func() { f.db.Exec("DELETE FROM users WHERE privy_user_id = ?", self) })
	if _, err := f.st.User().CreateInvited(ctx, self, "self-"+uuid.NewString()[:8], self); !errors.Is(err, store.ErrSelfReferral) {
		t.Fatalf("self-invite = %v", err)
	}
}

func TestInviteWelcomePaysOnceAfterTheFollowQuest(t *testing.T) {
	f := newXPFixture(t)
	p := f.invitePair()
	now := time.Now()
	f.sweep(now)
	if n, _ := f.inviteRows(p.friend); n != 0 {
		t.Fatal("welcome paid before the follow quest")
	}
	f.mustExec("INSERT INTO xp_ledger (user_id, source, ref_id, delta) VALUES (?, 'quest', ?, 100)", p.friend, quests.RefID("x_follow", 1))
	res := f.sweep(now)
	f.sweep(now)
	if n, sum := f.inviteRows(p.friend); n != 1 || sum != models.InviteFriendXP || f.userXP(p.friend) != models.InviteFriendXP {
		t.Fatalf("welcome rows %d sum %v xp %v", n, sum, f.userXP(p.friend))
	}
	sent := 0
	for _, n := range res.Sent {
		if n.UserID == p.friend {
			sent++
		}
	}
	if sent != 1 {
		t.Fatalf("welcome notifications = %d", sent)
	}
	if n, _ := f.inviteRows(p.inviter); n != 0 {
		t.Fatal("the welcome paid the inviter")
	}
}

// A banned friend gets the welcome row at 0, so the unban does not pay it.
func TestInviteWelcomeOfABannedFriendIsZero(t *testing.T) {
	f := newXPFixture(t)
	p := f.invitePair()
	f.mustExec("UPDATE users SET xp_banned_at = NOW() WHERE privy_user_id = ?", p.friend)
	f.mustExec("INSERT INTO xp_ledger (user_id, source, ref_id, delta) VALUES (?, 'quest', ?, 0)", p.friend, quests.RefID("x_follow", 1))
	f.sweep(time.Now())
	f.mustExec("UPDATE users SET xp_banned_at = NULL WHERE privy_user_id = ?", p.friend)
	f.sweep(time.Now())
	if n, sum := f.inviteRows(p.friend); n != 1 || sum != 0 || f.userXP(p.friend) != 0 {
		t.Fatalf("banned welcome rows %d sum %v xp %v", n, sum, f.userXP(p.friend))
	}
}

func TestInviterPaysOnceAtTheFriendsFirstBarLeague(t *testing.T) {
	f := newXPFixture(t)
	p := f.invitePair()
	f.covered(p)
	// A free league is no bar league: it pays the inviter nothing.
	f.plays(p, func(l *models.League) { l.EntryFee = 0 })
	f.sweep(time.Now())
	if n, _ := f.inviteRows(p.inviter); n != 0 {
		t.Fatal("a free league paid the inviter")
	}
	f.plays(p, nil)

	// Two sweeps at once pay one row: the inviter's row lock orders them.
	var wg sync.WaitGroup
	for range 2 {
		wg.Add(1)
		go func() {
			defer wg.Done()
			_, _ = f.st.XP().AwardInviteXP(context.Background(), store.InviteSweep{Now: time.Now()})
		}()
	}
	wg.Wait()
	f.sweep(time.Now())
	if n, sum := f.inviteRows(p.inviter); n != 1 || sum != models.InviteInviterXP || f.userXP(p.inviter) != models.InviteInviterXP {
		t.Fatalf("inviter rows %d sum %v xp %v", n, sum, f.userXP(p.inviter))
	}
	friends, err := f.st.XP().InvitedFriends(context.Background(), p.inviter)
	if err != nil || len(friends) != 1 || friends[0].Status != store.InviteRewarded {
		t.Fatalf("friends = %+v, %v", friends, err)
	}
	var voids int64
	f.db.Model(&models.InviteVoid{}).Where("friend_user_id = ?", p.friend).Count(&voids)
	if voids != 0 {
		t.Fatal("a paid invite has a void row")
	}
}

// Without the reporter's coverage the invite waits, writes nothing, and is
// counted as stale 48 hours after the league ended.
func TestInviteWaitsForTheReporter(t *testing.T) {
	f := newXPFixture(t)
	p := f.invitePair()
	league := f.plays(p, nil)
	f.covered(p)
	f.setCursor("base:indexed_through", time.Now().UTC().Add(-48*time.Hour).Format(time.RFC3339))
	if res := f.sweep(league.EndTime.Add(time.Hour)); res.StalePending != 0 {
		t.Fatalf("stale = %d one hour after the end", res.StalePending)
	}
	if res := f.sweep(league.EndTime.Add(49 * time.Hour)); res.StalePending < 1 {
		t.Fatal("a 49-hour pending invite was not reported")
	}
	friends, _ := f.st.XP().InvitedFriends(context.Background(), p.inviter)
	if n, _ := f.inviteRows(p.inviter); n != 0 || len(friends) != 1 || friends[0].Status != store.InvitePlayed {
		t.Fatalf("pending invite: rows %d, friends %+v", n, friends)
	}
}

// A shared funder voids the reward. An admin approval pays it once; it refuses
// a second approval and a banned inviter.
func TestSameFunderVoidsAndAnAdminApproves(t *testing.T) {
	f := newXPFixture(t)
	p := f.invitePair()
	f.covered(p)
	funder := fmt.Sprintf("0x%040x", uuid.New().ID()+7)
	early := time.Now().UTC().Add(-72 * time.Hour)
	f.mustExec(`INSERT INTO kpi_transfers (family, tx_id, idx, user_id, wallet, counterparty, direction, amount, block_time)
		VALUES (1, ?, 0, ?, ?, ?, 'deposit', 5000000, ?), (1, ?, 0, ?, ?, ?, 'deposit', 9000000, ?)`,
		"0xf-"+uuid.NewString(), p.friend, p.friendWallet, funder, early,
		"0xi-"+uuid.NewString(), p.inviter, p.inviterWallet, funder, early)
	f.plays(p, nil)

	f.sweep(time.Now(), funder)
	if n, _ := f.inviteRows(p.inviter); n != 1 {
		t.Fatal("the shared-funder exemption did not pay")
	}
	// Reset the pay and run without the exemption.
	f.mustExec("DELETE FROM xp_ledger WHERE user_id = ? AND source = 'invite'", p.inviter)
	f.mustExec("UPDATE users SET xp = 0 WHERE privy_user_id = ?", p.inviter)

	f.sweep(time.Now())
	var void models.InviteVoid
	if err := f.db.Where("friend_user_id = ?", p.friend).Take(&void).Error; err != nil || void.Reason != models.InviteVoidSameFunder {
		t.Fatalf("void = %+v, %v", void, err)
	}
	if n, _ := f.inviteRows(p.inviter); n != 0 {
		t.Fatal("a void invite paid")
	}
	f.sweep(time.Now())
	friends, _ := f.st.XP().InvitedFriends(context.Background(), p.inviter)
	if len(friends) != 1 || friends[0].Status != store.InviteInReview {
		t.Fatalf("friends = %+v", friends)
	}
	rows, err := f.st.XP().InviteVoids(context.Background(), false, 500)
	found := false
	for _, r := range rows {
		found = found || (r.FriendUserID == p.friend && r.InviterUserID == p.inviter)
	}
	if err != nil || !found {
		t.Fatalf("InviteVoids did not list the void: %v", err)
	}

	ctx := context.Background()
	f.mustExec("UPDATE users SET xp_banned_at = NOW() WHERE privy_user_id = ?", p.inviter)
	if _, err := f.st.XP().ApproveInvite(ctx, p.friend, "ops"); !errors.Is(err, store.ErrXPBanned) {
		t.Fatalf("approve with a banned inviter = %v", err)
	}
	f.mustExec("UPDATE users SET xp_banned_at = NULL WHERE privy_user_id = ?", p.inviter)
	n, err := f.st.XP().ApproveInvite(ctx, p.friend, "ops")
	if err != nil || n.UserID != p.inviter {
		t.Fatalf("approve = %+v, %v", n, err)
	}
	if _, err := f.st.XP().ApproveInvite(ctx, p.friend, "ops"); !errors.Is(err, store.ErrInviteNotVoid) {
		t.Fatalf("second approve = %v", err)
	}
	f.sweep(time.Now())
	if rows, sum := f.inviteRows(p.inviter); rows != 1 || sum != models.InviteInviterXP || f.userXP(p.inviter) != models.InviteInviterXP {
		t.Fatalf("after approval rows %d sum %v xp %v", rows, sum, f.userXP(p.inviter))
	}
}

func TestSharedWalletAndBannedInviterVoid(t *testing.T) {
	f := newXPFixture(t)
	p := f.invitePair()
	f.covered(p)
	// The inviter once joined from the friend's wallet.
	other := f.league(nil)
	f.mustExec(`INSERT INTO league_participants (league_id, user_id, joined_at, captain, players, wallet_address)
		VALUES (?, ?, NOW(), 'bitcoin', '{ethereum,solana,dogecoin,ripple}', ?)`, other.ID, p.inviter, p.friendWallet)
	f.plays(p, nil)
	f.sweep(time.Now())
	var void models.InviteVoid
	if err := f.db.Where("friend_user_id = ?", p.friend).Take(&void).Error; err != nil || void.Reason != models.InviteVoidSharedWallet {
		t.Fatalf("void = %+v, %v", void, err)
	}

	g := newXPFixture(t)
	q := g.invitePair()
	g.covered(q)
	g.mustExec("UPDATE users SET xp_banned_at = NOW() WHERE privy_user_id = ?", q.inviter)
	g.plays(q, nil)
	g.sweep(time.Now())
	var banned models.InviteVoid
	if err := g.db.Where("friend_user_id = ?", q.friend).Take(&banned).Error; err != nil || banned.Reason != models.InviteVoidBanned {
		t.Fatalf("banned void = %+v, %v", banned, err)
	}
}

func TestRepostPostReplacementAndClaim(t *testing.T) {
	f := newXPFixture(t)
	ctx := context.Background()
	base := time.Now().UnixNano()
	older, newer := base, base+10
	t.Cleanup(func() { f.db.Exec("DELETE FROM repost_posts WHERE tweet_id IN (?, ?, ?)", older, newer, base+5) })

	if ok, err := f.st.XP().OfferRepostPost(ctx, models.RepostPost{TweetID: older, URL: "https://x.com/Leaguedotfun/status/1"}); err != nil || !ok {
		t.Fatalf("offer older = %v, %v", ok, err)
	}
	if ok, err := f.st.XP().OfferRepostPost(ctx, models.RepostPost{TweetID: newer, URL: "https://x.com/Leaguedotfun/status/2"}); err != nil || !ok {
		t.Fatalf("offer newer = %v, %v", ok, err)
	}
	// An older post that the poll sees again, as after a delete, changes nothing.
	if ok, err := f.st.XP().OfferRepostPost(ctx, models.RepostPost{TweetID: base + 5, URL: "u"}); err != nil || ok {
		t.Fatalf("offer between = %v, %v", ok, err)
	}
	cur, err := f.st.XP().CurrentRepostPost(ctx)
	if err != nil || cur == nil || cur.TweetID != newer || cur.Source != models.RepostSourceAuto {
		t.Fatalf("current = %+v, %v", cur, err)
	}

	id := f.questUser(0)
	q := f.quest("repost")
	pay := []quests.Pay{{Level: int(older), XP: q.XP}}
	claim := store.QuestClaim{UserID: id, Quest: q, Pay: pay, PostID: older}
	if _, _, err := f.st.XP().ClaimQuest(ctx, claim); !errors.Is(err, store.ErrQuestPostReplaced) {
		t.Fatalf("claim of a replaced post = %v", err)
	}

	// The admin override makes the older post current again.
	if _, err := f.st.XP().SetRepostPost(ctx, models.RepostPost{TweetID: older, URL: "https://x.com/Leaguedotfun/status/1", SetBy: "ops"}); err != nil {
		t.Fatal(err)
	}
	if cur, _ := f.st.XP().CurrentRepostPost(ctx); cur == nil || cur.TweetID != older || cur.Source != models.RepostSourceAdmin {
		t.Fatalf("after override = %+v", cur)
	}
	paid, _, err := f.st.XP().ClaimQuest(ctx, claim)
	if err != nil || paid != q.XP {
		t.Fatalf("claim = %v, %v", paid, err)
	}
	if _, _, err := f.st.XP().ClaimQuest(ctx, claim); !errors.Is(err, store.ErrQuestClaimed) {
		t.Fatalf("second claim = %v", err)
	}
	facts, err := f.st.XP().QuestFacts(ctx, models.User{PrivyUserID: id})
	if err != nil || facts.Repost == nil || facts.Repost.TweetID != older || !facts.Paid["repost"][int(older)] {
		t.Fatalf("facts = %+v, %v", facts, err)
	}
	// The history names the quest; the ref holds the tweet ID.
	rows, _, err := f.st.XP().XPHistory(ctx, id, nil, 10)
	if err != nil || len(rows) != 1 || rows[0].QuestTitle == nil || rows[0].RefID != quests.RefID("repost", int(older)) {
		t.Fatalf("history = %+v, %v", rows, err)
	}
}

// A pending invite stays due. The sweep pages past it, so a full batch of
// pending invites never starves a later one.
func TestPendingInvitesDoNotStarveLaterOnes(t *testing.T) {
	f := newXPFixture(t)
	t.Cleanup(gormstore.SetInviteSweepBatch(1))
	a, b := f.invitePair(), f.invitePair()
	if b.friend < a.friend {
		a, b = b, a
	}
	f.covered(a)
	f.covered(b)
	f.plays(a, nil)
	f.plays(b, nil)
	// The first friend's wallets have no clean sync, so that invite waits.
	f.mustExec("DELETE FROM kpi_wallet_sync WHERE user_id = ?", a.friend)
	f.sweep(time.Now())
	if rows, _ := f.inviteRows(a.inviter); rows != 0 {
		t.Fatalf("the pending invite paid %d rows", rows)
	}
	if rows, _ := f.inviteRows(b.inviter); rows != 1 {
		t.Fatalf("the invite after a pending one paid %d rows, want 1", rows)
	}
}

// A post change waits for a claim in flight, so the claim never pays a post
// that a newer one replaced before it committed (docs/DECISIONS.md, 2026-11-21).
func TestRepostPostChangeWaitsForAClaim(t *testing.T) {
	f := newXPFixture(t)
	ctx := context.Background()
	id := time.Now().UnixNano()
	t.Cleanup(func() { f.db.Exec("DELETE FROM repost_posts WHERE tweet_id IN (?, ?)", id, id+1) })
	claim := f.db.Begin()
	if err := gormstore.LockRepostPosts(claim, true); err != nil {
		t.Fatal(err)
	}
	done := make(chan error, 2)
	go func() {
		_, err := f.st.XP().OfferRepostPost(ctx, models.RepostPost{TweetID: id, URL: "u"})
		done <- err
	}()
	go func() {
		_, err := f.st.XP().SetRepostPost(ctx, models.RepostPost{TweetID: id + 1, URL: "u", SetBy: "ops"})
		done <- err
	}()
	f.waitForRepostWaiters(2)
	select {
	case err := <-done:
		t.Fatalf("a post change finished while a claim held the lock: %v", err)
	default:
	}
	if err := claim.Commit().Error; err != nil {
		t.Fatal(err)
	}
	for range 2 {
		select {
		case err := <-done:
			if err != nil {
				t.Fatal(err)
			}
		case <-time.After(5 * time.Second):
			t.Fatal("a post change still waits after the claim committed")
		}
	}
}

// A Transfer log of 0 moves no USDC, so a 0 transfer between the two players
// does not void the invite.
func TestAZeroTransferDoesNotVoid(t *testing.T) {
	f := newXPFixture(t)
	p := f.invitePair()
	f.covered(p)
	f.mustExec(`INSERT INTO kpi_transfers (family, tx_id, idx, user_id, wallet, counterparty, direction, amount, block_time)
		VALUES (1, ?, 0, ?, ?, ?, 'deposit', 0, ?)`,
		"0xz-"+uuid.NewString(), p.friend, p.friendWallet, p.inviterWallet, time.Now().UTC().Add(-time.Hour))
	f.plays(p, nil)
	f.sweep(time.Now())
	if n, _ := f.inviteRows(p.inviter); n != 1 {
		t.Fatalf("a 0 transfer stopped the pay: %d rows", n)
	}
}

// An admin post ID above every real post does not stop the poll.
func TestAHighAdminPostDoesNotStopThePoll(t *testing.T) {
	f := newXPFixture(t)
	ctx := context.Background()
	id := time.Now().UnixNano()
	high := id + 1_000_000
	t.Cleanup(func() { f.db.Exec("DELETE FROM repost_posts WHERE tweet_id IN (?, ?)", id, high) })
	if _, err := f.st.XP().SetRepostPost(ctx, models.RepostPost{TweetID: high, URL: "u", SetBy: "ops"}); err != nil {
		t.Fatal(err)
	}
	if ok, err := f.st.XP().OfferRepostPost(ctx, models.RepostPost{TweetID: id, URL: "u"}); err != nil || !ok {
		t.Fatalf("offer after a high admin post = %v, %v", ok, err)
	}
	if cur, _ := f.st.XP().CurrentRepostPost(ctx); cur == nil || cur.TweetID != id {
		t.Fatalf("current = %+v, want the polled post", cur)
	}
	// The poll then sees the admin's post: it is marked polled, not activated.
	if ok, err := f.st.XP().OfferRepostPost(ctx, models.RepostPost{TweetID: high, URL: "u"}); err != nil || ok {
		t.Fatalf("offer of the admin post = %v, %v", ok, err)
	}
	var polled bool
	f.db.Raw("SELECT polled FROM repost_posts WHERE tweet_id = ?", high).Scan(&polled)
	if cur, _ := f.st.XP().CurrentRepostPost(ctx); cur == nil || cur.TweetID != id || !polled {
		t.Fatalf("current = %+v, polled = %v", cur, polled)
	}
}

// The poll searches from its mark. An admin's post typed above every real
// ID does not move the mark, or the poll would never see a real post again.
func TestRepostPollMarkCountsOnlyPolledPosts(t *testing.T) {
	f := newXPFixture(t)
	ctx := context.Background()
	id := time.Now().UnixNano()
	high := id + 1_000_000_000_000_000
	t.Cleanup(func() { f.db.Exec("DELETE FROM repost_posts WHERE tweet_id IN (?, ?)", id, high) })
	if ok, err := f.st.XP().OfferRepostPost(ctx, models.RepostPost{TweetID: id, URL: "u"}); err != nil || !ok {
		t.Fatalf("offer = %v, %v", ok, err)
	}
	if _, err := f.st.XP().SetRepostPost(ctx, models.RepostPost{TweetID: high, URL: "u", SetBy: "ops"}); err != nil {
		t.Fatal(err)
	}
	mark, err := f.st.XP().RepostPollMark(ctx)
	if err != nil || mark < id || mark >= high {
		t.Fatalf("mark = %d, %v; want at least %d and below the admin post %d", mark, err, id, high)
	}
}

// An admin override of a polled post keeps it as the poll's high-water mark,
// so an older post never comes back after the newest one is deleted.
func TestAnAdminOverrideKeepsThePollMark(t *testing.T) {
	f := newXPFixture(t)
	ctx := context.Background()
	id := time.Now().UnixNano()
	t.Cleanup(func() { f.db.Exec("DELETE FROM repost_posts WHERE tweet_id IN (?, ?)", id, id-1) })
	if ok, err := f.st.XP().OfferRepostPost(ctx, models.RepostPost{TweetID: id, URL: "u"}); err != nil || !ok {
		t.Fatalf("offer = %v, %v", ok, err)
	}
	if _, err := f.st.XP().SetRepostPost(ctx, models.RepostPost{TweetID: id, URL: "u", SetBy: "ops"}); err != nil {
		t.Fatal(err)
	}
	if ok, err := f.st.XP().OfferRepostPost(ctx, models.RepostPost{TweetID: id - 1, URL: "u"}); err != nil || ok {
		t.Fatalf("offer of an older post = %v, %v", ok, err)
	}
}

// A cursor that the reporter wrote before a player's last wallet sync does not
// cover the invite: the sync may have found a wallet that is not indexed yet.
func TestACursorBeforeTheSyncWaits(t *testing.T) {
	f := newXPFixture(t)
	p := f.invitePair()
	f.covered(p)
	f.mustExec("UPDATE kpi_wallet_sync SET synced_at = NOW() + interval '1 hour' WHERE user_id = ?", p.friend)
	f.plays(p, nil)
	f.sweep(time.Now())
	if n, _ := f.inviteRows(p.inviter); n != 0 {
		t.Fatalf("a stale cursor paid %d rows", n)
	}
	var voids int64
	f.db.Model(&models.InviteVoid{}).Where("friend_user_id = ?", p.friend).Count(&voids)
	if voids != 0 {
		t.Fatal("a stale cursor voided the invite")
	}
}

// A claim waits for a post change in flight and then sees the newer post, so
// it answers 409 and pays nothing.
func TestARepostClaimWaitsForAPostChange(t *testing.T) {
	f := newXPFixture(t)
	ctx := context.Background()
	id := time.Now().UnixNano()
	t.Cleanup(func() { f.db.Exec("DELETE FROM repost_posts WHERE tweet_id IN (?, ?)", id, id+1) })
	if ok, err := f.st.XP().OfferRepostPost(ctx, models.RepostPost{TweetID: id, URL: "u"}); err != nil || !ok {
		t.Fatalf("offer = %v, %v", ok, err)
	}
	user := f.questUser(0)
	q := f.quest("repost")
	change := f.db.Begin()
	if err := gormstore.LockRepostPosts(change, false); err != nil {
		t.Fatal(err)
	}
	done := make(chan error, 1)
	go func() {
		_, _, err := f.st.XP().ClaimQuest(ctx, store.QuestClaim{
			UserID: user, Quest: q, Pay: []quests.Pay{{Level: int(id), XP: q.XP}}, PostID: id,
		})
		done <- err
	}()
	f.waitForRepostWaiters(1)
	select {
	case err := <-done:
		t.Fatalf("the claim finished while a post change held the lock: %v", err)
	default:
	}
	if err := change.Exec(`INSERT INTO repost_posts (tweet_id, url, source, polled, activated_at, set_by)
		VALUES (?, 'u', 'auto', true, NOW(), '')`, id+1).Error; err != nil {
		t.Fatal(err)
	}
	if err := change.Commit().Error; err != nil {
		t.Fatal(err)
	}
	select {
	case err := <-done:
		if !errors.Is(err, store.ErrQuestPostReplaced) {
			t.Fatalf("claim = %v, want the post replaced", err)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("the claim still waits after the post change committed")
	}
}
