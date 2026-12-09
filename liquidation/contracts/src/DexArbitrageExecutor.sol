// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {FlashLoanBase} from "./FlashLoanBase.sol";
import {IERC20} from "../lib/openzeppelin-contracts/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "../lib/openzeppelin-contracts/contracts/token/ERC20/utils/SafeERC20.sol";

/// @title DexArbitrageExecutor
/// @notice Separate DEX arbitrage executor (Phase 6). The deployed
/// `BaseLiquidationSniper.sol` is Aave-liquidation-specific; arbitrage
/// is NOT forced through it. This contract borrows one token from Aave
/// (atomic flash loan), swaps it through two DIFFERENT allowlisted DEX
/// routers (leg 1 then leg 2 back to the borrowed token), repays the
/// loan + 5 bps premium atomically, and transfers ONLY the verified
/// excess profit to the approved recipient.
///
/// Security model (nothing here is AI-controlled at execution time):
/// - No generic call, no arbitrary router, no arbitrary calldata. Every
///   leg must match an owner-registered route exactly (router + kind +
///   tokens + path/stable/factory). The owner (operator) registers
///   routes; the AI/scanner only ever proposes parameters that must
///   match a registered route, or the transaction reverts.
/// - Routers are allowlisted by address AND kind. Only the four
///   verified routers (docs/DEX-VENUES.md) are allowlisted;
///   Curve has no liquid pool for the allowlisted pairs and is NOT
///   routable here at all.
/// - Tokens and pairs are allowlisted (WETH/USDC and WETH/USDbC, both
///   directions). A leg naming any other token reverts.
/// - Every swap enforces a per-leg minimum output, the whole trade
///   enforces a deadline, a per-token maximum loan amount, and a
///   minimum net profit (after premium). Repayment is verified against
///   the actual balance before the Pool is approved.
/// - Pausable (the deployed sniper has no pause — not repeated here)
///   and OpenZeppelin `ReentrancyGuard` on the entry point. The flash
///   loan callback is NOT itself `nonReentrant` on purpose: Aave calls
///   it inside the entry point's guard, so marking it would revert
///   every loan. It is protected by the callback guard in
///   `FlashLoanBase` plus the `active` flag below.
///
/// Events: failures REVERT the whole transaction atomically, so a
/// failure event could never persist on-chain (a revert rolls state
/// and logs back). Failures are therefore observable as revert reasons
/// (`"Below minimum profit"`, `"Deadline expired"`, …), never as
/// events — `ArbitrageStarted` / `ArbitrageExecuted` are the persisted
/// record, and a reverted `eth_call` simulation is the scanner's
/// failure signal (see scanner/arbitrage.mjs).
/// @dev Not deployed yet. Deployment is a Phase 13 step: deploy, verify
/// on Basescan, then record the address in
/// `src/domain/execution-validation.js` (DEX_ARBITRAGE_EXECUTOR_ADDRESS)
/// — until then the Worker allowlist for dex_arbitrage stays empty and
/// every dex_arbitrage proposal is rejected.
contract DexArbitrageExecutor is FlashLoanBase {
    using SafeERC20 for IERC20;

    // --- Verified Base addresses (docs/DEX-VENUES.md; use ONLY these) ---
    address public constant WETH = 0x4200000000000000000000000000000000000006;
    address public constant USDC = 0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913;
    address public constant USDBC = 0xd9aAEc86B65D86f6A7B5B1b0c42FFA531710b6CA;

    address public constant UNISWAP_ROUTER = 0x2626664c2603336E57B271c5C0b26F421741e481;
    address public constant PANCAKE_SMART_ROUTER = 0x678Aa4bF4E210cf2166753e054d5b7c31cc7fa86;
    address public constant SLIPSTREAM_ROUTER = 0xBE6D8f0d05cC4be24d5167a3eF062215bE6D18a5;
    address public constant AERODROME_V2_ROUTER = 0xcF77a3Ba9A5CA399B7c97c74d54e5b1Beb874E43;
    address public constant AERODROME_V2_FACTORY = 0x420DD381b31aEf6683db6B902084cB0FFECe40Da;

    /// @notice Router interface kind. The kind is part of the route
    /// identity: a router called with the wrong struct would revert or
    /// misbehave, so the executor dispatches strictly by kind.
    /// - CL_NO_DEADLINE: Uniswap V3 SwapRouter02 / PancakeSwap V3
    ///   SmartRouter `exactInput({path, recipient, amountIn,
    ///   amountOutMinimum})` — no deadline in the struct (PancakeSwap's
    ///   SmartRouter struct differs from Uniswap's only in
    ///   `exactInputSingle`, which this contract never calls).
    /// - CL_DEADLINE: Aerodrome Slipstream SwapRouter
    ///   `exactInput({path, recipient, deadline, amountIn,
    ///   amountOutMinimum})` — Slipstream paths carry tickSpacing, not fee.
    /// - AERO_V2: Aerodrome V2 Router
    ///   `swapExactTokensForTokens(amountIn, amountOutMin, routes, to,
    ///   deadline)` with a single-hop `{from, to, stable, factory}` route.
    enum RouterKind {
        NONE,
        CL_NO_DEADLINE,
        CL_DEADLINE,
        AERO_V2
    }

    struct SwapLeg {
        address router;
        RouterKind kind;
        address tokenIn;
        address tokenOut;
        bytes path; // CL routers only; empty for Aerodrome V2
        bool stable; // Aerodrome V2 only
        address factory; // Aerodrome V2 only
        uint256 minOut;
    }

    struct ActiveExecution {
        bool active;
        address tokenIn;
        address tokenOut;
        uint256 loanAmount;
        uint256 minFinalOut;
        uint256 minProfit;
        uint256 deadline;
        uint256 initialBalance;
        SwapLeg leg1;
        SwapLeg leg2;
    }

    // --- Allowlist state (owner-settable; execution only ever reads) ---
    mapping(address => RouterKind) public routerKind;
    mapping(address => bool) public approvedToken;
    mapping(bytes32 => bool) public approvedPair; // keccak256(tokenIn, tokenOut)
    mapping(bytes32 => bool) public approvedRoute; // routeHash(leg) without minOut
    mapping(address => uint256) public maxLoanAmount; // per token, in token units

    address public profitRecipient;

    ActiveExecution internal execution;

    // --- Events ---
    event ArbitrageStarted(
        address indexed tokenIn,
        address indexed tokenOut,
        uint256 loanAmount,
        address leg1Router,
        address leg2Router,
        uint256 deadline
    );
    event ArbitrageExecuted(
        address indexed tokenIn,
        address indexed tokenOut,
        uint256 loanAmount,
        uint256 premium,
        uint256 leg1Out,
        uint256 leg2Out,
        uint256 netProfit,
        address leg1Router,
        address leg2Router
    );
    event RouterUpdated(address indexed router, RouterKind kind);
    event TokenApprovalUpdated(address indexed token, bool approved);
    event PairApprovalUpdated(address indexed tokenIn, address indexed tokenOut, bool approved);
    event RouteRegistered(bytes32 indexed routeHash, address indexed router);
    event RouteUnregistered(bytes32 indexed routeHash, address indexed router);
    event MaxLoanAmountUpdated(address indexed token, uint256 amount);
    event ProfitRecipientUpdated(address indexed recipient);
    event TokensWithdrawn(address indexed token, uint256 amount, address indexed recipient);

    // `onlyOwner` is inherited from OpenZeppelin Ownable (reverts with
    // OwnableUnauthorizedAccount, not a "Not owner" string).

    constructor() FlashLoanBase() {
        require(UNISWAP_ROUTER.code.length > 0, "Invalid Uniswap router");
        require(PANCAKE_SMART_ROUTER.code.length > 0, "Invalid PancakeSwap router");
        require(SLIPSTREAM_ROUTER.code.length > 0, "Invalid Slipstream router");
        require(AERODROME_V2_ROUTER.code.length > 0, "Invalid Aerodrome V2 router");

        routerKind[UNISWAP_ROUTER] = RouterKind.CL_NO_DEADLINE;
        routerKind[PANCAKE_SMART_ROUTER] = RouterKind.CL_NO_DEADLINE;
        routerKind[SLIPSTREAM_ROUTER] = RouterKind.CL_DEADLINE;
        routerKind[AERODROME_V2_ROUTER] = RouterKind.AERO_V2;

        approvedToken[WETH] = true;
        approvedToken[USDC] = true;
        approvedToken[USDBC] = true;

        // Allowlisted pairs, both directions (docs/DEX-VENUES.md).
        approvedPair[keccak256(abi.encode(WETH, USDC))] = true;
        approvedPair[keccak256(abi.encode(USDC, WETH))] = true;
        approvedPair[keccak256(abi.encode(WETH, USDBC))] = true;
        approvedPair[keccak256(abi.encode(USDBC, WETH))] = true;

        // Conservative per-token loan caps (policy maxTradeUsd is $5,000;
        // ~$1,640/WETH at Phase 2 quote time, so 3 WETH ≈ $4,920).
        maxLoanAmount[WETH] = 3 ether;
        maxLoanAmount[USDC] = 5_000_000_000; // 5,000 USDC (6 decimals)
        maxLoanAmount[USDBC] = 5_000_000_000; // 5,000 USDbC (6 decimals)

        profitRecipient = msg.sender;
    }

    // ------------------------------------------------
    // ROUTE IDENTITY
    // ------------------------------------------------

    /// @notice Identity of a route, excluding `minOut` (per-trade
    /// slippage, chosen by the caller each execution). The owner
    /// registers routes by this hash; execution requires an exact match.
    function routeHash(SwapLeg calldata leg) public pure returns (bytes32) {
        return keccak256(
            abi.encode(leg.router, leg.kind, leg.tokenIn, leg.tokenOut, leg.path, leg.stable, leg.factory)
        );
    }

    function _routeHash(SwapLeg storage leg) internal view returns (bytes32) {
        return keccak256(
            abi.encode(leg.router, leg.kind, leg.tokenIn, leg.tokenOut, leg.path, leg.stable, leg.factory)
        );
    }

    // ------------------------------------------------
    // OWNER ADMIN (allowlist / limits / recipient)
    // ------------------------------------------------

    /// @notice Allow a router (with its interface kind) or remove it
    /// (kind NONE). Only the four verified routers are allowlisted at
    /// deploy time; adding any other router is an explicit owner action
    /// and must be verified against official deployments first.
    function setRouter(address router, RouterKind kind) external onlyOwner {
        require(router != address(0), "Invalid router");
        require(!execution.active, "Execution active");
        routerKind[router] = kind;
        emit RouterUpdated(router, kind);
    }

    function setTokenApproval(address token, bool approved) external onlyOwner {
        require(token != address(0), "Invalid token");
        approvedToken[token] = approved;
        emit TokenApprovalUpdated(token, approved);
    }

    function setPairApproval(address tokenIn, address tokenOut, bool approved) external onlyOwner {
        require(tokenIn != address(0) && tokenOut != address(0), "Invalid token");
        require(tokenIn != tokenOut, "Same token");
        approvedPair[keccak256(abi.encode(tokenIn, tokenOut))] = approved;
        emit PairApprovalUpdated(tokenIn, tokenOut, approved);
    }

    /// @notice Register one exact route (router + kind + tokens + path /
    /// stable + factory). Registration validates the leg shape; the
    /// route hash is what execution checks. `minOut` is NOT part of the
    /// route — it is per-trade slippage supplied at execution time.
    function registerRoute(SwapLeg calldata leg) external onlyOwner {
        _validateLegShape(leg);
        approvedRoute[routeHash(leg)] = true;
        emit RouteRegistered(routeHash(leg), leg.router);
    }

    function unregisterRoute(SwapLeg calldata leg) external onlyOwner {
        require(!execution.active, "Execution active");
        approvedRoute[routeHash(leg)] = false;
        emit RouteUnregistered(routeHash(leg), leg.router);
    }

    function setMaxLoanAmount(address token, uint256 amount) external onlyOwner {
        require(token != address(0), "Invalid token");
        maxLoanAmount[token] = amount;
        emit MaxLoanAmountUpdated(token, amount);
    }

    function setProfitRecipient(address recipient) external onlyOwner {
        require(recipient != address(0), "Invalid recipient");
        profitRecipient = recipient;
        emit ProfitRecipientUpdated(recipient);
    }

    // ------------------------------------------------
    // ARBITRAGE EXECUTION
    // ------------------------------------------------

    /// @notice Execute one atomic arbitrage round trip, funded by an
    /// Aave flash loan. Only the owner may call it; execution gates in
    /// the Worker/scanner stay disabled until deployment (Phase 13).
    /// @param tokenIn Borrowed token (also the profit token).
    /// @param amount Flash-loan amount, in `tokenIn` units.
    /// @param leg1 First swap: tokenIn -> intermediate token.
    /// @param leg2 Second swap: intermediate token -> tokenIn. Must use
    ///   a DIFFERENT router than leg1 (different venue).
    /// @param minFinalOut Minimum acceptable final tokenIn output.
    /// @param minProfit Minimum net profit (tokenIn units, after premium).
    /// @param deadline Unix timestamp; the trade and both router calls
    ///   must complete by this time.
    function executeArbitrage(
        address tokenIn,
        uint256 amount,
        SwapLeg calldata leg1,
        SwapLeg calldata leg2,
        uint256 minFinalOut,
        uint256 minProfit,
        uint256 deadline
    ) external onlyOwner whenNotPaused nonReentrant {
        require(!execution.active, "Execution already active");
        require(block.timestamp <= deadline, "Deadline expired");
        require(tokenIn != address(0) && approvedToken[tokenIn], "Token not allowlisted");
        require(amount > 0, "Zero loan amount");
        require(amount <= maxLoanAmount[tokenIn], "Loan above maximum");
        require(minFinalOut > 0, "Zero minimum output");
        require(minProfit > 0, "Zero minimum profit");
        require(leg1.tokenIn == tokenIn, "Leg1 wrong input token");
        require(leg2.tokenOut == tokenIn, "Leg2 wrong output token");
        require(leg1.tokenOut == leg2.tokenIn, "Legs do not connect");
        require(leg1.tokenOut != tokenIn, "Legs must round-trip");
        require(leg1.router != leg2.router, "Legs must use different routers");
        require(leg2.minOut >= minFinalOut, "Leg2 minOut below final minimum");
        _validateLeg(leg1);
        _validateLeg(leg2);

        uint256 initialBalance = IERC20(tokenIn).balanceOf(address(this));

        execution.active = true;
        execution.tokenIn = tokenIn;
        execution.tokenOut = leg1.tokenOut;
        execution.loanAmount = amount;
        execution.minFinalOut = minFinalOut;
        execution.minProfit = minProfit;
        execution.deadline = deadline;
        execution.initialBalance = initialBalance;
        execution.leg1 = leg1;
        execution.leg2 = leg2;

        emit ArbitrageStarted(tokenIn, leg1.tokenOut, amount, leg1.router, leg2.router, deadline);

        POOL.flashLoanSimple(address(this), tokenIn, amount, abi.encode(amount), 0);

        // The loan is repaid atomically inside executeOperation. What
        // remains above the starting balance is verified profit only.
        uint256 finalBalance = IERC20(tokenIn).balanceOf(address(this));
        require(finalBalance >= initialBalance, "Balance below starting amount");
        uint256 profit = finalBalance - initialBalance;
        require(profit > 0, "No net profit");
        require(profit >= minProfit, "Below minimum profit");

        // Clear execution state before the external transfer.
        delete execution;

        // Only newly earned profit leaves the contract. Original
        // contract balances remain untouched.
        IERC20(tokenIn).safeTransfer(profitRecipient, profit);
    }

    // ------------------------------------------------
    // AAVE FLASH LOAN CALLBACK
    // ------------------------------------------------

    function executeOperation(address asset, uint256 amount, uint256 premium, address initiator, bytes calldata params)
        external
        override
        returns (bool)
    {
        _validateFlashLoanCallback(initiator);
        require(execution.active, "No active arbitrage");
        require(asset == execution.tokenIn, "Wrong loan asset");
        require(amount == execution.loanAmount, "Wrong loan amount");
        require(abi.decode(params, (uint256)) == amount, "Params mismatch");
        require(block.timestamp <= execution.deadline, "Deadline expired");
        // The premium Aave reports must equal the 5 bps formula; if
        // Aave governance ever changes it, this reverts rather than
        // silently repaying the wrong amount.
        require(premium == flashLoanPremium(amount), "Unexpected premium");

        IERC20 tokenIn = IERC20(asset);
        require(
            tokenIn.balanceOf(address(this)) == execution.initialBalance + amount, "Unexpected loan balance"
        );

        // Leg 1: borrowed token -> intermediate token.
        uint256 leg1Out = _swapLeg(execution.leg1, amount);
        require(leg1Out >= execution.leg1.minOut, "Leg1 insufficient output");

        // Leg 2: intermediate token -> borrowed token.
        uint256 leg2Out = _swapLeg(execution.leg2, leg1Out);
        require(leg2Out >= execution.leg2.minOut, "Leg2 insufficient output");
        require(leg2Out >= execution.minFinalOut, "Final output below minimum");

        // Verify repayment + profit BEFORE approving the Pool.
        uint256 repayment = amount + premium;
        uint256 requiredBalance = execution.initialBalance + repayment;
        uint256 currentBalance = tokenIn.balanceOf(address(this));
        require(currentBalance > requiredBalance, "Insufficient repayment balance");
        uint256 netProfit = currentBalance - requiredBalance;
        require(netProfit >= execution.minProfit, "Below minimum profit");

        _approveRepayment(asset, repayment, premium);

        emit ArbitrageExecuted(
            asset,
            execution.tokenOut,
            amount,
            premium,
            leg1Out,
            leg2Out,
            netProfit,
            execution.leg1.router,
            execution.leg2.router
        );

        return true;
    }

    // ------------------------------------------------
    // LEG VALIDATION + DISPATCH
    // ------------------------------------------------

    /// @notice Shape checks for a leg at registration time (no
    /// allowlist lookups — those are checked again at execution).
    function _validateLegShape(SwapLeg calldata leg) internal view {
        require(leg.router != address(0), "Invalid router");
        require(routerKind[leg.router] == leg.kind, "Router kind mismatch");
        require(leg.kind != RouterKind.NONE, "Router not allowlisted");
        require(leg.tokenIn != address(0) && leg.tokenOut != address(0), "Invalid leg token");
        require(leg.tokenIn != leg.tokenOut, "Leg tokens must differ");
        require(approvedToken[leg.tokenIn] && approvedToken[leg.tokenOut], "Leg token not allowlisted");
        require(approvedPair[keccak256(abi.encode(leg.tokenIn, leg.tokenOut))], "Leg pair not allowlisted");
        if (leg.kind == RouterKind.AERO_V2) {
            require(leg.path.length == 0, "V2 leg must not carry a path");
            require(leg.factory != address(0), "V2 leg needs a factory");
        } else {
            require(leg.factory == address(0), "CL leg must not carry a factory");
            _validateClPath(leg.path, leg.tokenIn, leg.tokenOut);
        }
    }

    /// @notice Full leg check at execution time: shape + route approval.
    function _validateLeg(SwapLeg calldata leg) internal view {
        _validateLegShape(leg);
        require(leg.minOut > 0, "Zero leg minimum output");
        require(approvedRoute[routeHash(leg)], "Route not approved");
    }

    /// @notice CL path validation (same endpoint rule as the sniper):
    /// each hop adds 23 bytes (20-byte token + 3-byte fee/tickSpacing).
    function _validateClPath(bytes memory path, address expectedInput, address expectedOutput) internal pure {
        require(path.length >= 43, "Invalid swap path");
        require((path.length - 20) % 23 == 0, "Malformed swap path");
        address firstToken;
        address lastToken;
        assembly {
            firstToken := shr(96, mload(add(path, 32)))
            lastToken := shr(96, mload(add(add(path, 32), sub(mload(path), 20))))
        }
        require(firstToken == expectedInput, "Incorrect input token");
        require(lastToken == expectedOutput, "Incorrect output token");
    }

    function _swapLeg(SwapLeg storage leg, uint256 amountIn) internal returns (uint256 amountOut) {
        IERC20(leg.tokenIn).forceApprove(leg.router, amountIn);
        if (leg.kind == RouterKind.CL_NO_DEADLINE) {
            amountOut = IClRouterNoDeadline(leg.router).exactInput(
                IClRouterNoDeadline.ExactInputParams({
                    path: leg.path,
                    recipient: address(this),
                    amountIn: amountIn,
                    amountOutMinimum: leg.minOut
                })
            );
        } else if (leg.kind == RouterKind.CL_DEADLINE) {
            amountOut = IClRouterDeadline(leg.router).exactInput(
                IClRouterDeadline.ExactInputParams({
                    path: leg.path,
                    recipient: address(this),
                    deadline: execution.deadline,
                    amountIn: amountIn,
                    amountOutMinimum: leg.minOut
                })
            );
        } else if (leg.kind == RouterKind.AERO_V2) {
            IAerodromeV2Router.Route[] memory routes = new IAerodromeV2Router.Route[](1);
            routes[0] = IAerodromeV2Router.Route({
                from: leg.tokenIn,
                to: leg.tokenOut,
                stable: leg.stable,
                factory: leg.factory
            });
            uint256[] memory amounts = IAerodromeV2Router(leg.router).swapExactTokensForTokens(
                amountIn, leg.minOut, routes, address(this), execution.deadline
            );
            require(amounts.length > 0, "V2 swap returned nothing");
            amountOut = amounts[amounts.length - 1];
        } else {
            revert("Router not allowlisted");
        }
        IERC20(leg.tokenIn).forceApprove(leg.router, 0);
        return amountOut;
    }

    // ------------------------------------------------
    // OWNER TOKEN RECOVERY
    // ------------------------------------------------

    function withdrawToken(address token, uint256 amount) external onlyOwner {
        require(!execution.active, "Execution active");
        require(token != address(0), "Invalid token");
        IERC20(token).safeTransfer(owner(), amount);
        emit TokensWithdrawn(token, amount, owner());
    }

    // ------------------------------------------------
    // BALANCE INFORMATION
    // ------------------------------------------------

    function tokenBalance(address token) external view returns (uint256) {
        return IERC20(token).balanceOf(address(this));
    }

    function isExecutionActive() external view returns (bool) {
        return execution.active;
    }
}

// --- Router interfaces (minimal, only what the executor calls) ---

interface IClRouterNoDeadline {
    struct ExactInputParams {
        bytes path;
        address recipient;
        uint256 amountIn;
        uint256 amountOutMinimum;
    }

    function exactInput(ExactInputParams calldata params) external payable returns (uint256 amountOut);
}

interface IClRouterDeadline {
    struct ExactInputParams {
        bytes path;
        address recipient;
        uint256 deadline;
        uint256 amountIn;
        uint256 amountOutMinimum;
    }

    function exactInput(ExactInputParams calldata params) external payable returns (uint256 amountOut);
}

interface IAerodromeV2Router {
    struct Route {
        address from;
        address to;
        bool stable;
        address factory;
    }

    function swapExactTokensForTokens(uint256 amountIn, uint256 amountOutMin, Route[] calldata routes, address to, uint256 deadline)
        external
        returns (uint256[] memory amounts);
}
