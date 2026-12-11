package merkletree

import (
	"bytes"
	"encoding/hex"
	"math/big"
	"testing"

	"github.com/ethereum/go-ethereum/common"
)

func mustHash(t *testing.T, value string) Hash {
	t.Helper()
	decoded, err := hex.DecodeString(value)
	if err != nil || len(decoded) != 32 {
		t.Fatalf("bad hash %q", value)
	}
	return Hash(decoded)
}

func filled(value byte) [32]byte {
	var word [32]byte
	copy(word[:], bytes.Repeat([]byte{value}, 32))
	return word
}

// The shared vector in docs/protocol/merkle-settlement-v1.md, which the Solana
// program's merkle test also pins.
func TestSharedVector(t *testing.T) {
	entries := []Entry{
		{Account: filled(0x11), Amount: big.NewInt(100)},
		{Account: filled(0x22), Amount: big.NewInt(200)},
		{Account: filled(0x33), Amount: big.NewInt(300)},
	}
	tree, err := Build(entries)
	if err != nil {
		t.Fatal(err)
	}
	leaf0 := tree.levels[0][0]
	if leaf0 != mustHash(t, "b617547bd05654fbc4a3103475b19fd1c56af167254b4fcfd3bb3fbe83b926da") {
		t.Fatalf("leaf 0 = %x", leaf0)
	}
	if tree.levels[0][2] != mustHash(t, "98285e9e05c80b6cf81d4d7d16c0ba6e0c516d0771cc8675a0cf8cf2054944b0") {
		t.Fatalf("leaf 2 = %x", tree.levels[0][2])
	}
	root := tree.Root()
	if root != mustHash(t, "c1b750e8fd7c63916a7ade788282f90178a1676235dc057185b6eb45aa15c7b8") {
		t.Fatalf("root = %x", root)
	}
	for i := range entries {
		proof, err := tree.Proof(uint64(i))
		if err != nil {
			t.Fatal(err)
		}
		if !Verify(proof, root, tree.levels[0][i]) {
			t.Fatalf("proof %d does not verify", i)
		}
	}
	wrong, _ := Leaf(2, filled(0x33), big.NewInt(301))
	proof, _ := tree.Proof(2)
	if Verify(proof, root, wrong) {
		t.Fatal("a changed amount verified")
	}
}

func TestEmptyAndSingleLists(t *testing.T) {
	empty, err := Build(nil)
	if err != nil {
		t.Fatal(err)
	}
	if empty.Root() != (Hash{}) {
		t.Fatal("an empty list must have a zero root")
	}
	if _, err := empty.Proof(0); err == nil {
		t.Fatal("an empty list has no proofs")
	}
	one, _ := Build([]Entry{{Account: filled(1), Amount: big.NewInt(5)}})
	proof, _ := one.Proof(0)
	if len(proof) != 0 || !Verify(proof, one.Root(), one.levels[0][0]) {
		t.Fatal("a single leaf is its own root")
	}
}

func TestEVMAccountMatchesAbiEncode(t *testing.T) {
	address := common.HexToAddress("0x00000000000000000000000000000000000000aa")
	word := EVMAccount(address)
	if word[31] != 0xaa || word[11] != 0 {
		t.Fatalf("account word = %x", word)
	}
}

func TestLeafRejectsOutOfRangeAmounts(t *testing.T) {
	if _, err := Leaf(0, filled(1), big.NewInt(-1)); err == nil {
		t.Fatal("a negative amount was accepted")
	}
	if _, err := Leaf(0, filled(1), new(big.Int).Lsh(big.NewInt(1), 256)); err == nil {
		t.Fatal("an amount above uint256 was accepted")
	}
}

func TestEveryProofVerifiesAcrossSizes(t *testing.T) {
	for size := 1; size <= 17; size++ {
		entries := make([]Entry, size)
		for i := range entries {
			entries[i] = Entry{Account: filled(byte(i + 1)), Amount: big.NewInt(int64(i + 1))}
		}
		tree, _ := Build(entries)
		for i := range entries {
			proof, _ := tree.Proof(uint64(i))
			leaf, _ := Leaf(uint64(i), entries[i].Account, entries[i].Amount)
			if !Verify(proof, tree.Root(), leaf) {
				t.Fatalf("size %d index %d does not verify", size, i)
			}
		}
	}
}
