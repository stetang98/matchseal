// SPDX-License-Identifier: Apache-2.0
pragma solidity 0.8.28;

import {Script} from "forge-std/Script.sol";
import {MatchVault} from "../src/MatchVault.sol";

contract Deploy is Script {
    function run() external returns (MatchVault vault) {
        address token = vm.envAddress("MATCHSEAL_TOKEN");
        address organizer = vm.envAddress("MATCHSEAL_ORGANIZER");
        address referee = vm.envAddress("MATCHSEAL_REFEREE");
        address homeCaptain = vm.envAddress("MATCHSEAL_HOME_CAPTAIN");
        address awayCaptain = vm.envAddress("MATCHSEAL_AWAY_CAPTAIN");
        bytes32 fixtureId = vm.envBytes32("MATCHSEAL_FIXTURE_ID");
        bytes32 fixtureConfigHash = vm.envBytes32("MATCHSEAL_FIXTURE_CONFIG_HASH");
        uint256 fee = vm.envUint("MATCHSEAL_FEE");
        uint256 disputeDeadline = vm.envUint("MATCHSEAL_DISPUTE_DEADLINE");
        uint256 resolutionDeadline = vm.envUint("MATCHSEAL_RESOLUTION_DEADLINE");
        uint256 deployerKey = vm.envUint("MATCHSEAL_DEPLOYER_KEY");

        vm.startBroadcast(deployerKey);
        vault = new MatchVault(
            token,
            organizer,
            referee,
            homeCaptain,
            awayCaptain,
            fixtureId,
            fixtureConfigHash,
            fee,
            disputeDeadline,
            resolutionDeadline
        );
        vm.stopBroadcast();
    }
}
