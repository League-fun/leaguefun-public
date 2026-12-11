// Package prizefile writes each published settlement list as a public JSON file
// (docs/DECISIONS.md 2026-09-23 #18). The publish transaction carries the
// file's keccak256 as its list hash, so anyone holding the file can rebuild
// every proof and check it against the chain. A file names its chain,
// deployment, and league, so the files alone rebuild the settlement tables.
package prizefile

import (
	"bytes"
	"context"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"math/big"
	"os"
	"path/filepath"
	"sort"
	"strings"

	"github.com/League-fun/leaguefun/apps/api/pkg/config"
	"github.com/League-fun/leaguefun/apps/api/pkg/merkletree"
	"github.com/League-fun/leaguefun/apps/api/pkg/solanatx"
	"github.com/ethereum/go-ethereum/common"
	"github.com/ethereum/go-ethereum/crypto"
)

const (
	Version    = 1
	KindPrize  = "prize"
	KindRefund = "refund"
	// Prefix is where every settlement file lives in a store.
	Prefix = "settlements/"
)

type Entry struct {
	Index   uint64 `json:"index"`
	Account string `json:"account"`
	Amount  string `json:"amount"`
}

// Header names a list. Reference is the league on chain: the Gateway league ID
// on an EVM chain, the League account on Solana.
type Header struct {
	Chain        string
	DeploymentID string
	League       string
	Reference    string
	Kind         string
}

// File is the published list. Account is the chain's native text: a lowercase
// 0x address on EVM chains, base58 on Solana.
type File struct {
	Version      int     `json:"version"`
	Chain        string  `json:"chain"`
	DeploymentID string  `json:"deployment_id"`
	League       string  `json:"league"`
	Reference    string  `json:"reference"`
	Kind         string  `json:"kind"`
	Root         string  `json:"root"`
	Total        string  `json:"total"`
	Entries      []Entry `json:"entries"`
}

func (f File) Header() Header {
	return Header{Chain: f.Chain, DeploymentID: f.DeploymentID, League: f.League, Reference: f.Reference, Kind: f.Kind}
}

// Encode returns the file bytes and their keccak256, the list hash. Go's
// encoder writes struct fields in declaration order, so the bytes are stable.
func Encode(file File) ([]byte, [32]byte, error) {
	if file.Version != Version || file.Chain == "" || file.DeploymentID == "" || file.League == "" || file.Reference == "" ||
		(file.Kind != KindPrize && file.Kind != KindRefund) {
		return nil, [32]byte{}, errors.New("prizefile: version, chain, deployment, league, reference, and kind are required")
	}
	total := new(big.Int)
	for i, entry := range file.Entries {
		amount, ok := new(big.Int).SetString(entry.Amount, 10)
		if entry.Index != uint64(i) || !ok || amount.Sign() <= 0 {
			return nil, [32]byte{}, fmt.Errorf("prizefile: entry %d is out of order or has no positive amount", i)
		}
		total.Add(total, amount)
	}
	if total.String() != file.Total {
		return nil, [32]byte{}, fmt.Errorf("prizefile: total %s does not equal the entries' sum %s", file.Total, total)
	}
	data, err := json.Marshal(file)
	if err != nil {
		return nil, [32]byte{}, err
	}
	return data, crypto.Keccak256Hash(data), nil
}

// Row is one leaf: the account as the tree hashes it, and as the file and the
// database write it.
type Row struct {
	Account [32]byte
	Text    string
	Amount  *big.Int
}

// Built is a list ready to store and publish.
type Built struct {
	Tree     merkletree.Tree
	Root     [32]byte
	Total    *big.Int
	Data     []byte
	ListHash [32]byte
}

// Build hashes rows into the tree and encodes the file. The row order is the
// leaf order.
func Build(header Header, rows []Row) (Built, error) {
	entries := make([]merkletree.Entry, len(rows))
	file := File{
		Version: Version, Chain: header.Chain, DeploymentID: header.DeploymentID, League: header.League,
		Reference: header.Reference, Kind: header.Kind, Entries: make([]Entry, len(rows)),
	}
	total := new(big.Int)
	for i, row := range rows {
		entries[i] = merkletree.Entry{Account: row.Account, Amount: row.Amount}
		file.Entries[i] = Entry{Index: uint64(i), Account: row.Text, Amount: row.Amount.String()}
		total.Add(total, row.Amount)
	}
	tree, err := merkletree.Build(entries)
	if err != nil {
		return Built{}, err
	}
	root := tree.Root()
	file.Root, file.Total = "0x"+hex.EncodeToString(root[:]), total.String()
	data, listHash, err := Encode(file)
	if err != nil {
		return Built{}, err
	}
	return Built{Tree: tree, Root: root, Total: total, Data: data, ListHash: listHash}, nil
}

// AccountOf is the tree's 32-byte account for an account's text on a chain.
func AccountOf(chain, text string) ([32]byte, error) {
	switch {
	case strings.HasPrefix(chain, "eip155:") && common.IsHexAddress(text):
		return merkletree.EVMAccount(common.HexToAddress(text)), nil
	case strings.HasPrefix(chain, "solana:"):
		raw, err := solanatx.DecodeBase58(text)
		if err == nil && len(raw) == 32 {
			return [32]byte(raw), nil
		}
	}
	return [32]byte{}, fmt.Errorf("prizefile: %q is not an account on %s", text, chain)
}

// Parse reads a file and rebuilds its list. It refuses a file whose root does
// not match its entries or whose bytes are not the canonical encoding, because
// either one would change the list hash.
func Parse(data []byte) (File, Built, error) {
	var file File
	decoder := json.NewDecoder(bytes.NewReader(data))
	decoder.DisallowUnknownFields()
	if err := decoder.Decode(&file); err != nil {
		return File{}, Built{}, fmt.Errorf("prizefile: %w", err)
	}
	rows := make([]Row, len(file.Entries))
	for i, entry := range file.Entries {
		account, err := AccountOf(file.Chain, entry.Account)
		if err != nil {
			return File{}, Built{}, err
		}
		amount, ok := new(big.Int).SetString(entry.Amount, 10)
		if !ok {
			return File{}, Built{}, fmt.Errorf("prizefile: entry %d has no amount", i)
		}
		rows[i] = Row{Account: account, Text: entry.Account, Amount: amount}
	}
	built, err := Build(file.Header(), rows)
	if err != nil {
		return File{}, Built{}, err
	}
	if !bytes.Equal(built.Data, data) {
		return File{}, Built{}, errors.New("prizefile: the root or the encoding does not match the entries")
	}
	return file, built, nil
}

// Key is the object name:
// settlements/<chain>/<reference on chain>/<league UUID>/<prize|refund>.json.
// A colon in the chain key becomes a hyphen.
func Key(header Header) string {
	return Prefix + strings.ReplaceAll(header.Chain, ":", "-") + "/" + header.Reference + "/" + header.League + "/" + header.Kind + ".json"
}

// Store keeps the files. Put overwrites, because a retry writes the same bytes.
type Store interface {
	Put(ctx context.Context, key string, data []byte) error
	Get(ctx context.Context, key string) ([]byte, error)
	// List returns every key under the prefix, sorted.
	List(ctx context.Context, prefix string) ([]string, error)
}

// Open returns the configured store, or nil when none is named.
func Open(files config.PrizeFiles) Store {
	switch {
	case files.Directory != "":
		return Directory{Root: files.Directory}
	case files.R2Endpoint != "":
		return R2{Endpoint: files.R2Endpoint, Bucket: files.R2Bucket, AccessKeyID: files.R2AccessKeyID, SecretAccessKey: files.R2SecretAccessKey}
	}
	return nil
}

// Directory is the local stack's store.
type Directory struct{ Root string }

func (d Directory) Put(_ context.Context, key string, data []byte) error {
	path := filepath.Join(d.Root, filepath.FromSlash(key))
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		return err
	}
	temporary := path + ".tmp"
	if err := os.WriteFile(temporary, data, 0o644); err != nil {
		return err
	}
	return os.Rename(temporary, path)
}

func (d Directory) Get(_ context.Context, key string) ([]byte, error) {
	return os.ReadFile(filepath.Join(d.Root, filepath.FromSlash(key)))
}

func (d Directory) List(_ context.Context, prefix string) ([]string, error) {
	var keys []string
	err := filepath.WalkDir(d.Root, func(path string, entry fs.DirEntry, err error) error {
		if err != nil || entry.IsDir() || strings.HasSuffix(path, ".tmp") {
			return err
		}
		relative, err := filepath.Rel(d.Root, path)
		if key := filepath.ToSlash(relative); err == nil && strings.HasPrefix(key, prefix) {
			keys = append(keys, key)
		}
		return err
	})
	if errors.Is(err, fs.ErrNotExist) {
		return nil, nil
	}
	sort.Strings(keys)
	return keys, err
}
