// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

interface IGateway {
    // Enums
    enum LeagueStatus {
        Active,
        Completed,
        Cancelled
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
        address referrer;        // 0x0 if no referral
        uint256 referralBps;
        bytes signature;
    }

    // Events
    event LeagueCreated(uint256 indexed leagueId, address indexed creator);
    event PlayerApplied(
        uint256 indexed leagueId,
        address indexed player,
        uint256 fee,
        uint256 prizePoolContribution
    );
    event PrizeDistributed(
        uint256 indexed leagueId,
        address[] players,
        uint256[] amounts
    );
    event Claimed(address indexed player, uint256 amount);
    event FeeRecipientUpdated(
        address indexed oldRecipient,
        address indexed newRecipient
    );
    event ProBought(address indexed buyer, uint256 amount);
    event ProPriceUpdated(uint256 oldPrice, uint256 newPrice);
    event UpgradeProposed(
        address indexed newImplementation,
        bytes32 indexed dataHash,
        address indexed proposer,
        bytes data
    );
    event UpgradeApproved(
        address indexed newImplementation,
        address indexed approver
    );
    event UpgradeCancelled(
        address indexed cancelledImpl,
        address indexed by
    );
    event ReferralAccrued(
        uint256 indexed leagueId,
        address indexed referrer,
        address indexed referee,
        uint256 amount
    );
    event ReferralClaimed(address indexed referrer, uint256 amount);
    event LeagueCancelled(uint256 indexed leagueId, uint256 refundedTotal);
    event TokensRescued(
        address indexed token,
        address indexed to,
        uint256 amount
    );
    // Emitted from `createLeague` when `voucher.initialPrizepool > 0`.
    // `LeagueCreated` still fires unconditionally alongside.
    event LeagueSeeded(uint256 indexed leagueId, uint256 amount);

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

    // Functions
    function createLeague(
        Voucher calldata voucher
    ) external returns (uint256 leagueId);

    function applyLeague(uint256 leagueId, Voucher calldata voucher) external;

    function distribute(
        uint256 leagueId,
        address[] calldata players,
        uint256[] calldata percentages
    ) external;

    function claim() external;

    function buyPRO(uint256 amount) external;

    // View functions
    function getLeague(uint256 leagueId) external view returns (League memory);

    function getClaimable(address player) external view returns (uint256);

    function getNonce(address addr) external view returns (uint256);

    function getLeaguePlayers(
        uint256 leagueId
    ) external view returns (address[] memory);

    function isPlayerInLeague(
        uint256 leagueId,
        address player
    ) external view returns (bool);

    function DOMAIN_SEPARATOR() external view returns (bytes32);

    function paymentToken() external view returns (address);
}
