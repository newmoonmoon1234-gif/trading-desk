// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {ERC20} from "../../lib/openzeppelin-contracts/contracts/token/ERC20/ERC20.sol";
import {IERC20} from "../../lib/openzeppelin-contracts/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "../../lib/openzeppelin-contracts/contracts/token/ERC20/utils/SafeERC20.sol";
import {IFlashLoanSimpleReceiver} from "../../lib/aave-v3-origin/src/contracts/misc/flashloan/interfaces/IFlashLoanSimpleReceiver.sol";

/// @notice Test-only mocks. Never deployed to mainnet.
/// The executor hardcodes real Base addresses, so unit tests `vm.etch`
/// these mocks' runtime code onto those addresses (see
/// DexArbitrageExecutor.t.sol setUp). Each mock is stateful at the
/// etched address: configure it with its setters after etching.

contract MockERC20 is ERC20 {
    constructor() ERC20("Mock Token", "MOCK") {}

    function mint(address to, uint256 amount) external {
        _mint(to, amount);
    }
}

contract MockAddressesProvider {
    address public pool;

    function setPool(address pool_) external {
        pool = pool_;
    }

    function getPool() external view returns (address) {
        return pool;
    }
}

contract MockPool {
    using SafeERC20 for IERC20;

    uint256 public premiumBps = 5;

    function setPremiumBps(uint256 bps) external {
        premiumBps = bps;
    }

    function flashLoanSimple(address receiverAddress, address asset, uint256 amount, bytes calldata params, uint16)
        external
    {
        uint256 premium = (amount * premiumBps) / 10000;
        IERC20(asset).safeTransfer(receiverAddress, amount);
        require(
            IFlashLoanSimpleReceiver(receiverAddress).executeOperation(
                asset, amount, premium, receiverAddress, params
            ),
            "Callback failed"
        );
        IERC20(asset).safeTransferFrom(receiverAddress, address(this), amount + premium);
    }
}

abstract contract MockRouterBase {
    using SafeERC20 for IERC20;

    // Output = amountIn * rateNum / rateDen. Default 1:1.
    uint256 public rateNum = 10000;
    uint256 public rateDen = 10000;

    function setRate(uint256 num, uint256 den) external {
        rateNum = num;
        rateDen = den;
    }

    function _pathEndpoints(bytes memory path) internal pure returns (address first, address last) {
        require(path.length >= 43, "Invalid swap path");
        assembly {
            first := shr(96, mload(add(path, 32)))
            last := shr(96, mload(add(add(path, 32), sub(mload(path), 20))))
        }
    }

    function _doSwap(address tokenIn, address tokenOut, uint256 amountIn, uint256 minOut, address recipient)
        internal
        returns (uint256 amountOut)
    {
        IERC20(tokenIn).safeTransferFrom(msg.sender, address(this), amountIn);
        amountOut = (amountIn * rateNum) / rateDen;
        require(amountOut >= minOut, "Too little received");
        IERC20(tokenOut).safeTransfer(recipient, amountOut);
        return amountOut;
    }
}

contract MockClRouter is MockRouterBase {
    struct ExactInputParams {
        bytes path;
        address recipient;
        uint256 amountIn;
        uint256 amountOutMinimum;
    }

    function exactInput(ExactInputParams calldata params) external payable returns (uint256) {
        (address tokenIn, address tokenOut) = _pathEndpoints(params.path);
        return _doSwap(tokenIn, tokenOut, params.amountIn, params.amountOutMinimum, params.recipient);
    }
}

contract MockClDeadlineRouter is MockRouterBase {
    struct ExactInputParams {
        bytes path;
        address recipient;
        uint256 deadline;
        uint256 amountIn;
        uint256 amountOutMinimum;
    }

    function exactInput(ExactInputParams calldata params) external payable returns (uint256) {
        require(block.timestamp <= params.deadline, "Router deadline expired");
        (address tokenIn, address tokenOut) = _pathEndpoints(params.path);
        return _doSwap(tokenIn, tokenOut, params.amountIn, params.amountOutMinimum, params.recipient);
    }
}

contract MockAeroV2Router is MockRouterBase {
    struct Route {
        address from;
        address to;
        bool stable;
        address factory;
    }

    function swapExactTokensForTokens(uint256 amountIn, uint256 amountOutMin, Route[] calldata routes, address to, uint256 deadline)
        external
        returns (uint256[] memory amounts)
    {
        require(block.timestamp <= deadline, "Router deadline expired");
        require(routes.length == 1, "Only single-hop mock");
        amounts = new uint256[](2);
        amounts[0] = amountIn;
        amounts[1] = _doSwap(routes[0].from, routes[0].to, amountIn, amountOutMin, to);
        return amounts;
    }
}

contract MockFailingRouter {
    struct ExactInputParams {
        bytes path;
        address recipient;
        uint256 amountIn;
        uint256 amountOutMinimum;
    }

    function exactInput(ExactInputParams calldata) external payable returns (uint256) {
        revert("Mock router failure");
    }
}

/// @notice Router that tries to re-enter the executor mid-swap, then
/// completes a normal swap. Both re-entry attempts must fail while the
/// outer trade still succeeds.
contract MockReentrantRouter is MockRouterBase {
    address public executor;
    bool public directCallbackSucceeded;
    bool public reentrantExecuteSucceeded;

    struct ExactInputParams {
        bytes path;
        address recipient;
        uint256 amountIn;
        uint256 amountOutMinimum;
    }

    function setExecutor(address executor_) external {
        executor = executor_;
    }

    struct ArbLeg {
        address router;
        uint8 kind;
        address tokenIn;
        address tokenOut;
        bytes path;
        bool stable;
        address factory;
        uint256 minOut;
    }

    function exactInput(ExactInputParams calldata params) external payable returns (uint256) {
        // Attempt 1: call executeOperation directly (msg.sender is this
        // router, not the Aave Pool) — must revert.
        (bool okCallback,) = executor.call(
            abi.encodeWithSignature(
                "executeOperation(address,uint256,uint256,address,bytes)",
                params.recipient, // nonsense asset; the caller check fires first
                params.amountIn,
                0,
                executor,
                bytes("")
            )
        );
        directCallbackSucceeded = okCallback;

        // Attempt 2: re-enter executeArbitrage with well-formed legs.
        // The outer call holds the ReentrancyGuard (and this router is
        // not the owner), so this must revert.
        (address tokenIn, address tokenOut) = _pathEndpoints(params.path);
        ArbLeg memory leg = ArbLeg({
            router: address(this),
            kind: 1,
            tokenIn: tokenIn,
            tokenOut: tokenOut,
            path: params.path,
            stable: false,
            factory: address(0),
            minOut: 0
        });
        (bool okExecute,) = executor.call(
            abi.encodeWithSignature(
                "executeArbitrage(address,uint256,(address,uint8,address,address,bytes,bool,address,uint256),(address,uint8,address,address,bytes,bool,address,uint256),uint256,uint256,uint256)",
                tokenIn,
                1,
                leg,
                leg,
                0,
                0,
                0
            )
        );
        reentrantExecuteSucceeded = okExecute;

        return _doSwap(tokenIn, tokenOut, params.amountIn, params.amountOutMinimum, params.recipient);
    }
}
