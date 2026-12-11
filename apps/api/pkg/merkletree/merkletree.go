// Package merkletree builds the OpenZeppelin standard Merkle tree that both
// chains verify (docs/protocol/merkle-settlement-v1.md): a double-hashed
// (uint256 index, bytes32 account, uint256 amount) leaf and sorted node pairs.
package merkletree

import (
	"bytes"
	"errors"
	"math/big"

	"github.com/ethereum/go-ethereum/common"
	"github.com/ethereum/go-ethereum/crypto"
)

type Hash [32]byte

// Entry is one row of a list. Its position in the list is its leaf index.
type Entry struct {
	Account [32]byte
	Amount  *big.Int
}

// EVMAccount is an address as abi.encode writes it: left-padded to 32 bytes.
func EVMAccount(address common.Address) [32]byte {
	var word [32]byte
	copy(word[12:], address.Bytes())
	return word
}

// Leaf is keccak256(bytes.concat(keccak256(abi.encode(index, account, amount)))).
func Leaf(index uint64, account [32]byte, amount *big.Int) (Hash, error) {
	if amount == nil || amount.Sign() < 0 || amount.BitLen() > 256 {
		return Hash{}, errors.New("merkletree: amount must fit uint256")
	}
	var indexWord, amountWord [32]byte
	new(big.Int).SetUint64(index).FillBytes(indexWord[:])
	amount.FillBytes(amountWord[:])
	inner := crypto.Keccak256(indexWord[:], account[:], amountWord[:])
	return Hash(crypto.Keccak256Hash(inner)), nil
}

// Node is OpenZeppelin's commutativeKeccak256: the smaller hash goes first.
func Node(left, right Hash) Hash {
	if bytes.Compare(left[:], right[:]) > 0 {
		left, right = right, left
	}
	return Hash(crypto.Keccak256Hash(left[:], right[:]))
}

// Tree pairs adjacent nodes level by level; an odd node moves up unchanged.
// Verification does not depend on this layout, only on the node hashing.
type Tree struct {
	levels [][]Hash
}

// Build hashes the entries into a tree. An empty list has a zero root, the
// value both chains accept as "nothing to pay".
func Build(entries []Entry) (Tree, error) {
	leaves := make([]Hash, len(entries))
	for i, entry := range entries {
		leaf, err := Leaf(uint64(i), entry.Account, entry.Amount)
		if err != nil {
			return Tree{}, err
		}
		leaves[i] = leaf
	}
	levels := [][]Hash{leaves}
	for len(levels[len(levels)-1]) > 1 {
		below := levels[len(levels)-1]
		above := make([]Hash, 0, (len(below)+1)/2)
		for i := 0; i < len(below); i += 2 {
			if i+1 < len(below) {
				above = append(above, Node(below[i], below[i+1]))
			} else {
				above = append(above, below[i])
			}
		}
		levels = append(levels, above)
	}
	return Tree{levels: levels}, nil
}

func (t Tree) Root() Hash {
	top := t.levels[len(t.levels)-1]
	if len(top) == 0 {
		return Hash{}
	}
	return top[0]
}

// Proof returns the sibling hashes from the leaf at index up to the root.
func (t Tree) Proof(index uint64) ([]Hash, error) {
	if index >= uint64(len(t.levels[0])) {
		return nil, errors.New("merkletree: index outside the list")
	}
	var proof []Hash
	position := index
	for _, level := range t.levels[:len(t.levels)-1] {
		if sibling := position ^ 1; sibling < uint64(len(level)) {
			proof = append(proof, level[sibling])
		}
		position >>= 1
	}
	return proof, nil
}

// Verify is OpenZeppelin MerkleProof.verify.
func Verify(proof []Hash, root, leaf Hash) bool {
	hash := leaf
	for _, sibling := range proof {
		hash = Node(hash, sibling)
	}
	return hash == root
}
