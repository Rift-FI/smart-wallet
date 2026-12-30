// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {AccessControlDefaultAdminRules} from "@openzeppelin/contracts/access/extensions/AccessControlDefaultAdminRules.sol";
import {Pausable} from "@openzeppelin/contracts/utils/Pausable.sol";

/// Candide Social Recovery Module v0.2.0 (the calls this contract uses).
interface ISocialRecoveryModule {
    function nonce(address wallet) external view returns (uint256);
    function isGuardian(address wallet, address guardian) external view returns (bool);
    function threshold(address wallet) external view returns (uint256);
    function confirmRecovery(
        address wallet,
        address[] calldata newOwners,
        uint256 newThreshold,
        uint256 recoveryNonce,
        bool execute
    ) external;
}

/**
 * @title RiftRecoveryGuardian
 * @notice Rift's guardian for passkey-loss recovery of users' Safes.
 *
 * A Rift user's Safe enables Candide's Social Recovery Module (SRM) and
 * adds THIS contract as its guardian (threshold 1). The SRM can only change
 * a Safe's owners, never move funds, and a confirmed recovery waits out the
 * SRM grace period (3 days on mainnets), during which the wallet's current
 * owner can cancel it.
 *
 * In the SRM only the wallet can cancel, guardians can't. So the guardian is
 * this contract instead of a bare key, which adds a second, Rift-side brake:
 *
 *   proposer (online, Railway)  propose(): records a recovery for one wallet.
 *                               It can't confirm anything by itself.
 *   sentinel (online watcher)   veto() any proposal and pause(). A sentinel
 *                               can only block recoveries, never start one.
 *   admin    (cold key)         everything above, plus unpause, roles and the
 *                               daily cap. Changing the admin is two-step
 *                               with a waiting period (OZ DefaultAdminRules).
 *
 * A proposal becomes executable `vetoDelay` after it was made. execute() is
 * open to anyone (a keeper calls it), and only then does this contract
 * confirm the recovery in the SRM, which starts the SRM grace period.
 *
 * If the proposer key leaks: the sentinel vetoes the proposals it doesn't
 * recognise, the admin pauses and rotates the key (no user signs anything),
 * and at most `maxProposalsPerDay` proposals can be made per UTC day anyway.
 *
 * Deployed with identical constructor arguments on every chain (CREATE2), so
 * the guardian has the same address everywhere, like the SRM itself.
 */
contract RiftRecoveryGuardian is AccessControlDefaultAdminRules, Pausable {
    bytes32 public constant PROPOSER_ROLE = keccak256("PROPOSER_ROLE");
    bytes32 public constant SENTINEL_ROLE = keccak256("SENTINEL_ROLE");

    /// The Safes always end up with exactly one owner threshold.
    uint256 public constant NEW_THRESHOLD = 1;
    uint256 public constant MAX_NEW_OWNERS = 3;
    uint256 public constant MAX_VETO_DELAY = 7 days;
    /// An unexecuted proposal goes stale this long after it became executable.
    uint256 public constant EXECUTION_WINDOW = 7 days;

    ISocialRecoveryModule public immutable MODULE;
    uint256 public immutable VETO_DELAY;

    enum Status {
        None,
        Proposed,
        Vetoed,
        Executed
    }

    struct Proposal {
        address wallet;
        uint64 readyAt;
        Status status;
        bytes32 ownersHash;
    }

    /// caseId (the backend's recovery case, hashed) => proposal.
    mapping(bytes32 => Proposal) public proposals;

    uint256 public maxProposalsPerDay;
    mapping(uint256 => uint256) public proposalsOnDay;

    event Proposed(bytes32 indexed caseId, address indexed wallet, address[] newOwners, uint64 readyAt);
    event Vetoed(bytes32 indexed caseId, address indexed wallet, address indexed by);
    event Executed(bytes32 indexed caseId, address indexed wallet, uint256 recoveryNonce);
    event MaxProposalsPerDaySet(uint256 value);

    error ZeroAddress();
    error BadDelay();
    error BadOwners();
    error CaseExists();
    error NotProposed();
    error NotReady();
    error Stale();
    error OwnersMismatch();
    error NotGuardian();
    error DailyCapReached();

    /// Roles are constructor arguments so one deploy transaction per chain
    /// sets everything up, with identical arguments (same address) everywhere.
    constructor(
        address admin,
        uint48 adminTransferDelay,
        ISocialRecoveryModule module,
        uint256 vetoDelay,
        uint256 maxPerDay,
        address[] memory proposers,
        address[] memory sentinels
    ) AccessControlDefaultAdminRules(adminTransferDelay, admin) {
        if (address(module) == address(0)) revert ZeroAddress();
        if (vetoDelay > MAX_VETO_DELAY) revert BadDelay();
        MODULE = module;
        VETO_DELAY = vetoDelay;
        maxProposalsPerDay = maxPerDay;
        emit MaxProposalsPerDaySet(maxPerDay);
        for (uint256 i = 0; i < proposers.length; i++) {
            if (proposers[i] == address(0)) revert ZeroAddress();
            _grantRole(PROPOSER_ROLE, proposers[i]);
        }
        for (uint256 i = 0; i < sentinels.length; i++) {
            if (sentinels[i] == address(0)) revert ZeroAddress();
            _grantRole(SENTINEL_ROLE, sentinels[i]);
        }
    }

    // ─── Proposer ────────────────────────────────────────────────────

    /**
     * Record a recovery: `wallet` will be handed to `newOwners` (threshold 1)
     * once the veto delay has passed and someone calls execute().
     * Each caseId can be used once, ever.
     */
    function propose(bytes32 caseId, address wallet, address[] calldata newOwners)
        external
        onlyRole(PROPOSER_ROLE)
        whenNotPaused
    {
        if (wallet == address(0)) revert ZeroAddress();
        _checkOwners(newOwners);
        if (proposals[caseId].status != Status.None) revert CaseExists();
        if (!MODULE.isGuardian(wallet, address(this))) revert NotGuardian();

        uint256 day = block.timestamp / 1 days;
        if (proposalsOnDay[day] >= maxProposalsPerDay) revert DailyCapReached();
        proposalsOnDay[day] += 1;

        uint64 readyAt = uint64(block.timestamp + VETO_DELAY);
        proposals[caseId] = Proposal({
            wallet: wallet,
            readyAt: readyAt,
            status: Status.Proposed,
            ownersHash: keccak256(abi.encode(newOwners))
        });
        emit Proposed(caseId, wallet, newOwners, readyAt);
    }

    // ─── Anyone, after the veto delay ────────────────────────────────

    /// Confirm the proposed recovery in the SRM and start its grace period.
    function execute(bytes32 caseId, address[] calldata newOwners) external whenNotPaused {
        Proposal storage p = proposals[caseId];
        if (p.status != Status.Proposed) revert NotProposed();
        if (block.timestamp < p.readyAt) revert NotReady();
        if (block.timestamp > uint256(p.readyAt) + EXECUTION_WINDOW) revert Stale();
        if (keccak256(abi.encode(newOwners)) != p.ownersHash) revert OwnersMismatch();

        p.status = Status.Executed;
        address wallet = p.wallet;
        uint256 recoveryNonce = MODULE.nonce(wallet);
        // execute=true: with this contract as the only guardian (threshold 1)
        // the SRM starts the recovery now; with more guardians it just counts
        // this confirmation.
        MODULE.confirmRecovery(wallet, newOwners, NEW_THRESHOLD, recoveryNonce, true);
        emit Executed(caseId, wallet, recoveryNonce);
    }

    // ─── Sentinel / admin ────────────────────────────────────────────

    function veto(bytes32 caseId) external {
        if (!hasRole(SENTINEL_ROLE, msg.sender) && msg.sender != defaultAdmin()) {
            revert AccessControlUnauthorizedAccount(msg.sender, SENTINEL_ROLE);
        }
        Proposal storage p = proposals[caseId];
        if (p.status != Status.Proposed) revert NotProposed();
        p.status = Status.Vetoed;
        emit Vetoed(caseId, p.wallet, msg.sender);
    }

    function pause() external {
        if (!hasRole(SENTINEL_ROLE, msg.sender) && msg.sender != defaultAdmin()) {
            revert AccessControlUnauthorizedAccount(msg.sender, SENTINEL_ROLE);
        }
        _pause();
    }

    function unpause() external onlyRole(DEFAULT_ADMIN_ROLE) {
        _unpause();
    }

    function setMaxProposalsPerDay(uint256 value) external onlyRole(DEFAULT_ADMIN_ROLE) {
        maxProposalsPerDay = value;
        emit MaxProposalsPerDaySet(value);
    }

    // ─── Views ───────────────────────────────────────────────────────

    function proposalOf(bytes32 caseId) external view returns (Proposal memory) {
        return proposals[caseId];
    }

    function _checkOwners(address[] calldata owners) private pure {
        uint256 n = owners.length;
        if (n == 0 || n > MAX_NEW_OWNERS) revert BadOwners();
        for (uint256 i = 0; i < n; i++) {
            if (owners[i] == address(0) || owners[i] == address(0x1)) revert BadOwners();
            for (uint256 j = 0; j < i; j++) {
                if (owners[i] == owners[j]) revert BadOwners();
            }
        }
    }
}
