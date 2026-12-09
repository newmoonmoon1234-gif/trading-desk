// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {IPoolAddressesProvider} from "../lib/aave-v3-origin/src/contracts/interfaces/IPoolAddressesProvider.sol";

import {
    FlashLoanSimpleReceiverBase
} from "../lib/aave-v3-origin/src/contracts/misc/flashloan/base/FlashLoanSimpleReceiverBase.sol";

import {IERC20} from "../lib/openzeppelin-contracts/contracts/token/ERC20/IERC20.sol";

import {SafeERC20} from "../lib/openzeppelin-contracts/contracts/token/ERC20/utils/SafeERC20.sol";

// Correct Uniswap SwapRouter02 V3 interface.
// This deliberately does not use the older ISwapRouter interface.
interface ISwapRouter02 {
    struct ExactInputParams {
        bytes path;
        address recipient;
        uint256 amountIn;
        uint256 amountOutMinimum;
    }

    function exactInput(ExactInputParams calldata params) external payable returns (uint256 amountOut);
}

contract BaseLiquidationSniper is FlashLoanSimpleReceiverBase {
    using SafeERC20 for IERC20;

    // Base mainnet only: Chain ID 8453.
    uint256 public constant CHAIN_ID = 8453;

    // Aave V3 Base Pool Addresses Provider.
    address public constant AAVE_PROVIDER = 0xe20fCBdBfFC4Dd138cE8b2E6FBb6CB49777ad64D;

    // Uniswap V3 SwapRouter02 on Base.
    address public constant UNISWAP_ROUTER = 0x2626664c2603336E57B271c5C0b26F421741e481;

    ISwapRouter02 public immutable router;

    address public immutable owner;

    bool public snipeInProgress;

    event SnipeExecuted(
        address indexed borrower,
        address indexed debtAsset,
        address indexed collateralAsset,
        uint256 flashLoanAmount,
        uint256 premium,
        uint256 collateralSeized,
        uint256 debtReceived,
        uint256 netProfit
    );

    event TokensWithdrawn(address indexed token, uint256 amount, address indexed recipient);

    modifier onlyOwner() {
        require(msg.sender == owner, "Not owner");
        _;
    }

    constructor() FlashLoanSimpleReceiverBase(IPoolAddressesProvider(AAVE_PROVIDER)) {
        require(block.chainid == CHAIN_ID, "Base mainnet only");
        require(address(POOL).code.length > 0, "Invalid Aave pool");
        require(UNISWAP_ROUTER.code.length > 0, "Invalid router");

        owner = msg.sender;
        router = ISwapRouter02(UNISWAP_ROUTER);
    }

    // ------------------------------------------------
    // START LIQUIDATION
    // ------------------------------------------------

    function executeSnipe(
        address borrower,
        address debtAsset,
        address collateralAsset,
        uint256 liquidateAmount,
        uint256 minDebtOut,
        uint256 minProfit,
        bytes calldata swapPath
    ) external onlyOwner {
        require(!snipeInProgress, "Snipe already active");

        require(borrower != address(0), "Invalid borrower");
        require(debtAsset != address(0), "Invalid debt asset");
        require(collateralAsset != address(0), "Invalid collateral");
        require(debtAsset != collateralAsset, "Same asset");
        require(liquidateAmount > 0, "Zero liquidation");
        require(minDebtOut > 0, "Zero minimum output");

        _validatePath(swapPath, collateralAsset, debtAsset);

        IERC20 debtToken = IERC20(debtAsset);
        IERC20 collateralToken = IERC20(collateralAsset);

        uint256 initialDebtBalance = debtToken.balanceOf(address(this));

        uint256 initialCollateralBalance = collateralToken.balanceOf(address(this));

        snipeInProgress = true;

        // The entire liquidation and swap happen inside
        // executeOperation before Aave collects repayment.

        POOL.flashLoanSimple(
            address(this),
            debtAsset,
            liquidateAmount,
            abi.encode(
                borrower, collateralAsset, swapPath, minDebtOut, minProfit, initialDebtBalance, initialCollateralBalance
            ),
            0
        );

        snipeInProgress = false;

        // Clear any residual allowance.
        debtToken.forceApprove(address(POOL), 0);

        uint256 finalDebtBalance = debtToken.balanceOf(address(this));

        require(finalDebtBalance >= initialDebtBalance, "Balance below starting amount");

        uint256 profit = finalDebtBalance - initialDebtBalance;

        require(profit > 0, "No net profit");
        require(profit >= minProfit, "Below minimum profit");

        // Only transfer newly earned profit.
        // Original contract balances remain untouched.
        debtToken.safeTransfer(owner, profit);
    }

    // ------------------------------------------------
    // AAVE FLASH LOAN CALLBACK
    // ------------------------------------------------

    function executeOperation(address asset, uint256 amount, uint256 premium, address initiator, bytes calldata params)
        external
        override
        returns (bool)
    {
        require(msg.sender == address(POOL), "Not Aave");
        require(initiator == address(this), "Invalid initiator");
        require(snipeInProgress, "No active snipe");

        (
            address borrower,
            address collateralAsset,
            bytes memory swapPath,
            uint256 minDebtOut,
            uint256 minProfit,
            uint256 initialDebtBalance,
            uint256 initialCollateralBalance
        ) = abi.decode(params, (address, address, bytes, uint256, uint256, uint256, uint256));

        IERC20 debtToken = IERC20(asset);
        IERC20 collateralToken = IERC20(collateralAsset);

        // Verify the flash-loan amount arrived exactly.
        require(debtToken.balanceOf(address(this)) == initialDebtBalance + amount, "Unexpected debt balance");

        require(collateralToken.balanceOf(address(this)) == initialCollateralBalance, "Unexpected collateral balance");

        // --------------------------------------------
        // STEP 1: APPROVE AAVE FOR LIQUIDATION
        // --------------------------------------------

        debtToken.forceApprove(address(POOL), amount);

        // --------------------------------------------
        // STEP 2: LIQUIDATE BORROWER
        // --------------------------------------------

        POOL.liquidationCall(collateralAsset, asset, borrower, amount, false);

        debtToken.forceApprove(address(POOL), 0);

        // --------------------------------------------
        // STEP 3: MEASURE COLLATERAL RECEIVED
        // --------------------------------------------

        uint256 collateralBalance = collateralToken.balanceOf(address(this));

        require(collateralBalance > initialCollateralBalance, "No collateral received");

        uint256 collateralReceived = collateralBalance - initialCollateralBalance;

        // --------------------------------------------
        // STEP 4: SWAP COLLATERAL THROUGH UNISWAP
        // --------------------------------------------

        collateralToken.forceApprove(address(router), collateralReceived);

        uint256 debtReceived = router.exactInput(
            ISwapRouter02.ExactInputParams({
                path: swapPath, recipient: address(this), amountIn: collateralReceived, amountOutMinimum: minDebtOut
            })
        );

        collateralToken.forceApprove(address(router), 0);

        require(debtReceived >= minDebtOut, "Insufficient swap output");

        // --------------------------------------------
        // STEP 5: VERIFY FLASH LOAN REPAYMENT
        // --------------------------------------------

        uint256 repaymentAmount = amount + premium;

        uint256 requiredBalance = initialDebtBalance + repaymentAmount;

        uint256 currentDebtBalance = debtToken.balanceOf(address(this));

        require(currentDebtBalance > requiredBalance, "Unprofitable liquidation");

        uint256 netProfit = currentDebtBalance - requiredBalance;

        require(netProfit >= minProfit, "Below minimum profit");

        // --------------------------------------------
        // STEP 6: AUTHORIZE AAVE REPAYMENT
        // --------------------------------------------

        debtToken.forceApprove(address(POOL), repaymentAmount);

        emit SnipeExecuted(
            borrower, asset, collateralAsset, amount, premium, collateralReceived, debtReceived, netProfit
        );

        return true;
    }

    // ------------------------------------------------
    // UNISWAP MULTI-HOP PATH VALIDATION
    // ------------------------------------------------

    function _validatePath(bytes memory path, address expectedInput, address expectedOutput) internal pure {
        // Each V3 hop adds 23 bytes:
        // 20-byte token + 3-byte fee.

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

    // ------------------------------------------------
    // OWNER TOKEN RECOVERY
    // ------------------------------------------------

    function withdrawToken(address token, uint256 amount) external onlyOwner {
        require(!snipeInProgress, "Snipe active");
        require(token != address(0), "Invalid token");

        IERC20(token).safeTransfer(owner, amount);

        emit TokensWithdrawn(token, amount, owner);
    }

    // ------------------------------------------------
    // BALANCE INFORMATION
    // ------------------------------------------------

    function tokenBalance(address token) external view returns (uint256) {
        return IERC20(token).balanceOf(address(this));
    }
}
