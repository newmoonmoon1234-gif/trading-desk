// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {Test} from "forge-std/Test.sol";
import {DexArbitrageExecutor} from "../src/DexArbitrageExecutor.sol";

/// @notice Base fork tests for DexArbitrageExecutor (Phase 6).
/// Run with: `forge test --match-contract DexArbitrageExecutorForkTest
/// --fork-url https://base.nodely.dev` (read-only fork, no keys).
/// These tests execute REAL flash loans + REAL swaps against the live
/// Base deployments. A round trip at current spreads is expected to be
/// UNPROFITABLE, so tests 2–4 do not assert success: they assert the
/// trade either succeeds with real profit or reverts ONLY at the profit
/// check — proving both real router calls executed and the flash loan
/// repaid. A revert anywhere earlier (router interface mismatch, bad
/// path encoding, wrong premium) fails the test with its reason.
contract DexArbitrageExecutorForkTest is Test {
    DexArbitrageExecutor public executor;

    address public constant WETH = 0x4200000000000000000000000000000000000006;
    address public constant USDC = 0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913;
    address public constant UNISWAP_ROUTER = 0x2626664c2603336E57B271c5C0b26F421741e481;
    address public constant PANCAKE_ROUTER = 0x678Aa4bF4E210cf2166753e054d5b7c31cc7fa86;
    address public constant SLIPSTREAM_ROUTER = 0xBE6D8f0d05cC4be24d5167a3eF062215bE6D18a5;
    address public constant AERO_V2_ROUTER = 0xcF77a3Ba9A5CA399B7c97c74d54e5b1Beb874E43;
    address public constant AERO_V2_FACTORY = 0x420DD381b31aEf6683db6B902084cB0FFECe40Da;

    function setUp() public {
        // Fork-only suite: without --fork-url the chain is 31337 and
        // the live Base contracts do not exist, so skip instead of
        // failing the constructor's live-code checks.
        if (block.chainid != 8453) vm.skip(true);
        executor = new DexArbitrageExecutor();
        // Register the real routes used by the fork tests.
        executor.registerRoute(_clLeg(UNISWAP_ROUTER, DexArbitrageExecutor.RouterKind.CL_NO_DEADLINE, WETH, USDC, 500, 1));
        executor.registerRoute(_clLeg(UNISWAP_ROUTER, DexArbitrageExecutor.RouterKind.CL_NO_DEADLINE, USDC, WETH, 500, 1));
        executor.registerRoute(_clLeg(PANCAKE_ROUTER, DexArbitrageExecutor.RouterKind.CL_NO_DEADLINE, WETH, USDC, 500, 1));
        executor.registerRoute(_clLeg(PANCAKE_ROUTER, DexArbitrageExecutor.RouterKind.CL_NO_DEADLINE, USDC, WETH, 500, 1));
        executor.registerRoute(_clLeg(SLIPSTREAM_ROUTER, DexArbitrageExecutor.RouterKind.CL_DEADLINE, WETH, USDC, 1, 1));
        executor.registerRoute(_v2Leg(AERO_V2_ROUTER, USDC, WETH, false, 1));
    }

    function _clPath(address tokenIn, address tokenOut, uint24 segment) internal pure returns (bytes memory) {
        return abi.encodePacked(tokenIn, segment, tokenOut);
    }

    function _clLeg(address router, DexArbitrageExecutor.RouterKind kind, address tokenIn, address tokenOut, uint24 segment, uint256 minOut)
        internal
        pure
        returns (DexArbitrageExecutor.SwapLeg memory)
    {
        return DexArbitrageExecutor.SwapLeg({
            router: router,
            kind: kind,
            tokenIn: tokenIn,
            tokenOut: tokenOut,
            path: _clPath(tokenIn, tokenOut, segment),
            stable: false,
            factory: address(0),
            minOut: minOut
        });
    }

    function _v2Leg(address router, address tokenIn, address tokenOut, bool stable, uint256 minOut)
        internal
        pure
        returns (DexArbitrageExecutor.SwapLeg memory)
    {
        return DexArbitrageExecutor.SwapLeg({
            router: router,
            kind: DexArbitrageExecutor.RouterKind.AERO_V2,
            tokenIn: tokenIn,
            tokenOut: tokenOut,
            path: "",
            stable: stable,
            factory: AERO_V2_FACTORY,
            minOut: minOut
        });
    }

    /// @notice Attempt one round trip, returning "success" or the revert
    /// reason string. minOut/minProfit are set to the floor (1) so the
    /// only expected failure is the profit check.
    function _attempt(DexArbitrageExecutor.SwapLeg memory leg1, DexArbitrageExecutor.SwapLeg memory leg2)
        internal
        returns (string memory)
    {
        try executor.executeArbitrage(WETH, 0.1 ether, leg1, leg2, 1, 1, block.timestamp + 3600) {
            return "success";
        } catch Error(string memory reason) {
            return reason;
        } catch (bytes memory lowLevel) {
            return string(lowLevel);
        }
    }

    function _assertReachedProfitCheck(string memory outcome) internal pure {
        // Either the round trip was genuinely profitable at this block,
        // or it reverted only at the profit/repayment check — both prove
        // the flash loan + both real swaps executed. Any other revert
        // (router interface, path, premium) is a real failure.
        if (keccak256(bytes(outcome)) == keccak256(bytes("success"))) return;
        bool ok = keccak256(bytes(outcome)) == keccak256(bytes("Below minimum profit"))
            || keccak256(bytes(outcome)) == keccak256(bytes("Insufficient repayment balance"))
            || keccak256(bytes(outcome)) == keccak256(bytes("No net profit"));
        assertTrue(ok, string.concat("unexpected fork revert: ", outcome));
    }

    function testFork_DeployAndAllowlist() public view {
        assertEq(uint256(executor.routerKind(UNISWAP_ROUTER)), uint256(DexArbitrageExecutor.RouterKind.CL_NO_DEADLINE));
        assertEq(uint256(executor.routerKind(PANCAKE_ROUTER)), uint256(DexArbitrageExecutor.RouterKind.CL_NO_DEADLINE));
        assertEq(uint256(executor.routerKind(SLIPSTREAM_ROUTER)), uint256(DexArbitrageExecutor.RouterKind.CL_DEADLINE));
        assertEq(uint256(executor.routerKind(AERO_V2_ROUTER)), uint256(DexArbitrageExecutor.RouterKind.AERO_V2));
        assertTrue(executor.approvedToken(WETH));
        assertTrue(executor.approvedToken(USDC));
        assertEq(executor.maxLoanAmount(WETH), 3 ether);
        assertEq(executor.profitRecipient(), address(this));
        assertFalse(executor.paused());
    }

    function testFork_UniswapThenAerodromeV2_ReachesProfitCheck() public {
        DexArbitrageExecutor.SwapLeg memory leg1 =
            _clLeg(UNISWAP_ROUTER, DexArbitrageExecutor.RouterKind.CL_NO_DEADLINE, WETH, USDC, 500, 1);
        DexArbitrageExecutor.SwapLeg memory leg2 = _v2Leg(AERO_V2_ROUTER, USDC, WETH, false, 1);
        _assertReachedProfitCheck(_attempt(leg1, leg2));
    }

    function testFork_PancakeThenUniswap_ReachesProfitCheck() public {
        DexArbitrageExecutor.SwapLeg memory leg1 =
            _clLeg(PANCAKE_ROUTER, DexArbitrageExecutor.RouterKind.CL_NO_DEADLINE, WETH, USDC, 500, 1);
        DexArbitrageExecutor.SwapLeg memory leg2 =
            _clLeg(UNISWAP_ROUTER, DexArbitrageExecutor.RouterKind.CL_NO_DEADLINE, USDC, WETH, 500, 1);
        _assertReachedProfitCheck(_attempt(leg1, leg2));
    }

    function testFork_SlipstreamThenUniswap_ReachesProfitCheck() public {
        DexArbitrageExecutor.SwapLeg memory leg1 =
            _clLeg(SLIPSTREAM_ROUTER, DexArbitrageExecutor.RouterKind.CL_DEADLINE, WETH, USDC, 1, 1);
        DexArbitrageExecutor.SwapLeg memory leg2 =
            _clLeg(UNISWAP_ROUTER, DexArbitrageExecutor.RouterKind.CL_NO_DEADLINE, USDC, WETH, 500, 1);
        _assertReachedProfitCheck(_attempt(leg1, leg2));
    }

    function testFork_ExpiredDeadline_Reverts() public {
        DexArbitrageExecutor.SwapLeg memory leg1 =
            _clLeg(UNISWAP_ROUTER, DexArbitrageExecutor.RouterKind.CL_NO_DEADLINE, WETH, USDC, 500, 1);
        DexArbitrageExecutor.SwapLeg memory leg2 =
            _clLeg(PANCAKE_ROUTER, DexArbitrageExecutor.RouterKind.CL_NO_DEADLINE, USDC, WETH, 500, 1);
        vm.expectRevert("Deadline expired");
        executor.executeArbitrage(WETH, 0.1 ether, leg1, leg2, 1, 1, block.timestamp - 1);
    }

    function testFork_InvalidRouter_Reverts() public {
        address unknown = address(0x1234567890123456789012345678901234567890);
        DexArbitrageExecutor.SwapLeg memory leg1 =
            _clLeg(unknown, DexArbitrageExecutor.RouterKind.CL_NO_DEADLINE, WETH, USDC, 500, 1);
        DexArbitrageExecutor.SwapLeg memory leg2 =
            _clLeg(PANCAKE_ROUTER, DexArbitrageExecutor.RouterKind.CL_NO_DEADLINE, USDC, WETH, 500, 1);
        vm.expectRevert("Router kind mismatch");
        executor.executeArbitrage(WETH, 0.1 ether, leg1, leg2, 1, 1, block.timestamp + 3600);
    }

    function testFork_UnapprovedRoute_Reverts() public {
        // Fee tier 3000 was never registered for this pair.
        DexArbitrageExecutor.SwapLeg memory leg1 =
            _clLeg(UNISWAP_ROUTER, DexArbitrageExecutor.RouterKind.CL_NO_DEADLINE, WETH, USDC, 3000, 1);
        DexArbitrageExecutor.SwapLeg memory leg2 =
            _clLeg(PANCAKE_ROUTER, DexArbitrageExecutor.RouterKind.CL_NO_DEADLINE, USDC, WETH, 500, 1);
        vm.expectRevert("Route not approved");
        executor.executeArbitrage(WETH, 0.1 ether, leg1, leg2, 1, 1, block.timestamp + 3600);
    }
}
