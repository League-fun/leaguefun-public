package main

import (
	"bytes"
	"context"
	"fmt"
	"time"

	"github.com/League-fun/leaguefun/apps/api/pkg/models"
	"github.com/League-fun/leaguefun/apps/api/pkg/prizefile"
	"github.com/google/uuid"
)

type chainPublication struct {
	Root     [32]byte
	Kind     uint8
	Total    string
	ListHash [32]byte
	Settled  bool
}

// chainSettlements reads every value committed by a league's publication.
type chainRoots interface {
	Publication(ctx context.Context, league models.League) (chainPublication, error)
}

type settlementRows interface {
	GetList(ctx context.Context, leagueID models.LeagueID) (*models.SettlementList, error)
	SaveList(ctx context.Context, list models.SettlementList, leaves []models.SettlementLeaf) error
	MarkPublished(ctx context.Context, leagueID models.LeagueID, kind uint8, root []byte, total string, listHash []byte, txHash string, at time.Time) (bool, error)
	MarkOffsite(ctx context.Context, leagueID models.LeagueID, listHash []byte, at time.Time) (bool, error)
}

type leagueReader interface {
	GetByID(ctx context.Context, id models.LeagueID, user *models.User) (models.League, error)
}

type restorer struct {
	files   prizefile.Store
	leagues leagueReader
	rows    settlementRows
	chain   chainRoots
	apply   bool
	now     func() time.Time
}

// restoredTx marks a publish whose transaction the file cannot name. The chain
// holds the same root, which is what the claim path needs.
const restoredTx = "restored-from-offsite"

type outcome struct {
	Key    string `json:"key"`
	League string `json:"league,omitempty"`
	Status string `json:"status"`
	Reason string `json:"reason,omitempty"`
}

// restore rebuilds one list from its file. It writes only a file that parses,
// sits at its own key, names a league the database holds, and agrees with the
// chain; it never replaces a list the database already holds.
func (r restorer) restore(ctx context.Context, key string) outcome {
	skip := func(league, reason string) outcome {
		return outcome{Key: key, League: league, Status: "skipped", Reason: reason}
	}
	data, err := r.files.Get(ctx, key)
	if err != nil {
		return skip("", err.Error())
	}
	file, built, err := prizefile.Parse(data)
	if err != nil {
		return skip("", err.Error())
	}
	if prizefile.Key(file.Header()) != key {
		return skip(file.League, "the file does not sit at its own key")
	}
	id, err := uuid.Parse(file.League)
	if err != nil {
		return skip(file.League, "the league is not a UUID")
	}
	league, err := r.leagues.GetByID(ctx, id, nil)
	if err != nil {
		return skip(file.League, "the database holds no such league")
	}
	if league.DeploymentID != file.DeploymentID {
		return skip(file.League, "the league is on another deployment")
	}
	publication, err := r.chain.Publication(ctx, league)
	if err != nil {
		return skip(file.League, "read the chain: "+err.Error())
	}
	kind := models.SettlementKindPrize
	if file.Kind == prizefile.KindRefund {
		kind = models.SettlementKindRefund
	}
	if publication.Settled && (publication.Root != built.Root || publication.Kind != kind || publication.Total != built.Total.String() || publication.ListHash != built.ListHash) {
		return skip(file.League, "the chain published another list")
	}
	existing, err := r.rows.GetList(ctx, id)
	switch {
	case err != nil:
		return skip(file.League, err.Error())
	case existing != nil && bytes.Equal(existing.ListHash, built.ListHash[:]):
		return r.resume(ctx, key, file.League, existing, built, publication.Settled)
	case existing != nil:
		return skip(file.League, "the database holds another list")
	case !r.apply:
		return outcome{Key: key, League: file.League, Status: "would restore"}
	}
	if err := r.write(ctx, id, file, built, publication.Settled); err != nil {
		return skip(file.League, err.Error())
	}
	return outcome{Key: key, League: file.League, Status: "restored"}
}

func (r restorer) write(ctx context.Context, id models.LeagueID, file prizefile.File, built prizefile.Built, published bool) error {
	list := models.SettlementList{
		LeagueID: id, Kind: models.SettlementKindPrize, Root: built.Root[:], Total: built.Total.String(), ListHash: built.ListHash[:],
	}
	if file.Kind == prizefile.KindRefund {
		list.Kind = models.SettlementKindRefund
	}
	leaves := make([]models.SettlementLeaf, len(file.Entries))
	for i, entry := range file.Entries {
		leaves[i] = models.SettlementLeaf{LeagueID: id, LeafIndex: entry.Index, Account: entry.Account, Amount: entry.Amount}
	}
	if err := r.rows.SaveList(ctx, list, leaves); err != nil {
		return err
	}
	return r.mark(ctx, id, list.Kind, built, published, true)
}

// resume completes the marks of a list an earlier run saved but did not finish
// marking: the list and the marks commit separately.
func (r restorer) resume(ctx context.Context, key, league string, existing *models.SettlementList, built prizefile.Built, settled bool) outcome {
	publish, offsite := settled && existing.PublishTx == nil, existing.OffsiteAt == nil
	switch {
	case !publish && !offsite:
		return outcome{Key: key, League: league, Status: "present"}
	case !r.apply:
		return outcome{Key: key, League: league, Status: "would complete"}
	}
	if err := r.mark(ctx, existing.LeagueID, existing.Kind, built, publish, offsite); err != nil {
		return outcome{Key: key, League: league, Status: "skipped", Reason: err.Error()}
	}
	return outcome{Key: key, League: league, Status: "completed"}
}

func (r restorer) mark(ctx context.Context, id models.LeagueID, kind uint8, built prizefile.Built, published, offsite bool) error {
	now := r.now()
	if published {
		if _, err := r.rows.MarkPublished(ctx, id, kind, built.Root[:], built.Total.String(), built.ListHash[:], restoredTx, now); err != nil {
			return fmt.Errorf("mark published: %w", err)
		}
	}
	if offsite {
		if _, err := r.rows.MarkOffsite(ctx, id, built.ListHash[:], now); err != nil {
			return fmt.Errorf("mark off-site: %w", err)
		}
	}
	return nil
}
