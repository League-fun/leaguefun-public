//! OpenZeppelin standard Merkle tree over (uint256 index, bytes32 account,
//! uint256 amount), so Base, Solana, and the server share one convention
//! (docs/protocol/merkle-settlement-v1.md).

use solana_keccak_hasher::hashv;

pub type Hash = [u8; 32];

/// `keccak256(bytes.concat(keccak256(abi.encode(index, account, amount))))`.
pub fn leaf(index: u64, account: &[u8; 32], amount: u64) -> Hash {
    let mut index_word = [0_u8; 32];
    index_word[24..].copy_from_slice(&index.to_be_bytes());
    let mut amount_word = [0_u8; 32];
    amount_word[24..].copy_from_slice(&amount.to_be_bytes());
    let inner = hashv(&[&index_word, account, &amount_word]).to_bytes();
    hashv(&[&inner]).to_bytes()
}

/// OpenZeppelin `Hashes.commutativeKeccak256`: the smaller hash goes first.
pub fn node(left: &Hash, right: &Hash) -> Hash {
    if left <= right {
        hashv(&[left, right]).to_bytes()
    } else {
        hashv(&[right, left]).to_bytes()
    }
}

/// OpenZeppelin `MerkleProof.verify`.
pub fn verify(proof: &[Hash], root: &Hash, leaf: Hash) -> bool {
    proof
        .iter()
        .fold(leaf, |hash, sibling| node(&hash, sibling))
        == *root
}

#[cfg(test)]
mod tests {
    use super::*;

    fn hex32(value: &str) -> Hash {
        let bytes: Vec<u8> = (0..value.len())
            .step_by(2)
            .map(|i| u8::from_str_radix(&value[i..i + 2], 16).unwrap())
            .collect();
        bytes.try_into().unwrap()
    }

    // The shared vector in docs/protocol/merkle-settlement-v1.md, computed with
    // cast over abi.encode and OpenZeppelin's sorted-pair hashing.
    #[test]
    fn matches_the_shared_openzeppelin_vector() {
        let leaves = [
            leaf(0, &[0x11; 32], 100),
            leaf(1, &[0x22; 32], 200),
            leaf(2, &[0x33; 32], 300),
        ];
        assert_eq!(leaves[0], hex32(LEAF_0));
        let left = node(&leaves[0], &leaves[1]);
        let root = node(&left, &leaves[2]);
        assert_eq!(root, hex32(ROOT));
        assert!(verify(&[leaves[1], leaves[2]], &root, leaves[0]));
        assert!(verify(&[leaves[0], leaves[2]], &root, leaves[1]));
        assert!(verify(&[left], &root, leaves[2]));
        assert!(!verify(&[left], &root, leaf(2, &[0x33; 32], 301)));
        assert!(!verify(&[], &root, leaves[0]));
    }

    const LEAF_0: &str = "b617547bd05654fbc4a3103475b19fd1c56af167254b4fcfd3bb3fbe83b926da";
    const ROOT: &str = "c1b750e8fd7c63916a7ade788282f90178a1676235dc057185b6eb45aa15c7b8";
}
