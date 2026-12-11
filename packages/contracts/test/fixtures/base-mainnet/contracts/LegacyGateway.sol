// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import "@openzeppelin/contracts-upgradeable/proxy/utils/Initializable.sol";
import "@openzeppelin/contracts-upgradeable/access/AccessControlUpgradeable.sol";
import "@openzeppelin/contracts-upgradeable/proxy/utils/UUPSUpgradeable.sol";
import "@openzeppelin/contracts-upgradeable/utils/PausableUpgradeable.sol";
import "@openzeppelin/contracts-upgradeable/utils/ReentrancyGuardUpgradeable.sol";
import "@openzeppelin/contracts-upgradeable/utils/cryptography/EIP712Upgradeable.sol";
import "@openzeppelin/contracts/utils/cryptography/ECDSA.sol";
import "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import "@openzeppelin/contracts/proxy/ERC1967/ERC1967Utils.sol";
import "@openzeppelin/contracts/interfaces/draft-IERC1822.sol";

import "./interfaces/IGateway.sol";

contract Gateway is
    Initializable,
    AccessControlUpgradeable,
    UUPSUpgradeable,
    PausableUpgradeable,
    ReentrancyGuardUpgradeable,
    EIP712Upgradeable,
    IGateway
{
    using ECDSA for bytes32;
    using SafeERC20 for IERC20;

    // Roles
    // ADMIN: DEFAULT_ADMIN_ROLE — grants/revokes all roles, setFeeRecipient.
    // MAINTAINER_ROLE: upgrade authority, pause/unpause, setProPrice, cancelLeague.
    // SIGNER_ROLE: voucher signing + distribute.
    bytes32 public constant MAINTAINER_ROLE = keccak256("MAINTAINER_ROLE");
    bytes32 public constant SIGNER_ROLE = keccak256("SIGNER_ROLE");

    // Fee configuration (in basis points)
    uint256 public constant OWNER_FEE_BPS = 500; // 5%
    uint256 public constant TOTAL_BPS = 10000; // 100%

    // Max share of the owner fee that the signer can route to a referrer (50%).
    uint256 public constant MAX_REFERRAL_BPS = 5000;

    // EIP-712 type hash for Voucher. See IGateway.Voucher for the per-function
    // semantics of `expectedValue` and `initialPrizepool`.
    bytes32 public constant VOUCHER_TYPEHASH =
        keccak256(
            "Voucher(address caller,uint256 leagueId,bytes4 functionSelector,uint256 nonce,uint256 deadline,uint256 expectedValue,uint256 initialPrizepool,address referrer,uint256 referralBps)"
        );

    // State variables
    uint256 private _nextLeagueId;
    mapping(uint256 => League) private _leagues;
    mapping(uint256 => mapping(address => bool)) private _playerInLeague;
    mapping(address => uint256) private _claimables;
    mapping(address => uint256) private _nonces;
    address private _feeRecipient;
    IERC20 private _paymentToken;
    uint256 private _proPrice;

    // Two-step upgrade: MAINTAINER proposes, ADMIN approves.
    struct UpgradeProposal {
        address newImplementation;
        uint64  proposedAt;
        bool    exists;
        address proposer;
        bytes32 dataHash;
    }
    UpgradeProposal private _pendingUpgrade;

    // Referral accounting (appended AFTER _pendingUpgrade — preserves storage layout).
    // Referral share is carved out of the ownerFee at apply-time and reserved in the
    // referral pool atomically, so every accrued debt is structurally backed by
    // contract liquidity. Decoupled from league-winner _claimables.
    mapping(address => uint256) private _referralClaimable;
    // Liquidity reserved for referral payouts. Under atomic funding this equals the sum
    // of unclaimed `_referralClaimable[*]` at all times, so it doubles as the total
    // outstanding referral debt — a separate outstanding counter would be redundant.
    uint256 private _referralPool;

    // Aggregate payment-token liabilities (appended — preserves storage layout). Track the
    // total the contract owes so rescueTokens can only ever withdraw the EXCESS balance,
    // never escrow. Invariant: balanceOf(this) >= _totalClaimable + _referralPool +
    // _activePrizepool at all times.
    uint256 private _totalClaimable;  // sum of all _claimables
    uint256 private _activePrizepool; // sum of prizepool across Active leagues

    // Per-league, per-player prize contribution (appended — preserves storage layout).
    // Equals the prizeAmount that player's entry added to the pool; enables exact
    // proportional refunds on cancellation.
    mapping(uint256 => mapping(address => uint256)) private _contribution;

    // Free-league feature adds NO storage. "Allocable" pool == excess
    // payment-token balance (balance - claimable - referral - active).
    // Fund by sending USDC directly to this contract; drain via
    // `createLeague` with `voucher.initialPrizepool > 0`. `rescueTokens`
    // shares the same excess bucket — ADMIN discipline (not an on-chain
    // firewall) protects treasury deposits from accidental rescue.

    /// @custom:oz-upgrades-unsafe-allow constructor
    constructor() {
        _disableInitializers();
    }

    /// @notice One-shot atomic initializer. Runs during proxy construction via ERC1967Proxy;
    ///         cannot be called again after the initializer modifier has run.
    ///
    /// @dev IMPORTANT — future reinitializers (if ever needed):
    ///      If a later contract version needs a `reinitializer(N)` for one-shot migration setup
    ///      (e.g., seeding aggregate counters when upgrading a proxy that already holds escrow),
    ///      **it MUST be gated with `onlyRole(DEFAULT_ADMIN_ROLE)`** — never left unprotected.
    ///      An earlier version of this contract had unprotected `initializeV2`/`initializeV3` and
    ///      the V3 slot was seized on the live mainnet proxy on 2026-07-01 (Multicall3 → attacker
    ///      grabbed MAINTAINER_ROLE). Prefer *not* introducing reinitializers at all: design new
    ///      state so zero-defaults are correct, and if a migration truly is required, ship a
    ///      single admin-gated function and delete it in the next upgrade.
    function initialize(
        address admin,
        address maintainer,
        address signer,
        address _initialFeeRecipient,
        address _tokenAddress,
        uint256 initialProPrice
    ) external initializer {
        if (admin == address(0)) revert ZeroAddress();
        if (maintainer == address(0)) revert ZeroAddress();
        if (signer == address(0)) revert ZeroAddress();
        if (_initialFeeRecipient == address(0)) revert ZeroAddress();
        if (_tokenAddress == address(0)) revert ZeroAddress();

        __AccessControl_init();
        __UUPSUpgradeable_init();
        __ReentrancyGuard_init();
        __Pausable_init();
        __EIP712_init("LeagueFun Gateway", "1");

        // ADMIN gets DEFAULT_ADMIN_ROLE only. MAINTAINER functions remain callable by ADMIN
        // via `onlyRoleOrAdmin` bypass, so this keeps the audit trail clean: each role has
        // exactly one intended holder.
        _grantRole(DEFAULT_ADMIN_ROLE, admin);
        _grantRole(MAINTAINER_ROLE, maintainer);
        _grantRole(SIGNER_ROLE, signer);

        _feeRecipient = _initialFeeRecipient;
        _paymentToken = IERC20(_tokenAddress);
        _nextLeagueId = 1;
        _proPrice = initialProPrice;

        emit ProPriceUpdated(0, initialProPrice);
    }

    /// @notice Authorize if caller holds `role` or DEFAULT_ADMIN_ROLE.
    /// @dev Encodes "ADMIN has full control" structurally — ADMIN can call any
    ///      MAINTAINER- or SIGNER-gated function without holding those roles.
    modifier onlyRoleOrAdmin(bytes32 role) {
        if (
            !hasRole(role, msg.sender) &&
            !hasRole(DEFAULT_ADMIN_ROLE, msg.sender)
        ) {
            revert AccessControlUnauthorizedAccount(msg.sender, role);
        }
        _;
    }

    // -------- Voucher Verification --------

    function _verifyVoucher(Voucher calldata voucher) internal {
        // Check deadline
        if (block.timestamp > voucher.deadline) revert VoucherExpired();

        // Check caller matches
        if (voucher.caller != msg.sender) revert InvalidCaller();

        // Check nonce (use and increment)
        if (voucher.nonce != _nonces[msg.sender]) revert InvalidNonce();
        _nonces[msg.sender]++;

        // Build struct hash
        bytes32 structHash = keccak256(
            abi.encode(
                VOUCHER_TYPEHASH,
                voucher.caller,
                voucher.leagueId,
                voucher.functionSelector,
                voucher.nonce,
                voucher.deadline,
                voucher.expectedValue,
                voucher.initialPrizepool,
                voucher.referrer,
                voucher.referralBps
            )
        );

        // Get typed data hash
        bytes32 hash = _hashTypedDataV4(structHash);

        // Recover signer
        address signer = hash.recover(voucher.signature);

        // Verify signer has SIGNER_ROLE
        if (!hasRole(SIGNER_ROLE, signer)) revert InvalidSignature();
    }

    // -------- League Management --------

    function createLeague(
        Voucher calldata voucher
    ) external override whenNotPaused returns (uint256) {
        // Verify voucher
        if (voucher.functionSelector != this.createLeague.selector)
            revert WrongFunctionSelector();
        // createLeague never expects a payment from the caller; only
        // treasury-seeded via `initialPrizepool`.
        if (voucher.expectedValue != 0) revert InvalidValue();
        _verifyVoucher(voucher);

        uint256 leagueId = _nextLeagueId++;

        League storage league = _leagues[leagueId];
        league.id = leagueId;
        league.status = LeagueStatus.Active;
        // players array is already empty by default

        // Treasury seed: move `initialPrizepool` from the contract's excess
        // balance into this league's `_activePrizepool` share. Bounded on-chain
        // — a compromised SIGNER can only route already-deposited excess.
        uint256 seed = voucher.initialPrizepool;
        if (seed > 0) {
            if (seed > _availableExcess()) revert AllocablePoolInsufficient();
            league.prizepool = seed;
            _activePrizepool += seed;
            emit LeagueSeeded(leagueId, seed);
        } else {
            league.prizepool = 0;
        }

        emit LeagueCreated(leagueId, msg.sender);
        return leagueId;
    }

    function applyLeague(
        uint256 leagueId,
        Voucher calldata voucher
    ) external override whenNotPaused nonReentrant {
        if (_leagues[leagueId].id == 0) revert LeagueDoesNotExist();
        if (_leagues[leagueId].status != LeagueStatus.Active)
            revert LeagueNotActive();
        if (_playerInLeague[leagueId][msg.sender]) revert AlreadyInLeague();

        if (voucher.functionSelector != this.applyLeague.selector)
            revert WrongFunctionSelector();
        if (voucher.leagueId != leagueId) revert LeagueIdMismatch();
        // Guard: initialPrizepool only means something at createLeague.
        if (voucher.initialPrizepool != 0) revert InitialPrizepoolNotAllowed();
        _verifyVoucher(voucher);

        uint256 amount = voucher.expectedValue;
        address referrer = voucher.referrer;
        uint256 referralBps = voucher.referralBps;

        // Validate referral inputs before any state changes. Applied uniformly
        // to paid and free entries — a $0 voucher with a referrer still hits
        // the same guards.
        if (referrer != address(0)) {
            if (referrer == msg.sender) revert SelfReferral();
            if (referralBps > MAX_REFERRAL_BPS) revert ReferralBpsTooHigh();
        } else if (referralBps != 0) {
            revert ReferralBpsWithoutReferrer();
        }

        uint256 received;
        uint256 ownerFee;
        uint256 prizeAmount;
        uint256 referralOwed;

        // expectedValue == 0: SIGNER-authorized free apply. Skip the ERC20
        // dance (0-amount transferFrom is wasted gas and some tokens revert).
        // Player still joins, nonce still consumed, PlayerApplied still fires
        // with fee=0/prizePoolContribution=0. Referral is 0 by definition
        // (ownerFee = 0 → referralOwed = 0).
        if (amount > 0) {
            // Pull funds first and credit ONLY what actually arrived, so fee-on-transfer /
            // rebasing tokens cannot leave the contract under-collateralized.
            uint256 balanceBefore = _paymentToken.balanceOf(address(this));
            _paymentToken.safeTransferFrom(msg.sender, address(this), amount);
            received = _paymentToken.balanceOf(address(this)) - balanceBefore;

            ownerFee = (received * OWNER_FEE_BPS) / TOTAL_BPS;
            prizeAmount = received - ownerFee;

            // Referral: carve out from the owner fee and reserve it in the referral pool
            // atomically. The residual owner fee is what goes to feeRecipient. This makes
            // every accrued referral debt structurally backed by contract-held liquidity —
            // no separate governance top-up needed, no risk of insolvent claimReferral().
            if (referrer != address(0) && referralBps > 0) {
                referralOwed = (ownerFee * referralBps) / TOTAL_BPS;
            }
        }
        uint256 feeToRecipient = ownerFee - referralOwed;

        // Effects (post-pull, still reentrancy-guarded)
        _leagues[leagueId].prizepool += prizeAmount;
        _activePrizepool += prizeAmount;
        _leagues[leagueId].players.push(msg.sender);
        _playerInLeague[leagueId][msg.sender] = true;
        _contribution[leagueId][msg.sender] = prizeAmount;
        if (referralOwed > 0) {
            _referralClaimable[referrer] += referralOwed;
            _referralPool += referralOwed;
        }

        // Forward the residual owner fee (referral share stays as pool liquidity).
        if (feeToRecipient > 0) {
            _paymentToken.safeTransfer(_feeRecipient, feeToRecipient);
        }

        emit PlayerApplied(leagueId, msg.sender, received, prizeAmount);
        if (referralOwed > 0) {
            emit ReferralAccrued(leagueId, referrer, msg.sender, referralOwed);
        }
    }

    // -------- Prize Distribution --------

    function distribute(
        uint256 leagueId,
        address[] calldata players,
        uint256[] calldata percentages
    ) external override onlyRoleOrAdmin(SIGNER_ROLE) {
        if (_leagues[leagueId].id == 0) revert LeagueDoesNotExist();
        if (_leagues[leagueId].status != LeagueStatus.Active)
            revert LeagueNotActive();
        if (players.length != percentages.length) revert LengthMismatch();

        uint256 prizepool = _leagues[leagueId].prizepool;
        uint256 totalPercentage;
        uint256 totalDistributed;
        uint256[] memory amounts = new uint256[](players.length);

        for (uint256 i = 0; i < players.length; i++) {
            // Verify player is in the league
            if (!_playerInLeague[leagueId][players[i]]) revert PlayerNotInLeague();

            totalPercentage += percentages[i];
            uint256 amount = (prizepool * percentages[i]) / TOTAL_BPS;
            amounts[i] = amount;
            totalDistributed += amount;
            _claimables[players[i]] += amount;
        }

        if (totalPercentage != TOTAL_BPS) revert PercentagesMustEqual100();

        // Liability bookkeeping: distributed amounts become claimable; the league's whole
        // prizepool leaves the Active bucket. Any truncation dust (prizepool -
        // totalDistributed) is left as rescuable excess rather than locked forever.
        _totalClaimable += totalDistributed;
        _activePrizepool -= prizepool;

        // Mark league as completed
        _leagues[leagueId].status = LeagueStatus.Completed;

        emit PrizeDistributed(leagueId, players, amounts);
    }

    // -------- Claiming --------

    function claim() external override whenNotPaused nonReentrant {
        uint256 amount = _claimables[msg.sender];
        if (amount == 0) revert NothingToClaim();

        // CEI: Clear claimable before transfer
        _claimables[msg.sender] = 0;
        _totalClaimable -= amount;

        _paymentToken.safeTransfer(msg.sender, amount);

        emit Claimed(msg.sender, amount);
    }

    // -------- Referrals --------

    /// @notice Claim all accrued referral rewards. All-or-nothing.
    /// @dev The pool is funded atomically at apply-time out of the owner fee, so
    ///      `_referralClaimable[msg.sender] <= _referralPool` is a permanent invariant
    ///      — insolvent claims are structurally impossible. No governance top-up path
    ///      exists (the previous `topUpReferralPool` was removed once atomic funding
    ///      made it redundant).
    function claimReferral() external whenNotPaused nonReentrant {
        uint256 owed = _referralClaimable[msg.sender];
        if (owed == 0) revert NothingToClaim();

        // CEI
        _referralClaimable[msg.sender] = 0;
        _referralPool -= owed;
        _paymentToken.safeTransfer(msg.sender, owed);

        emit ReferralClaimed(msg.sender, owed);
    }

    // -------- PRO Purchase --------

    function buyPRO(uint256 amount) external override whenNotPaused {
        if (amount != _proPrice) revert InvalidProAmount();
        _paymentToken.safeTransferFrom(msg.sender, _feeRecipient, amount);
        emit ProBought(msg.sender, amount);
    }

    // -------- View Functions --------

    function getLeague(
        uint256 leagueId
    ) external view override returns (League memory) {
        return _leagues[leagueId];
    }

    function getClaimable(
        address player
    ) external view override returns (uint256) {
        return _claimables[player];
    }

    function getNonce(address addr) external view override returns (uint256) {
        return _nonces[addr];
    }

    function getLeaguePlayers(
        uint256 leagueId
    ) external view override returns (address[] memory) {
        return _leagues[leagueId].players;
    }

    function isPlayerInLeague(
        uint256 leagueId,
        address player
    ) external view override returns (bool) {
        return _playerInLeague[leagueId][player];
    }

    function DOMAIN_SEPARATOR() external view override returns (bytes32) {
        return _domainSeparatorV4();
    }

    function feeRecipient() external view returns (address) {
        return _feeRecipient;
    }

    function paymentToken() external view override returns (address) {
        return address(_paymentToken);
    }

    function nextLeagueId() external view returns (uint256) {
        return _nextLeagueId;
    }

    function proPrice() external view returns (uint256) {
        return _proPrice;
    }

    function referralClaimable(address referrer) external view returns (uint256) {
        return _referralClaimable[referrer];
    }

    /// @notice Liquidity reserved for referral payouts. Under atomic funding this
    ///         doubles as the total outstanding referral debt.
    function referralPool() external view returns (uint256) {
        return _referralPool;
    }

    /// @notice Total unclaimed prize balance credited across all players.
    function totalClaimable() external view returns (uint256) {
        return _totalClaimable;
    }

    /// @notice Sum of prizepool escrow across all still-Active leagues.
    function activePrizepool() external view returns (uint256) {
        return _activePrizepool;
    }

    /// @notice USDC available to seed a new league via `voucher.initialPrizepool`.
    ///         Equal to balance minus tracked liabilities — fund by sending
    ///         USDC directly to this contract.
    function allocablePrizepool() external view returns (uint256) {
        return _availableExcess();
    }

    /// @notice Max amount of `token` currently withdrawable via rescueTokens.
    function rescuable(address token) external view returns (uint256) {
        if (token == address(_paymentToken)) return _rescuablePaymentToken();
        return IERC20(token).balanceOf(address(this));
    }

    // -------- Admin Functions --------

    function setFeeRecipient(
        address newFeeRecipient
    ) external onlyRole(DEFAULT_ADMIN_ROLE) {
        if (newFeeRecipient == address(0)) revert ZeroAddress();
        address oldRecipient = _feeRecipient;
        _feeRecipient = newFeeRecipient;
        emit FeeRecipientUpdated(oldRecipient, newFeeRecipient);
    }

    function setProPrice(uint256 newPrice) external onlyRoleOrAdmin(MAINTAINER_ROLE) {
        uint256 old = _proPrice;
        _proPrice = newPrice;
        emit ProPriceUpdated(old, newPrice);
    }

    function pause() external onlyRoleOrAdmin(MAINTAINER_ROLE) {
        _pause();
    }

    function unpause() external onlyRoleOrAdmin(MAINTAINER_ROLE) {
        _unpause();
    }

    // NOTE: `_paymentToken` is intentionally immutable after initialize.
    //   Every escrow entry (`_claimables`, `_referralPool`, `League.prizepool`) is
    //   denominated in the current token but not tagged by it. Allowing a swap while
    //   the contract still holds funds would strand old-token balances or make claims
    //   revert against the new token. See README "Payment token migration path" for the
    //   full procedure (deploy new proxy + refactor claimables to per-token maps, then
    //   snapshot + reload) if a swap is ever required.

    function cancelLeague(uint256 leagueId) external onlyRoleOrAdmin(MAINTAINER_ROLE) {
        if (_leagues[leagueId].id == 0) revert LeagueDoesNotExist();
        if (_leagues[leagueId].status != LeagueStatus.Active)
            revert LeagueNotActive();

        _leagues[leagueId].status = LeagueStatus.Cancelled;

        // Refund each player EXACTLY the prize amount their entry contributed. Entries can
        // differ (server-controlled per voucher), so an equal split would misallocate funds
        // and leave truncation dust. Proportional refunds sum to the whole prizepool.
        address[] memory players = _leagues[leagueId].players;
        uint256 prizepool = _leagues[leagueId].prizepool;

        // League leaves the Active bucket; refunds convert into claimable liabilities.
        _activePrizepool -= prizepool;

        uint256 refunded;
        for (uint256 i = 0; i < players.length; i++) {
            address player = players[i];
            uint256 contribution = _contribution[leagueId][player];
            if (contribution > 0) {
                _claimables[player] += contribution;
                refunded += contribution;
            }
        }
        _totalClaimable += refunded;

        emit LeagueCancelled(leagueId, refunded);
    }

    /// @notice Rescue tokens that are not backing any obligation.
    /// @dev ADMIN-only. For the payment token, only the balance in EXCESS of tracked
    ///      liabilities (claimables + referral pool + active prize pools) may be withdrawn,
    ///      so escrow can never be touched — this covers rounding dust, fee-on-transfer
    ///      surplus, and accidental direct transfers. Any other token is fully rescuable.
    function rescueTokens(
        address token,
        address to,
        uint256 amount
    ) external onlyRole(DEFAULT_ADMIN_ROLE) {
        if (to == address(0)) revert ZeroAddress();
        if (token == address(_paymentToken)) {
            if (amount > _rescuablePaymentToken()) revert AmountExceedsRescuable();
        }
        IERC20(token).safeTransfer(to, amount);
        emit TokensRescued(token, to, amount);
    }

    function _rescuablePaymentToken() internal view returns (uint256) {
        return _availableExcess();
    }

    /// @dev Payment-token balance not backing any tracked liability. Doubles
    ///      as the "allocable" pool for `createLeague` seeding AND the
    ///      "rescuable" surface for `rescueTokens` — same value.
    function _availableExcess() internal view returns (uint256) {
        uint256 liabilities = _totalClaimable + _referralPool + _activePrizepool;
        uint256 bal = _paymentToken.balanceOf(address(this));
        return bal > liabilities ? bal - liabilities : 0;
    }

    // -------- Two-step Upgrade Flow --------

    /// @notice MAINTAINER proposes a new implementation. Silently overwrites any prior proposal.
    function proposeUpgrade(
        address newImplementation,
        bytes calldata data
    ) external onlyRoleOrAdmin(MAINTAINER_ROLE) {
        if (newImplementation == address(0)) revert ZeroAddress();
        bytes32 dataHash = keccak256(data);
        _pendingUpgrade = UpgradeProposal({
            newImplementation: newImplementation,
            proposedAt: uint64(block.timestamp),
            exists: true,
            proposer: msg.sender,
            dataHash: dataHash
        });
        emit UpgradeProposed(newImplementation, dataHash, msg.sender, data);
    }

    /// @notice ADMIN approves and executes the pending upgrade.
    /// @dev expectedImpl + data must match the pending proposal exactly.
    function approveUpgrade(
        address expectedImpl,
        bytes calldata data
    ) external onlyRole(DEFAULT_ADMIN_ROLE) {
        UpgradeProposal memory p = _pendingUpgrade;
        if (!p.exists) revert NoPendingUpgrade();
        if (p.newImplementation != expectedImpl) revert ProposalMismatch();
        if (p.dataHash != keccak256(data)) revert ProposalMismatch();

        // Because approveUpgrade calls ERC1967Utils.upgradeToAndCall directly (the UUPS
        // _authorizeUpgrade path is disabled), it must re-add the ERC-1822 compatibility
        // check UUPSUpgradeable normally performs. Without it, approving a non-UUPS
        // implementation (wrong or missing proxiableUUID) permanently bricks upgradeability.
        try IERC1822Proxiable(p.newImplementation).proxiableUUID() returns (bytes32 slot) {
            if (slot != ERC1967Utils.IMPLEMENTATION_SLOT) {
                revert UUPSUnsupportedProxiableUUID(slot);
            }
        } catch {
            revert ERC1967Utils.ERC1967InvalidImplementation(p.newImplementation);
        }

        delete _pendingUpgrade;
        ERC1967Utils.upgradeToAndCall(p.newImplementation, data);
        emit UpgradeApproved(p.newImplementation, msg.sender);
    }

    /// @notice ADMIN cancels the pending upgrade without executing it.
    function cancelUpgrade() external onlyRole(DEFAULT_ADMIN_ROLE) {
        if (!_pendingUpgrade.exists) revert NoPendingUpgrade();
        address impl = _pendingUpgrade.newImplementation;
        delete _pendingUpgrade;
        emit UpgradeCancelled(impl, msg.sender);
    }

    function pendingUpgrade() external view returns (UpgradeProposal memory) {
        return _pendingUpgrade;
    }

    // -------- UUPS Upgrade Authorization --------

    /// @dev Always reverts. The two-step flow uses ERC1967Utils.upgradeToAndCall directly
    ///      from approveUpgrade, bypassing this gate. Direct calls to upgradeToAndCall
    ///      on the proxy reach this function and are rejected — even from ADMIN — so the
    ///      propose/approve workflow cannot be skipped.
    function _authorizeUpgrade(
        address /* newImplementation */
    ) internal pure override {
        revert UpgradeNotApproved();
    }
}
