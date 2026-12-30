// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";
import {IAccessControl} from "@openzeppelin/contracts/access/IAccessControl.sol";
import {Pausable} from "@openzeppelin/contracts/utils/Pausable.sol";
import {RiftRecoveryGuardian, ISocialRecoveryModule} from "../src/RiftRecoveryGuardian.sol";

/// Records what the guardian asks the module to do.
contract MockModule is ISocialRecoveryModule {
    mapping(address => mapping(address => bool)) public guardianOf;
    mapping(address => uint256) public nonces;
    uint256 public calls;
    address public lastWallet;
    address[] public lastOwners;
    uint256 public lastThreshold;
    uint256 public lastNonce;
    bool public lastExecute;

    function setGuardian(address wallet, address g, bool on) external {
        guardianOf[wallet][g] = on;
    }

    function setNonce(address wallet, uint256 n) external {
        nonces[wallet] = n;
    }

    function nonce(address wallet) external view returns (uint256) {
        return nonces[wallet];
    }

    function isGuardian(address wallet, address g) external view returns (bool) {
        return guardianOf[wallet][g];
    }

    function threshold(address) external pure returns (uint256) {
        return 1;
    }

    function confirmRecovery(address wallet, address[] calldata newOwners, uint256 t, uint256 n, bool e) external {
        require(guardianOf[wallet][msg.sender], "not guardian");
        require(n == nonces[wallet], "nonce");
        calls++;
        lastWallet = wallet;
        lastOwners = newOwners;
        lastThreshold = t;
        lastNonce = n;
        lastExecute = e;
    }

    function lastOwnersLength() external view returns (uint256) {
        return lastOwners.length;
    }
}

contract RiftRecoveryGuardianTest is Test {
    MockModule module;
    RiftRecoveryGuardian g;
    address admin = makeAddr("admin");
    address proposer = makeAddr("proposer");
    address sentinel = makeAddr("sentinel");
    address keeper = makeAddr("keeper");
    address wallet = makeAddr("wallet");
    address newOwner = makeAddr("newOwner");
    bytes32 caseId = keccak256("case-1");
    uint256 constant DELAY = 12 hours;

    function setUp() public {
        vm.warp(1_800_000_000);
        module = new MockModule();
        g = new RiftRecoveryGuardian(admin, 3 days, module, DELAY, 5, _one(proposer), _one(sentinel));
        module.setGuardian(wallet, address(g), true);
    }

    function _one(address a) internal pure returns (address[] memory o) {
        o = new address[](1);
        o[0] = a;
    }

    function test_constructorGrantsRoles() public view {
        assertTrue(g.hasRole(g.PROPOSER_ROLE(), proposer));
        assertTrue(g.hasRole(g.SENTINEL_ROLE(), sentinel));
        assertFalse(g.hasRole(g.PROPOSER_ROLE(), sentinel));
        assertEq(g.defaultAdmin(), admin);
    }

    function _owners() internal view returns (address[] memory o) {
        o = new address[](1);
        o[0] = newOwner;
    }

    function _propose() internal {
        vm.prank(proposer);
        g.propose(caseId, wallet, _owners());
    }

    function test_happyPath_confirmsInModuleAfterDelay() public {
        module.setNonce(wallet, 7);
        _propose();
        RiftRecoveryGuardian.Proposal memory p = g.proposalOf(caseId);
        assertEq(p.wallet, wallet);
        assertEq(p.readyAt, block.timestamp + DELAY);
        assertEq(uint8(p.status), uint8(RiftRecoveryGuardian.Status.Proposed));

        vm.warp(block.timestamp + DELAY);
        vm.prank(keeper); // anyone
        g.execute(caseId, _owners());

        assertEq(module.calls(), 1);
        assertEq(module.lastWallet(), wallet);
        assertEq(module.lastOwners(0), newOwner);
        assertEq(module.lastOwnersLength(), 1);
        assertEq(module.lastThreshold(), 1);
        assertEq(module.lastNonce(), 7);
        assertTrue(module.lastExecute());
        assertEq(uint8(g.proposalOf(caseId).status), uint8(RiftRecoveryGuardian.Status.Executed));
    }

    function test_executeBeforeDelayReverts() public {
        _propose();
        vm.warp(block.timestamp + DELAY - 1);
        vm.expectRevert(RiftRecoveryGuardian.NotReady.selector);
        g.execute(caseId, _owners());
    }

    function test_executeTwiceReverts() public {
        _propose();
        vm.warp(block.timestamp + DELAY);
        g.execute(caseId, _owners());
        vm.expectRevert(RiftRecoveryGuardian.NotProposed.selector);
        g.execute(caseId, _owners());
    }

    function test_executeWithOtherOwnersReverts() public {
        _propose();
        vm.warp(block.timestamp + DELAY);
        address[] memory evil = new address[](1);
        evil[0] = makeAddr("attacker");
        vm.expectRevert(RiftRecoveryGuardian.OwnersMismatch.selector);
        g.execute(caseId, evil);
    }

    function test_staleProposalCantExecute() public {
        _propose();
        vm.warp(block.timestamp + DELAY + 7 days + 1);
        vm.expectRevert(RiftRecoveryGuardian.Stale.selector);
        g.execute(caseId, _owners());
    }

    function test_onlyProposerCanPropose() public {
        vm.expectRevert(
            abi.encodeWithSelector(IAccessControl.AccessControlUnauthorizedAccount.selector, sentinel, g.PROPOSER_ROLE())
        );
        vm.prank(sentinel);
        g.propose(caseId, wallet, _owners());
        vm.expectRevert(
            abi.encodeWithSelector(IAccessControl.AccessControlUnauthorizedAccount.selector, admin, g.PROPOSER_ROLE())
        );
        vm.prank(admin); // admin can't propose without the role either
        g.propose(caseId, wallet, _owners());
    }

    function test_caseIdIsSingleUse_evenAfterVeto() public {
        _propose();
        vm.prank(sentinel);
        g.veto(caseId);
        vm.expectRevert(RiftRecoveryGuardian.CaseExists.selector);
        _propose();
    }

    function test_proposeRequiresBeingTheWalletsGuardian() public {
        module.setGuardian(wallet, address(g), false);
        vm.expectRevert(RiftRecoveryGuardian.NotGuardian.selector);
        _propose();
    }

    function test_badOwnersRejected() public {
        address[] memory none = new address[](0);
        vm.startPrank(proposer);
        vm.expectRevert(RiftRecoveryGuardian.BadOwners.selector);
        g.propose(caseId, wallet, none);

        address[] memory zero = new address[](1);
        vm.expectRevert(RiftRecoveryGuardian.BadOwners.selector);
        g.propose(caseId, wallet, zero);

        address[] memory sentinelOwner = new address[](1);
        sentinelOwner[0] = address(0x1);
        vm.expectRevert(RiftRecoveryGuardian.BadOwners.selector);
        g.propose(caseId, wallet, sentinelOwner);

        address[] memory dup = new address[](2);
        dup[0] = newOwner;
        dup[1] = newOwner;
        vm.expectRevert(RiftRecoveryGuardian.BadOwners.selector);
        g.propose(caseId, wallet, dup);

        address[] memory many = new address[](4);
        for (uint256 i = 0; i < 4; i++) many[i] = address(uint160(100 + i));
        vm.expectRevert(RiftRecoveryGuardian.BadOwners.selector);
        g.propose(caseId, wallet, many);
        vm.stopPrank();
    }

    function test_vetoBlocksExecution_bySentinelOrAdmin() public {
        _propose();
        vm.prank(sentinel);
        g.veto(caseId);
        vm.warp(block.timestamp + DELAY);
        vm.expectRevert(RiftRecoveryGuardian.NotProposed.selector);
        g.execute(caseId, _owners());

        bytes32 c2 = keccak256("case-2");
        vm.prank(proposer);
        g.propose(c2, wallet, _owners());
        vm.prank(admin);
        g.veto(c2);
        assertEq(uint8(g.proposalOf(c2).status), uint8(RiftRecoveryGuardian.Status.Vetoed));
    }

    function test_vetoWorksEvenWhenPaused_andAfterReady() public {
        _propose();
        vm.prank(sentinel);
        g.pause();
        vm.warp(block.timestamp + DELAY + 1);
        vm.prank(sentinel);
        g.veto(caseId);
        assertEq(uint8(g.proposalOf(caseId).status), uint8(RiftRecoveryGuardian.Status.Vetoed));
    }

    function test_strangersCantVetoOrPause() public {
        _propose();
        vm.expectRevert(
            abi.encodeWithSelector(IAccessControl.AccessControlUnauthorizedAccount.selector, proposer, g.SENTINEL_ROLE())
        );
        vm.prank(proposer);
        g.veto(caseId);
        vm.expectRevert(
            abi.encodeWithSelector(IAccessControl.AccessControlUnauthorizedAccount.selector, keeper, g.SENTINEL_ROLE())
        );
        vm.prank(keeper);
        g.pause();
    }

    function test_pauseStopsProposeAndExecute_onlyAdminUnpauses() public {
        _propose();
        vm.prank(sentinel);
        g.pause();
        vm.warp(block.timestamp + DELAY);
        vm.expectRevert(Pausable.EnforcedPause.selector);
        g.execute(caseId, _owners());
        vm.expectRevert(Pausable.EnforcedPause.selector);
        vm.prank(proposer);
        g.propose(keccak256("x"), wallet, _owners());

        vm.expectRevert(
            abi.encodeWithSelector(IAccessControl.AccessControlUnauthorizedAccount.selector, sentinel, bytes32(0))
        );
        vm.prank(sentinel);
        g.unpause();

        vm.prank(admin);
        g.unpause();
        g.execute(caseId, _owners());
        assertEq(module.calls(), 1);
    }

    function test_dailyCap() public {
        vm.startPrank(proposer);
        for (uint256 i = 0; i < 5; i++) {
            g.propose(bytes32(i + 100), wallet, _owners());
        }
        vm.expectRevert(RiftRecoveryGuardian.DailyCapReached.selector);
        g.propose(bytes32(uint256(999)), wallet, _owners());
        vm.stopPrank();

        vm.warp(block.timestamp + 1 days);
        vm.prank(proposer);
        g.propose(bytes32(uint256(999)), wallet, _owners());

        vm.prank(admin);
        g.setMaxProposalsPerDay(0);
        vm.expectRevert(RiftRecoveryGuardian.DailyCapReached.selector);
        vm.prank(proposer);
        g.propose(bytes32(uint256(1000)), wallet, _owners());
    }

    function test_adminRotatesProposerWithoutUsers() public {
        address next = makeAddr("nextProposer");
        vm.startPrank(admin);
        g.revokeRole(g.PROPOSER_ROLE(), proposer);
        g.grantRole(g.PROPOSER_ROLE(), next);
        vm.stopPrank();
        vm.expectRevert(
            abi.encodeWithSelector(IAccessControl.AccessControlUnauthorizedAccount.selector, proposer, g.PROPOSER_ROLE())
        );
        vm.prank(proposer);
        g.propose(caseId, wallet, _owners());
        vm.prank(next);
        g.propose(caseId, wallet, _owners());
    }

    function test_sentinelCantGrantRoles() public {
        bytes32 role = g.PROPOSER_ROLE();
        vm.expectRevert(
            abi.encodeWithSelector(IAccessControl.AccessControlUnauthorizedAccount.selector, sentinel, bytes32(0))
        );
        vm.prank(sentinel);
        g.grantRole(role, sentinel);
    }

    function test_constructorChecks() public {
        vm.expectRevert(RiftRecoveryGuardian.ZeroAddress.selector);
        new RiftRecoveryGuardian(admin, 3 days, ISocialRecoveryModule(address(0)), DELAY, 5, _one(proposer), _one(sentinel));
        vm.expectRevert(RiftRecoveryGuardian.BadDelay.selector);
        new RiftRecoveryGuardian(admin, 3 days, module, 7 days + 1, 5, _one(proposer), _one(sentinel));
        vm.expectRevert(RiftRecoveryGuardian.ZeroAddress.selector);
        new RiftRecoveryGuardian(admin, 3 days, module, DELAY, 5, _one(address(0)), _one(sentinel));
    }
}
