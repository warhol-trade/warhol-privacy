// SPDX-License-Identifier: MIT
pragma solidity ^0.8.27;

import {Script, console} from "forge-std/Script.sol";
import {ConfidentialBNB, ConfidentialTokenDeployer, IWBNB} from "../src/ConfidentialToken.sol";
import {SealedPoolLauncherFactory} from "../src/SealedPoolLauncher.sol";
import {LaunchVaultAddresses} from "src/flap/LaunchVaultAddresses.sol";

/// Sealed pool launches on BNB testnet. Flap then has to open the factory before anyone can start a round.
///   forge script script/DeployPool.s.sol --rpc-url https://bsc-testnet-rpc.publicnode.com --account <name> --broadcast
/// Without --broadcast it only simulates.
contract DeployPool is Script {
    function run() external returns (SealedPoolLauncherFactory factory) {
        require(block.chainid == 97, "BNB testnet only: these contracts are not audited");
        vm.startBroadcast();
        ConfidentialBNB cBNB = new ConfidentialBNB(IWBNB(0xae13d989daC2f0dEbFf460aC112a837C89BAa7cd));
        factory = new SealedPoolLauncherFactory(LaunchVaultAddresses.hub(), cBNB, new ConfidentialTokenDeployer());
        vm.stopBroadcast();
        console.log("Confidential BNB", address(cBNB));
        console.log("Factory for Flap to open", address(factory));
    }
}
