// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import "forge-std/Script.sol";
import {RiftRecoveryGuardian, ISocialRecoveryModule} from "../src/RiftRecoveryGuardian.sol";

/**
 * RiftRecoveryGuardian through the standard CREATE2 factory
 * (0x4e59b44847b379578588920ca78fbf26c0b4956c, present on every chain).
 * Identical constructor arguments on every chain -> the same address
 * everywhere, fully set up by the one deploy transaction.
 *
 *   forge script script/DeployRiftRecoveryGuardian.s.sol --rpc-url <rpc>              # dry run, writes recovery-guardian-deploy.json
 *   forge script script/DeployRiftRecoveryGuardian.s.sol --rpc-url <rpc> --broadcast  # deploy from an EOA
 *
 * Env:
 *   GUARDIAN_ADMIN       cold admin (veto, pause/unpause, roles, cap). Required.
 *   GUARDIAN_PROPOSERS   comma-separated proposer addresses (recovery signer). Required.
 *   GUARDIAN_SENTINELS   comma-separated sentinel addresses (watcher). Required.
 *   GUARDIAN_MODULE      Social Recovery Module (default v0.2.0 3-day 0x00480F...e7fD).
 *   GUARDIAN_VETO_DELAY  seconds between propose and execute (default 43200 = 12h).
 *   GUARDIAN_MAX_PER_DAY proposals per UTC day (default 20).
 *   GUARDIAN_ADMIN_DELAY admin hand-over delay, seconds (default 259200 = 3 days).
 *   GUARDIAN_SALT        CREATE2 salt string (default "rift-recovery-guardian-v1").
 */
contract DeployRiftRecoveryGuardianScript is Script {
    address constant FACTORY = 0x4e59b44847b379578588920cA78FbF26c0B4956C;
    address constant SRM_3_DAYS = 0x00480F5ecC008995469fA7e12c70Ef3DC9FEe7fD;

    function run() external {
        address admin = vm.envAddress("GUARDIAN_ADMIN");
        address[] memory proposers = vm.envAddress("GUARDIAN_PROPOSERS", ",");
        address[] memory sentinels = vm.envAddress("GUARDIAN_SENTINELS", ",");
        address module = vm.envOr("GUARDIAN_MODULE", SRM_3_DAYS);
        uint256 vetoDelay = vm.envOr("GUARDIAN_VETO_DELAY", uint256(12 hours));
        uint256 maxPerDay = vm.envOr("GUARDIAN_MAX_PER_DAY", uint256(20));
        uint48 adminDelay = uint48(vm.envOr("GUARDIAN_ADMIN_DELAY", uint256(3 days)));
        bytes32 salt = keccak256(bytes(vm.envOr("GUARDIAN_SALT", string("rift-recovery-guardian-v1"))));

        require(module.code.length > 0, "recovery module not deployed on this chain");

        bytes memory init = abi.encodePacked(
            type(RiftRecoveryGuardian).creationCode,
            abi.encode(admin, adminDelay, ISocialRecoveryModule(module), vetoDelay, maxPerDay, proposers, sentinels)
        );
        address predicted = vm.computeCreate2Address(salt, keccak256(init), FACTORY);
        bytes memory factoryCalldata = abi.encodePacked(salt, init);

        console.log("chain", block.chainid);
        console.log("predicted RiftRecoveryGuardian", predicted);
        console.log("already deployed", predicted.code.length > 0);

        string memory obj = "deploy";
        vm.serializeAddress(obj, "guardian", predicted);
        vm.serializeAddress(obj, "to", FACTORY);
        vm.serializeBytes32(obj, "initCodeHash", keccak256(init));
        string memory json = vm.serializeBytes(obj, "data", factoryCalldata);
        vm.writeJson(json, "./recovery-guardian-deploy.json");

        if (predicted.code.length == 0) {
            vm.startBroadcast();
            (bool ok,) = FACTORY.call(factoryCalldata);
            require(ok && predicted.code.length > 0, "deploy failed");
            vm.stopBroadcast();
        }
        console.log("RiftRecoveryGuardian", predicted);
    }
}
