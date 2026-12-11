// SPDX-License-Identifier: BUSL-1.1
pragma solidity ^0.8.24;

interface IGateway {
    // Enums
    enum LeagueStatus {
        Active,
        Completed,
        Cancelled
    }

    /// @dev Zero is Legacy, so every league created before the upgrade reads as Legacy
    ///      without a write. Only `createLeagueV2` stores Merkle.
    enum SettlementMode {
        Legacy,
        Merkle
    }

    // Structs
    struct League {
        uint256 id;
        uint256 prizepool;
        address[] players;
        LeagueStatus status;
    }

    struct Voucher {
        address caller;
        uint256 leagueId;
        bytes4 functionSelector;
        uint256 nonce;
        uint256 deadline;
        // createLeague: MUST be 0. applyLeague: entry fee (may be 0 → free).
        uint256 expectedValue;
        // createLeague only: seed from the contract's excess USDC balance.
        // MUST be 0 on any other function.
        uint256 initialPrizepool;
        address referrer; // 0x0 if no referral
        uint256 referralBps;
        bytes signature;
    }

    /// @dev One type for `createLeagueV2` and `applyLeagueV2`; `functionSelector` separates them.
    ///      Only create reads `settlementEligibleAt`.
    struct VoucherV2 {
        address caller;
        uint256 leagueId;
        bytes4 functionSelector;
        uint256 nonce;
        uint256 deadline;
        uint256 expectedValue;
        uint256 initialPrizepool;
        address referrer;
        uint256 referralBps;
        uint64 settlementEligibleAt;
        bytes signature;
    }

    /// @dev A Merkle league's settlement: one published root and total, for prizes
    ///      after completion or for refunds after cancellation (DECISIONS 2026-09-23 #17).
    struct MerkleLeague {
        SettlementMode mode;
        uint64 settlementEligibleAt;
        bool settled;
        bytes32 root;
        uint256 total;
        uint256 paid;
    }

    /// @dev One leaf of a published settlement, for `claimSettlements`.
    struct SettlementClaim {
        uint256 leagueId;
        uint256 index;
        address account;
        uint256 amount;
        bytes32[] proof;
    }

    // Events
    /// @param leagueId          the on-chain id the contract assigned (`_nextLeagueId++`).
    /// @param creator           the caller who presented the voucher.
    /// @param voucherLeagueId   correlation id: the `leagueId` field of the SIGNED voucher,
    ///                          echoed verbatim. The backend signs its `pending_leagues.id`
    ///                          UUID here (16 bytes read big-endian as a uint256), so this
    ///                          binds the on-chain league to the off-chain row that
    ///                          authorized it. Non-indexed on purpose: it rides in the log
    ///                          data rather than consuming a topic slot, which keeps
    ///                          abigen's `WatchLeagueCreated` filter arity unchanged.
    event LeagueCreated(uint256 indexed leagueId, address indexed creator, uint256 voucherLeagueId);
    event PlayerApplied(uint256 indexed leagueId, address indexed player, uint256 fee, uint256 prizePoolContribution);
    event PrizeDistributed(uint256 indexed leagueId, address[] players, uint256[] amounts);
    event Claimed(address indexed player, uint256 amount);
    event FeeRecipientUpdated(address indexed oldRecipient, address indexed newRecipient);
    event ProBought(address indexed buyer, uint256 amount);
    event ProPriceUpdated(uint256 oldPrice, uint256 newPrice);
    event UpgradeProposed(
        address indexed newImplementation, bytes32 indexed dataHash, address indexed proposer, bytes data
    );
    event UpgradeApproved(address indexed newImplementation, address indexed approver);
    event UpgradeCancelled(address indexed cancelledImpl, address indexed by);
    event ReferralAccrued(uint256 indexed leagueId, address indexed referrer, address indexed referee, uint256 amount);
    event ReferralClaimed(address indexed referrer, uint256 amount);
    event LeagueCancelled(uint256 indexed leagueId, uint256 refundedTotal);
    event TokensRescued(address indexed token, address indexed to, uint256 amount);
    // Emitted from `createLeague` when `voucher.initialPrizepool > 0`.
    // `LeagueCreated` still fires unconditionally alongside.
    event LeagueSeeded(uint256 indexed leagueId, uint256 amount);
    event LeagueSponsored(uint256 indexed leagueId, address indexed sponsor, uint256 amount);
    event MerkleLeagueCreated(uint256 indexed leagueId, uint64 settlementEligibleAt);
    /// @param refund   true for a cancelled league's refunds, false for prizes.
    /// @param listHash keccak256 of the public list file the root is built from.
    event SettlementPublished(
        uint256 indexed leagueId, bool refund, bytes32 root, uint256 total, uint256 released, bytes32 listHash
    );
    event SettlementClaimed(uint256 indexed leagueId, uint256 indexed index, address indexed account, uint256 amount);

    // Errors
    error VoucherExpired();
    error InvalidCaller();
    error InvalidNonce();
    error InvalidSignature();
    error WrongFunctionSelector();
    error LeagueIdMismatch();
    error LeagueDoesNotExist();
    error LeagueNotActive();
    error AlreadyInLeague();
    error InvalidValue();
    error FeeTransferFailed();
    error ClaimTransferFailed();
    error NothingToClaim();
    error LengthMismatch();
    error PercentagesMustEqual100();
    error PlayerNotInLeague();
    error ZeroAddress();
    error InvalidProAmount();
    error NoPendingUpgrade();
    error ProposalMismatch();
    error UpgradeNotApproved();
    error SelfReferral();
    error ReferralBpsTooHigh();
    error ReferralBpsWithoutReferrer();
    error AmountExceedsRescuable();
    error AllocablePoolInsufficient();
    error InitialPrizepoolNotAllowed();
    error LeagueNotSponsorable();
    error InvalidSponsorAmount();
    error WrongSettlementMode();
    error SettlementNotEligible();
    error InvalidSettlementState();
    error InvalidAllocation();
    error InvalidProof();
    error AlreadyClaimed();
    error WrongSettlementKind();
    error LeagueNotJoinable();

    // Functions
    function createLeague(Voucher calldata voucher) external returns (uint256 leagueId);

    function applyLeague(uint256 leagueId, Voucher calldata voucher) external;

    function distribute(uint256 leagueId, address[] calldata players, uint256[] calldata percentages) external;

    function claim() external;

    function buyPRO(uint256 amount) external;

    function createLeagueV2(VoucherV2 calldata voucher) external returns (uint256 leagueId);

    function applyLeagueV2(uint256 leagueId, VoucherV2 calldata voucher) external;

    function sponsorLeague(uint256 leagueId, uint256 amount) external;

    function publishSettlement(uint256 leagueId, bool refund, bytes32 root, uint256 total, bytes32 listHash) external;

    function claimSettlement(
        uint256 leagueId,
        uint256 index,
        address account,
        uint256 amount,
        bytes32[] calldata proof
    ) external;

    function claimSettlements(SettlementClaim[] calldata claims) external;

    function merkleLeague(uint256 leagueId) external view returns (MerkleLeague memory);

    function merkleLiability() external view returns (uint256);

    function isSettlementClaimed(uint256 leagueId, uint256 index) external view returns (bool);

    // View functions
    function getLeague(uint256 leagueId) external view returns (League memory);

    function getClaimable(address player) external view returns (uint256);

    function getNonce(address addr) external view returns (uint256);

    function getLeaguePlayers(uint256 leagueId) external view returns (address[] memory);

    function isPlayerInLeague(uint256 leagueId, address player) external view returns (bool);

    function DOMAIN_SEPARATOR() external view returns (bytes32);

    function paymentToken() external view returns (address);
}
