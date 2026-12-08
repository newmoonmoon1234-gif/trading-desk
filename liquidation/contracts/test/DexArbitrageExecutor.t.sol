// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {Test} from "forge-std/Test.sol";
import {DexArbitrageExecutor} from "../src/DexArbitrageExecutor.sol";
import {
    MockERC20,
    MockAddressesProvider,
    MockPool,
    MockClRouter,
    MockClDeadlineRouter,
    MockAeroV2Router,
    MockFailingRouter,
    MockReentrantRouter
} from "./mocks/Mocks.sol";

/// @notice Unit tests for DexArbitrageExecutor (Phase 6) with etched
/// mocks standing in for the real Base contracts at their hardcoded
/// addresses. Real-router behaviour is covered by the fork tests
/// (DexArbitrageExecutorFork.t.sol).
contract DexArbitrageExecutorTest is Test {
    DexArbitrageExecutor public executor;
    MockPool public pool;

    address public constant WETH = 0x4200000000000000000000000000000000000006;
    address public constant USDC = 0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913;
    address public constant USDBC = 0xd9aAEc86B65D86f6A7B5B1b0c42FFA531710b6CA;
    address public constant AAVE_PROVIDER = 0xe20fCBdBfFC4Dd138cE8b2E6FBb6CB49777ad64D;
    address public constant UNISWAP_ROUTER = 0x2626664c2603336E57B271c5C0b26F421741e481;
    address public constant PANCAKE_ROUTER = 0x678Aa4bF4E210cf2166753e054d5b7c31cc7fa86;
    address public constant SLIPSTREAM_ROUTER = 0xBE6D8f0d05cC4be24d5167a3eF062215bE6D18a5;
    address public constant AERO_V2_ROUTER = 0xcF77a3Ba9A5CA399B7c97c74d54e5b1Beb874E43;
    address public constant AERO_V2_FACTORY = 0x420DD381b31aEf6683db6B902084cB0FFECe40Da;

    address public nonOwner = address(0xBEEF);
    address public recipient = address(0xCAFE);

    function setUp() public {
        // The executor is Base-mainnet-only (chain 8453), like the sniper.
        vm.chainId(8453);
        vm.warp(1_000_000);

        // Etch mock code onto the hardcoded Base addresses, then
        // configure state at those addresses.
        pool = new MockPool();
        MockAddressesProvider providerImpl = new MockAddressesProvider();
        vm.etch(AAVE_PROVIDER, address(providerImpl).code);
        MockAddressesProvider(AAVE_PROVIDER).setPool(address(pool));

        MockClRouter clImpl = new MockClRouter();
        vm.etch(UNISWAP_ROUTER, address(clImpl).code);
        vm.etch(PANCAKE_ROUTER, address(clImpl).code);
        MockClDeadlineRouter dlImpl = new MockClDeadlineRouter();
        vm.etch(SLIPSTREAM_ROUTER, address(dlImpl).code);
        MockAeroV2Router v2Impl = new MockAeroV2Router();
        vm.etch(AERO_V2_ROUTER, address(v2Impl).code);

        MockERC20 tokenImpl = new MockERC20();
        vm.etch(WETH, address(tokenImpl).code);
        vm.etch(USDC, address(tokenImpl).code);
        vm.etch(USDBC, address(tokenImpl).code);

        // Profitable mock rates by default: each leg gains 2%.
        MockClRouter(UNISWAP_ROUTER).setRate(10200, 10000);
        MockClRouter(PANCAKE_ROUTER).setRate(10200, 10000);
        MockClDeadlineRouter(SLIPSTREAM_ROUTER).setRate(10200, 10000);
        MockAeroV2Router(AERO_V2_ROUTER).setRate(10200, 10000);

        // Fund the pool (flash-loan source) and the routers (swap payouts).
        // Mock tokens are all 18 decimals, so fund in ether units.
        MockERC20(WETH).mint(address(pool), 100_000 ether);
        MockERC20(WETH).mint(PANCAKE_ROUTER, 100_000 ether);
        MockERC20(WETH).mint(AERO_V2_ROUTER, 100_000 ether);
        MockERC20(USDC).mint(UNISWAP_ROUTER, 100_000 ether);
        MockERC20(USDC).mint(SLIPSTREAM_ROUTER, 100_000 ether);
        MockERC20(USDC).mint(AERO_V2_ROUTER, 100_000 ether);

        executor = new DexArbitrageExecutor();

        // Register the standard routes used by most tests.
        executor.registerRoute(_clLeg(UNISWAP_ROUTER, DexArbitrageExecutor.RouterKind.CL_NO_DEADLINE, WETH, USDC, 500, 1));
        executor.registerRoute(_clLeg(PANCAKE_ROUTER, DexArbitrageExecutor.RouterKind.CL_NO_DEADLINE, USDC, WETH, 500, 1));
        executor.registerRoute(_clLeg(SLIPSTREAM_ROUTER, DexArbitrageExecutor.RouterKind.CL_DEADLINE, WETH, USDC, 1, 1));
        executor.registerRoute(_v2Leg(AERO_V2_ROUTER, USDC, WETH, false, 1));
        executor.registerRoute(_v2Leg(AERO_V2_ROUTER, WETH, USDC, false, 1));
    }

    // --- Helpers ---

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

    function _runUniswapPancake(uint256 amount, uint256 minProfit) internal {
        DexArbitrageExecutor.SwapLeg memory leg1 =
            _clLeg(UNISWAP_ROUTER, DexArbitrageExecutor.RouterKind.CL_NO_DEADLINE, WETH, USDC, 500, 1 ether);
        DexArbitrageExecutor.SwapLeg memory leg2 =
            _clLeg(PANCAKE_ROUTER, DexArbitrageExecutor.RouterKind.CL_NO_DEADLINE, USDC, WETH, 500, 1 ether);
        executor.executeArbitrage(WETH, amount, leg1, leg2, 1 ether, minProfit, block.timestamp + 3600);
    }

    // --- Success ---

    function test_SuccessfulArbitrage_TwoClRouters() public {
        uint256 amount = 1 ether;
        uint256 ownerBefore = MockERC20(WETH).balanceOf(address(this));
        _runUniswapPancake(amount, 0.01 ether);
        // 1.02 * 1.02 = 1.0404 out; repay 1.0005; profit 0.0399.
        uint256 profit = MockERC20(WETH).balanceOf(address(this)) - ownerBefore;
        assertEq(profit, 0.0399 ether);
        assertEq(MockERC20(WETH).balanceOf(address(executor)), 0);
        assertFalse(executor.isExecutionActive());
    }

    function test_SuccessfulArbitrage_SlipstreamLeg() public {
        DexArbitrageExecutor.SwapLeg memory leg1 =
            _clLeg(SLIPSTREAM_ROUTER, DexArbitrageExecutor.RouterKind.CL_DEADLINE, WETH, USDC, 1, 1 ether);
        DexArbitrageExecutor.SwapLeg memory leg2 =
            _clLeg(PANCAKE_ROUTER, DexArbitrageExecutor.RouterKind.CL_NO_DEADLINE, USDC, WETH, 500, 1 ether);
        uint256 before = MockERC20(WETH).balanceOf(address(this));
        executor.executeArbitrage(WETH, 1 ether, leg1, leg2, 1 ether, 0.01 ether, block.timestamp + 3600);
        assertEq(MockERC20(WETH).balanceOf(address(this)) - before, 0.0399 ether);
    }

    function test_SuccessfulArbitrage_AerodromeV2Leg() public {
        DexArbitrageExecutor.SwapLeg memory leg1 =
            _clLeg(UNISWAP_ROUTER, DexArbitrageExecutor.RouterKind.CL_NO_DEADLINE, WETH, USDC, 500, 1 ether);
        DexArbitrageExecutor.SwapLeg memory leg2 = _v2Leg(AERO_V2_ROUTER, USDC, WETH, false, 1 ether);
        uint256 before = MockERC20(WETH).balanceOf(address(this));
        executor.executeArbitrage(WETH, 1 ether, leg1, leg2, 1 ether, 0.01 ether, block.timestamp + 3600);
        assertEq(MockERC20(WETH).balanceOf(address(this)) - before, 0.0399 ether);
    }

    function test_ProfitGoesToConfiguredRecipient() public {
        executor.setProfitRecipient(recipient);
        _runUniswapPancake(1 ether, 0.01 ether);
        assertEq(MockERC20(WETH).balanceOf(recipient), 0.0399 ether);
        assertEq(MockERC20(WETH).balanceOf(address(this)), 0);
    }

    // --- Failed swaps / output / profit ---

    function test_FailedSwap_Reverts() public {
        MockFailingRouter failing = new MockFailingRouter();
        address failingRouter = address(failing);
        executor.setRouter(failingRouter, DexArbitrageExecutor.RouterKind.CL_NO_DEADLINE);
        DexArbitrageExecutor.SwapLeg memory badLeg =
            _clLeg(failingRouter, DexArbitrageExecutor.RouterKind.CL_NO_DEADLINE, WETH, USDC, 500, 1);
        executor.registerRoute(badLeg);
        DexArbitrageExecutor.SwapLeg memory leg2 =
            _clLeg(PANCAKE_ROUTER, DexArbitrageExecutor.RouterKind.CL_NO_DEADLINE, USDC, WETH, 500, 1 ether);
        vm.expectRevert("Mock router failure");
        executor.executeArbitrage(WETH, 1 ether, badLeg, leg2, 1 ether, 0.01 ether, block.timestamp + 3600);
        assertFalse(executor.isExecutionActive());
    }

    function test_InadequateOutput_Reverts() public {
        // Leg 1 minOut above what the 2% mock rate pays.
        DexArbitrageExecutor.SwapLeg memory leg1 =
            _clLeg(UNISWAP_ROUTER, DexArbitrageExecutor.RouterKind.CL_NO_DEADLINE, WETH, USDC, 500, 2 ether);
        DexArbitrageExecutor.SwapLeg memory leg2 =
            _clLeg(PANCAKE_ROUTER, DexArbitrageExecutor.RouterKind.CL_NO_DEADLINE, USDC, WETH, 500, 1 ether);
        vm.expectRevert("Too little received");
        executor.executeArbitrage(WETH, 1 ether, leg1, leg2, 1 ether, 0.01 ether, block.timestamp + 3600);
    }

    function test_ExcessiveFees_PremiumMismatchReverts() public {
        // A pool charging 100 bps instead of 5 bps must be rejected.
        pool.setPremiumBps(100);
        vm.expectRevert("Unexpected premium");
        _runUniswapPancake(1 ether, 0.01 ether);
    }

    function test_InsufficientProfit_Reverts() public {
        // Rates 1:1 both legs: round trip returns the loan minus premium.
        MockClRouter(UNISWAP_ROUTER).setRate(10000, 10000);
        MockClRouter(PANCAKE_ROUTER).setRate(10000, 10000);
        vm.expectRevert("Insufficient repayment balance");
        _runUniswapPancake(1 ether, 0.01 ether);
    }

    function test_ProfitBelowMinimum_Reverts() public {
        // Small gain (0.1% per leg) clears repayment but not minProfit.
        MockClRouter(UNISWAP_ROUTER).setRate(10010, 10000);
        MockClRouter(PANCAKE_ROUTER).setRate(10010, 10000);
        vm.expectRevert("Below minimum profit");
        _runUniswapPancake(1 ether, 0.01 ether);
    }

    // --- Callback validation ---

    function test_InvalidCallback_DirectCallReverts() public {
        vm.expectRevert("Not Aave");
        executor.executeOperation(WETH, 1 ether, 0, address(this), abi.encode(1 ether));
    }

    function test_InvalidCallback_WrongInitiatorReverts() public {
        vm.prank(address(pool));
        vm.expectRevert("Invalid initiator");
        executor.executeOperation(WETH, 1 ether, 0, address(0xDEAD), abi.encode(1 ether));
    }

    function test_InvalidCallback_NoActiveExecutionReverts() public {
        vm.prank(address(pool));
        vm.expectRevert("No active arbitrage");
        executor.executeOperation(WETH, 1 ether, 0, address(executor), abi.encode(1 ether));
    }

    // --- Routers / routes / pairs ---

    function test_InvalidRouter_UnregisteredAddressReverts() public {
        address unknown = address(0x1234567890123456789012345678901234567890);
        DexArbitrageExecutor.SwapLeg memory leg1 =
            _clLeg(unknown, DexArbitrageExecutor.RouterKind.CL_NO_DEADLINE, WETH, USDC, 500, 1 ether);
        DexArbitrageExecutor.SwapLeg memory leg2 =
            _clLeg(PANCAKE_ROUTER, DexArbitrageExecutor.RouterKind.CL_NO_DEADLINE, USDC, WETH, 500, 1 ether);
        vm.expectRevert("Router kind mismatch");
        executor.executeArbitrage(WETH, 1 ether, leg1, leg2, 1 ether, 0.01 ether, block.timestamp + 3600);
    }

    function test_InvalidRouter_WrongKindReverts() public {
        // Uniswap router presented as an Aerodrome V2 router.
        DexArbitrageExecutor.SwapLeg memory leg1 =
            _v2Leg(UNISWAP_ROUTER, WETH, USDC, false, 1 ether);
        DexArbitrageExecutor.SwapLeg memory leg2 =
            _clLeg(PANCAKE_ROUTER, DexArbitrageExecutor.RouterKind.CL_NO_DEADLINE, USDC, WETH, 500, 1 ether);
        vm.expectRevert("Router kind mismatch");
        executor.executeArbitrage(WETH, 1 ether, leg1, leg2, 1 ether, 0.01 ether, block.timestamp + 3600);
    }

    function test_UnapprovedRoute_Reverts() public {
        // Same router/tokens but a different fee tier (3000) was never registered.
        DexArbitrageExecutor.SwapLeg memory leg1 =
            _clLeg(UNISWAP_ROUTER, DexArbitrageExecutor.RouterKind.CL_NO_DEADLINE, WETH, USDC, 3000, 1 ether);
        DexArbitrageExecutor.SwapLeg memory leg2 =
            _clLeg(PANCAKE_ROUTER, DexArbitrageExecutor.RouterKind.CL_NO_DEADLINE, USDC, WETH, 500, 1 ether);
        vm.expectRevert("Route not approved");
        executor.executeArbitrage(WETH, 1 ether, leg1, leg2, 1 ether, 0.01 ether, block.timestamp + 3600);
    }

    function test_SameRouterBothLegs_Reverts() public {
        DexArbitrageExecutor.SwapLeg memory leg1 =
            _clLeg(UNISWAP_ROUTER, DexArbitrageExecutor.RouterKind.CL_NO_DEADLINE, WETH, USDC, 500, 1 ether);
        DexArbitrageExecutor.SwapLeg memory leg2 =
            _clLeg(UNISWAP_ROUTER, DexArbitrageExecutor.RouterKind.CL_NO_DEADLINE, USDC, WETH, 500, 1 ether);
        vm.expectRevert("Legs must use different routers");
        executor.executeArbitrage(WETH, 1 ether, leg1, leg2, 1 ether, 0.01 ether, block.timestamp + 3600);
    }

    function test_UnapprovedToken_Reverts() public {
        address other = address(new MockERC20());
        DexArbitrageExecutor.SwapLeg memory leg1 =
            _clLeg(UNISWAP_ROUTER, DexArbitrageExecutor.RouterKind.CL_NO_DEADLINE, other, USDC, 500, 1 ether);
        DexArbitrageExecutor.SwapLeg memory leg2 =
            _clLeg(PANCAKE_ROUTER, DexArbitrageExecutor.RouterKind.CL_NO_DEADLINE, USDC, other, 500, 1 ether);
        vm.expectRevert("Token not allowlisted");
        executor.executeArbitrage(other, 1 ether, leg1, leg2, 1 ether, 0.01 ether, block.timestamp + 3600);
    }

    function test_LegsMustConnect_Reverts() public {
        DexArbitrageExecutor.SwapLeg memory leg1 =
            _clLeg(UNISWAP_ROUTER, DexArbitrageExecutor.RouterKind.CL_NO_DEADLINE, WETH, USDC, 500, 1 ether);
        // Leg 2 starts from USDbC instead of USDC.
        DexArbitrageExecutor.SwapLeg memory leg2 =
            _clLeg(PANCAKE_ROUTER, DexArbitrageExecutor.RouterKind.CL_NO_DEADLINE, USDBC, WETH, 500, 1 ether);
        vm.expectRevert("Legs do not connect");
        executor.executeArbitrage(WETH, 1 ether, leg1, leg2, 1 ether, 0.01 ether, block.timestamp + 3600);
    }

    // --- Limits / deadline ---

    function test_ExpiredDeadline_Reverts() public {
        DexArbitrageExecutor.SwapLeg memory leg1 =
            _clLeg(UNISWAP_ROUTER, DexArbitrageExecutor.RouterKind.CL_NO_DEADLINE, WETH, USDC, 500, 1 ether);
        DexArbitrageExecutor.SwapLeg memory leg2 =
            _clLeg(PANCAKE_ROUTER, DexArbitrageExecutor.RouterKind.CL_NO_DEADLINE, USDC, WETH, 500, 1 ether);
        vm.expectRevert("Deadline expired");
        executor.executeArbitrage(WETH, 1 ether, leg1, leg2, 1 ether, 0.01 ether, block.timestamp - 1);
    }

    function test_MaxLoanExceeded_Reverts() public {
        DexArbitrageExecutor.SwapLeg memory leg1 =
            _clLeg(UNISWAP_ROUTER, DexArbitrageExecutor.RouterKind.CL_NO_DEADLINE, WETH, USDC, 500, 1 ether);
        DexArbitrageExecutor.SwapLeg memory leg2 =
            _clLeg(PANCAKE_ROUTER, DexArbitrageExecutor.RouterKind.CL_NO_DEADLINE, USDC, WETH, 500, 1 ether);
        vm.expectRevert("Loan above maximum");
        executor.executeArbitrage(WETH, 4 ether, leg1, leg2, 1 ether, 0.01 ether, block.timestamp + 3600);
    }

    function test_OwnerCanRaiseMaxLoan() public {
        executor.setMaxLoanAmount(WETH, 10 ether);
        assertEq(executor.maxLoanAmount(WETH), 10 ether);
    }

    // --- Pause / auth ---

    function test_Pause_BlocksExecutionAndUnpauseRestores() public {
        executor.pause();
        assertTrue(executor.paused());
        vm.expectRevert(abi.encodeWithSignature("EnforcedPause()"));
        _runUniswapPancake(1 ether, 0.01 ether);
        executor.unpause();
        assertFalse(executor.paused());
        _runUniswapPancake(1 ether, 0.01 ether);
    }

    function test_UnauthorizedExecution_Reverts() public {
        DexArbitrageExecutor.SwapLeg memory leg1 =
            _clLeg(UNISWAP_ROUTER, DexArbitrageExecutor.RouterKind.CL_NO_DEADLINE, WETH, USDC, 500, 1 ether);
        DexArbitrageExecutor.SwapLeg memory leg2 =
            _clLeg(PANCAKE_ROUTER, DexArbitrageExecutor.RouterKind.CL_NO_DEADLINE, USDC, WETH, 500, 1 ether);
        vm.prank(nonOwner);
        vm.expectRevert(abi.encodeWithSignature("OwnableUnauthorizedAccount(address)", nonOwner));
        executor.executeArbitrage(WETH, 1 ether, leg1, leg2, 1 ether, 0.01 ether, block.timestamp + 3600);
    }

    function test_UnauthorizedAdmin_Reverts() public {
        vm.prank(nonOwner);
        vm.expectRevert(abi.encodeWithSignature("OwnableUnauthorizedAccount(address)", nonOwner));
        executor.pause();
        vm.prank(nonOwner);
        vm.expectRevert(abi.encodeWithSignature("OwnableUnauthorizedAccount(address)", nonOwner));
        executor.setRouter(UNISWAP_ROUTER, DexArbitrageExecutor.RouterKind.NONE);
    }

    // --- Reentrancy ---

    function test_ReentrancyAttempts_Blocked_TradeStillSucceeds() public {
        MockReentrantRouter reentrant = new MockReentrantRouter();
        address reentrantRouter = address(reentrant);
        MockReentrantRouter(reentrantRouter).setExecutor(address(executor));
        MockReentrantRouter(reentrantRouter).setRate(10200, 10000);
        MockERC20(USDC).mint(reentrantRouter, 100_000 ether);

        executor.setRouter(reentrantRouter, DexArbitrageExecutor.RouterKind.CL_NO_DEADLINE);
        DexArbitrageExecutor.SwapLeg memory leg1 =
            _clLeg(reentrantRouter, DexArbitrageExecutor.RouterKind.CL_NO_DEADLINE, WETH, USDC, 500, 1 ether);
        executor.registerRoute(leg1);
        DexArbitrageExecutor.SwapLeg memory leg2 =
            _clLeg(PANCAKE_ROUTER, DexArbitrageExecutor.RouterKind.CL_NO_DEADLINE, USDC, WETH, 500, 1 ether);

        uint256 before = MockERC20(WETH).balanceOf(address(this));
        executor.executeArbitrage(WETH, 1 ether, leg1, leg2, 1 ether, 0.01 ether, block.timestamp + 3600);
        assertEq(MockERC20(WETH).balanceOf(address(this)) - before, 0.0399 ether);
        assertFalse(MockReentrantRouter(reentrantRouter).directCallbackSucceeded());
        assertFalse(MockReentrantRouter(reentrantRouter).reentrantExecuteSucceeded());
    }

    // --- Shared base math / recovery ---

    function test_FlashLoanPremiumMath() public {
        assertEq(executor.flashLoanPremium(10_000), 5);
        assertEq(executor.flashLoanPremium(1 ether), 0.0005 ether);
        assertEq(executor.flashLoanRepayment(1 ether), 1.0005 ether);
    }

    function test_WithdrawToken_OnlyOwner() public {
        MockERC20(WETH).mint(address(executor), 5 ether);
        executor.withdrawToken(WETH, 5 ether);
        assertEq(MockERC20(WETH).balanceOf(address(this)), 5 ether);
        vm.prank(nonOwner);
        vm.expectRevert(abi.encodeWithSignature("OwnableUnauthorizedAccount(address)", nonOwner));
        executor.withdrawToken(WETH, 1);
    }

    function test_AllowlistState() public {
        assertTrue(executor.approvedToken(WETH));
        assertTrue(executor.approvedToken(USDC));
        assertTrue(executor.approvedToken(USDBC));
        // Only the four verified routers are allowlisted: no entry
        // exists for any other router address, and no route through
        // one can register.
        assertEq(uint256(executor.routerKind(address(0x1111111111111111111111111111111111111111))), 0);
        assertEq(uint256(executor.routerKind(UNISWAP_ROUTER)), uint256(DexArbitrageExecutor.RouterKind.CL_NO_DEADLINE));
        assertEq(uint256(executor.routerKind(SLIPSTREAM_ROUTER)), uint256(DexArbitrageExecutor.RouterKind.CL_DEADLINE));
        assertEq(uint256(executor.routerKind(AERO_V2_ROUTER)), uint256(DexArbitrageExecutor.RouterKind.AERO_V2));
    }
}
