// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;
import {Script, console} from "forge-std/Script.sol";
import {BaseLiquidationSniper} from "../src/BaseLiquidationSniper.sol";

contract DeployScript is Script {
    function run() external {
        vm.startBroadcast();
        BaseLiquidationSniper sniper = new BaseLiquidationSniper();
        console.log("Sniper deployed at:", address(sniper));
        vm.stopBroadcast();
    }
}
