// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";
import {RiftRecoveryGuardian, ISocialRecoveryModule} from "../src/RiftRecoveryGuardian.sol";

interface ISafe {
    function setup(
        address[] calldata owners,
        uint256 threshold,
        address to,
        bytes calldata data,
        address fallbackHandler,
        address paymentToken,
        uint256 payment,
        address paymentReceiver
    ) external;
    function enableModule(address module) external;
    function isModuleEnabled(address module) external view returns (bool);
    function getOwners() external view returns (address[] memory);
    function getThreshold() external view returns (uint256);
}

interface IProxyFactory {
    function createProxyWithNonce(address singleton, bytes memory initializer, uint256 saltNonce)
        external
        returns (address);
}

struct RecoveryRequest {
    uint256 guardiansApprovalCount;
    uint256 newThreshold;
    uint256 nonce;
    uint64 executableAt;
    address[] newOwners;
}

interface ISRM is ISocialRecoveryModule {
    function addGuardianWithThreshold(address guardian, uint256 threshold) external;
    function finalizeRecovery(address wallet) external;
    function cancelRecovery() external;
    function getRecoveryRequest(address wallet) external view returns (RecoveryRequest memory);
}

interface ISignerFactory {
    function createSigner(uint256 x, uint256 y, uint176 verifiers) external returns (address);
    function getSigner(uint256 x, uint256 y, uint176 verifiers) external view returns (address);
}

/**
 * Base mainnet fork, real contracts: Safe v1.4.1 (L2), Candide's Social
 * Recovery Module v0.2.0 (3-day instance) and Safe's WebAuthn signer factory.
 * The Safe starts owned by the WebAuthn shared signer, like a Rift
 * passkey-native wallet, and must end up owned by the new passkey's
 * SafeWebAuthnSignerProxy.
 *
 * Run: forge test --match-contract RiftRecoveryGuardianForkTest (needs network)
 */
contract RiftRecoveryGuardianForkTest is Test {
    address constant SAFE_L2_141 = 0x29fcB43b46531BcA003ddC8FCB67FFE91900C762;
    address constant PROXY_FACTORY_141 = 0x4e1DCf7AD4e460CfD30791CCC4F9c8a4f820ec67;
    ISRM constant SRM = ISRM(0x00480F5ecC008995469fA7e12c70Ef3DC9FEe7fD);
    address constant SHARED_SIGNER = 0x94a4F6affBd8975951142c3999aEAB7ecee555c2;
    ISignerFactory constant SIGNER_FACTORY = ISignerFactory(0x1d31F259eE307358a26dFb23EB365939E8641195);
    uint176 constant VERIFIERS = uint176((uint256(0x0100) << 160) | uint256(uint160(0xA86e0054C51E4894D88762a017ECc5E5235f5DBA)));

    RiftRecoveryGuardian guardian;
    address safe;
    address admin = makeAddr("admin");
    address proposer = makeAddr("proposer");
    address sentinel = makeAddr("sentinel");
    address newProxy;

    function setUp() public {
        vm.createSelectFork(vm.envOr("BASE_RPC_URL", string("https://mainnet.base.org")));
        address[] memory ps = new address[](1);
        ps[0] = proposer;
        address[] memory ss = new address[](1);
        ss[0] = sentinel;
        guardian = new RiftRecoveryGuardian(admin, 3 days, SRM, 12 hours, 10, ps, ss);

        address[] memory owners = new address[](1);
        owners[0] = SHARED_SIGNER;
        bytes memory init = abi.encodeCall(
            ISafe.setup, (owners, 1, address(0), "", address(0), address(0), 0, payable(address(0)))
        );
        safe = IProxyFactory(PROXY_FACTORY_141).createProxyWithNonce(SAFE_L2_141, init, uint256(keccak256("rift-recovery-fork")));

        // The user's one passkey-signed operation: enable the SRM and add the
        // Rift guardian. (The Safe calls itself, as its 4337 module would.)
        vm.startPrank(safe);
        ISafe(safe).enableModule(address(SRM));
        SRM.addGuardianWithThreshold(address(guardian), 1);
        vm.stopPrank();

        // New passkey on the new phone -> its signer proxy (anyone can deploy it).
        uint256 x = uint256(keccak256("new-passkey-x"));
        uint256 y = uint256(keccak256("new-passkey-y"));
        newProxy = SIGNER_FACTORY.createSigner(x, y, VERIFIERS);
    }

    function _owners() internal view returns (address[] memory o) {
        o = new address[](1);
        o[0] = newProxy;
    }

    function test_fullRecovery_sharedSignerSafeEndsOwnedByNewPasskeyProxy() public {
        assertTrue(ISafe(safe).isModuleEnabled(address(SRM)));
        assertTrue(SRM.isGuardian(safe, address(guardian)));
        assertEq(SRM.threshold(safe), 1);

        bytes32 caseId = keccak256("case-fork-1");
        vm.prank(proposer);
        guardian.propose(caseId, safe, _owners());

        vm.warp(block.timestamp + 12 hours);
        guardian.execute(caseId, _owners());

        RecoveryRequest memory r = SRM.getRecoveryRequest(safe);
        (uint256 approvals, uint64 executableAt, address[] memory pending) = (r.guardiansApprovalCount, r.executableAt, r.newOwners);
        assertEq(approvals, 1);
        assertEq(pending.length, 1);
        assertEq(pending[0], newProxy);
        assertGt(executableAt, block.timestamp); // SRM grace period running

        vm.expectRevert();
        SRM.finalizeRecovery(safe); // too early

        vm.warp(uint256(executableAt));
        SRM.finalizeRecovery(safe); // anyone can finalize

        address[] memory owners = ISafe(safe).getOwners();
        assertEq(owners.length, 1);
        assertEq(owners[0], newProxy);
        assertEq(ISafe(safe).getThreshold(), 1);
    }

    function test_userWithPasskeyCancelsDuringGrace() public {
        bytes32 caseId = keccak256("case-fork-2");
        vm.prank(proposer);
        guardian.propose(caseId, safe, _owners());
        vm.warp(block.timestamp + 12 hours);
        guardian.execute(caseId, _owners());

        vm.prank(safe); // the old passkey still works: the wallet cancels
        SRM.cancelRecovery();

        uint64 executableAt = SRM.getRecoveryRequest(safe).executableAt;
        assertEq(executableAt, 0);
        vm.warp(block.timestamp + 4 days);
        vm.expectRevert();
        SRM.finalizeRecovery(safe);
        assertEq(ISafe(safe).getOwners()[0], SHARED_SIGNER);
    }

    function test_vetoedProposalNeverReachesModule() public {
        bytes32 caseId = keccak256("case-fork-3");
        vm.prank(proposer);
        guardian.propose(caseId, safe, _owners());
        vm.prank(sentinel);
        guardian.veto(caseId);
        vm.warp(block.timestamp + 12 hours);
        vm.expectRevert(RiftRecoveryGuardian.NotProposed.selector);
        guardian.execute(caseId, _owners());
        uint256 approvals = SRM.getRecoveryRequest(safe).guardiansApprovalCount;
        assertEq(approvals, 0);
    }

    function test_guardianCantRecoverASafeThatDidntAddIt() public {
        address[] memory owners = new address[](1);
        owners[0] = SHARED_SIGNER;
        bytes memory init = abi.encodeCall(
            ISafe.setup, (owners, 1, address(0), "", address(0), address(0), 0, payable(address(0)))
        );
        address other = IProxyFactory(PROXY_FACTORY_141).createProxyWithNonce(SAFE_L2_141, init, 42);
        vm.prank(proposer);
        vm.expectRevert(RiftRecoveryGuardian.NotGuardian.selector);
        guardian.propose(keccak256("case-fork-4"), other, _owners());
    }
}
