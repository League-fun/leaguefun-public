/**
 * ABIs for the on-chain surface the app touches. Hand-written from
 * `packages/contracts/src/Gateway.sol` and `src/interfaces/IGateway.sol`.
 *
 * One voucher layout, never a per-network fork (invariant 6): this repo's
 * `IGateway.Voucher` has ten fields including `initialPrizepool`. The field
 * list determines both the function selector and the EIP-712 typehash, so an
 * extra or missing field does not mis-decode — it reverts.
 */

/** `IGateway.Voucher` — the exact field order the contract hashes over. */
export const VOUCHER_COMPONENTS = [
  { name: "caller", type: "address" },
  { name: "leagueId", type: "uint256" },
  { name: "functionSelector", type: "bytes4" },
  { name: "nonce", type: "uint256" },
  { name: "deadline", type: "uint256" },
  { name: "expectedValue", type: "uint256" },
  { name: "initialPrizepool", type: "uint256" },
  { name: "referrer", type: "address" },
  { name: "referralBps", type: "uint256" },
  { name: "signature", type: "bytes" },
] as const;

/**
 * `IGateway.VoucherV2`, the voucher of a Merkle league: the legacy fields,
 * then `settlementEligibleAt`, then the signature.
 */
export const VOUCHER_V2_COMPONENTS = [
  ...VOUCHER_COMPONENTS.slice(0, -1),
  { name: "settlementEligibleAt", type: "uint64" },
  { name: "signature", type: "bytes" },
] as const;

/** `IGateway.SettlementClaim` — one leaf of a published list. */
const SETTLEMENT_CLAIM_COMPONENTS = [
  { name: "leagueId", type: "uint256" },
  { name: "index", type: "uint256" },
  { name: "account", type: "address" },
  { name: "amount", type: "uint256" },
  { name: "proof", type: "bytes32[]" },
] as const;

export const gatewayAbi = [
  {
    type: "function",
    name: "applyLeagueV2",
    stateMutability: "nonpayable",
    inputs: [
      { name: "leagueId", type: "uint256" },
      { name: "voucher", type: "tuple", components: VOUCHER_V2_COMPONENTS },
    ],
    outputs: [],
  },
  {
    type: "function",
    name: "createLeagueV2",
    stateMutability: "nonpayable",
    inputs: [
      { name: "voucher", type: "tuple", components: VOUCHER_V2_COMPONENTS },
    ],
    outputs: [{ name: "leagueId", type: "uint256" }],
  },
  {
    // Pays each leaf's account, whoever sends it; one bad leaf reverts all.
    type: "function",
    name: "claimSettlements",
    stateMutability: "nonpayable",
    inputs: [
      {
        name: "claims",
        type: "tuple[]",
        components: SETTLEMENT_CLAIM_COMPONENTS,
      },
    ],
    outputs: [],
  },
  {
    type: "function",
    name: "isSettlementClaimed",
    stateMutability: "view",
    inputs: [
      { name: "leagueId", type: "uint256" },
      { name: "index", type: "uint256" },
    ],
    outputs: [{ name: "", type: "bool" }],
  },
  {
    type: "function",
    name: "applyLeague",
    stateMutability: "nonpayable",
    inputs: [
      { name: "leagueId", type: "uint256" },
      { name: "voucher", type: "tuple", components: VOUCHER_COMPONENTS },
    ],
    outputs: [],
  },
  {
    type: "function",
    name: "createLeague",
    stateMutability: "nonpayable",
    inputs: [
      { name: "voucher", type: "tuple", components: VOUCHER_COMPONENTS },
    ],
    outputs: [{ name: "", type: "uint256" }],
  },
  {
    type: "function",
    name: "claim",
    stateMutability: "nonpayable",
    inputs: [],
    outputs: [],
  },
  {
    type: "function",
    name: "claimReferral",
    stateMutability: "nonpayable",
    inputs: [],
    outputs: [],
  },
  {
    // Solidity spells it `buyPRO` — the selector is case-sensitive. Reverts
    // with InvalidProAmount() unless `amount == proPrice()`.
    type: "function",
    name: "buyPRO",
    stateMutability: "nonpayable",
    inputs: [{ name: "amount", type: "uint256" }],
    outputs: [],
  },
  {
    type: "function",
    name: "getLeague",
    stateMutability: "view",
    inputs: [{ name: "leagueId", type: "uint256" }],
    outputs: [
      {
        name: "",
        type: "tuple",
        components: [
          { name: "id", type: "uint256" },
          { name: "prizepool", type: "uint256" },
          { name: "players", type: "address[]" },
          { name: "status", type: "uint8" },
        ],
      },
    ],
  },
  {
    type: "function",
    name: "getClaimable",
    stateMutability: "view",
    inputs: [{ name: "player", type: "address" }],
    outputs: [{ name: "", type: "uint256" }],
  },
  {
    type: "function",
    name: "getNonce",
    stateMutability: "view",
    inputs: [{ name: "addr", type: "address" }],
    outputs: [{ name: "", type: "uint256" }],
  },
  {
    type: "function",
    name: "isPlayerInLeague",
    stateMutability: "view",
    inputs: [
      { name: "leagueId", type: "uint256" },
      { name: "player", type: "address" },
    ],
    outputs: [{ name: "", type: "bool" }],
  },
  {
    type: "function",
    name: "paymentToken",
    stateMutability: "view",
    inputs: [],
    outputs: [{ name: "", type: "address" }],
  },
  {
    type: "function",
    name: "proPrice",
    stateMutability: "view",
    inputs: [],
    outputs: [{ name: "", type: "uint256" }],
  },
  {
    type: "function",
    name: "referralClaimable",
    stateMutability: "view",
    inputs: [{ name: "referrer", type: "address" }],
    outputs: [{ name: "", type: "uint256" }],
  },
  {
    // OpenZeppelin PausableUpgradeable. Pause freezes every user money path, claims
    // included, so the claim preflight reads this and shows "claims are paused"
    // rather than a generic revert.
    type: "function",
    name: "paused",
    stateMutability: "view",
    inputs: [],
    outputs: [{ name: "", type: "bool" }],
  },
] as const;

/** `IGateway.LeagueStatus`, in declaration order. */
export const LEAGUE_STATUS = ["active", "completed", "cancelled"] as const;
export type OnChainLeagueStatus = (typeof LEAGUE_STATUS)[number];
