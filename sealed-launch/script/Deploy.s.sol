// SPDX-License-Identifier: MIT
pragma solidity ^0.8.27;

import {Script, console} from "forge-std/Script.sol";
import {IERC7984} from "@openzeppelin/confidential-contracts/interfaces/IERC7984.sol";
import {SealedLaunch} from "../src/SealedLaunch.sol";

/// Demo sale on BNB testnet, paid in Zama's test cUSDC. The key stays in Foundry's keystore:
///   forge script script/Deploy.s.sol --rpc-url https://bsc-testnet-rpc.publicnode.com --account <name> --broadcast
/// Without --broadcast it only simulates. SALE_MINUTES sets how long the sale runs (default one day).
contract Deploy is Script {
    IERC7984 constant CUSDC = IERC7984(0xbD875FBC6048461f703691793049Da082CeF9e78);

    function run() external returns (SealedLaunch sale) {
        require(block.chainid == 97, "BNB testnet only: this contract is not audited");
        require(CUSDC.decimals() == 6, "pay token is not 6 decimals");
        uint256 mins = vm.envOr("SALE_MINUTES", uint256(1440));
        vm.startBroadcast();
        sale = new SealedLaunch(
            "Sealed Banana", "SBANANA", "",
            SealedLaunch.Terms(CUSDC, msg.sender, 800_000_000e6, 200_000_000e6, 10e6, 500e6, 2, uint48(block.timestamp + mins * 1 minutes))
        );
        vm.stopBroadcast();
        console.log("SealedLaunch", address(sale));
    }
}
