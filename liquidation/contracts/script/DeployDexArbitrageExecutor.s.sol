// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {Script, console} from "forge-std/Script.sol";
import {DexArbitrageExecutor} from "../src/DexArbitrageExecutor.sol";

/// @notice Deploy DexArbitrageExecutor to Base (chain 8453). Phase 13.
///
/// The constructor takes NO arguments: router/token/pair allowlists and
/// per-token loan caps are hardcoded constants (docs/DEX-VENUES.md),
/// and `profitRecipient` defaults to the deployer (the owner key).
///
/// Deploy ONLY on Base mainnet (or a fork with the live deployments
/// etched in): the constructor reverts unless all four allowlisted
/// routers and the Aave Pool have code.
///
/// The signer comes from forge flags, NEVER from this file:
///   forge script contracts/script/DeployDexArbitrageExecutor.s.sol \
///     --rpc-url <base-rpc-url> --account <owner-keystore> --broadcast
/// (or --ledger). No private key, keystore path, or RPC credential is
/// stored here. See docs/EXECUTION-READINESS.md §3 for the full
/// deployment sequence: deploy -> Basescan verify -> owner route
/// registration -> record the address in the Worker + scanner config
/// -> simulateArbExecutorCall against the deployed address -> only
/// then enable the prepare gate, with explicit operator approval.
contract DeployDexArbitrageExecutorScript is Script {
    function run() external {
        require(block.chainid == 8453, "Deploy only on Base mainnet (8453)");
        vm.startBroadcast();
        DexArbitrageExecutor executor = new DexArbitrageExecutor();
        console.log("DexArbitrageExecutor deployed at:", address(executor));
        console.log("Owner / profitRecipient:", executor.profitRecipient());
        console.log("Max loan WETH (wei):", executor.maxLoanAmount(executor.WETH()));
        console.log("Max loan USDC (units):", executor.maxLoanAmount(executor.USDC()));
        console.log("Max loan USDbC (units):", executor.maxLoanAmount(executor.USDBC()));
        vm.stopBroadcast();
    }
}
