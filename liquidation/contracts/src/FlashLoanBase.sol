// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {IPoolAddressesProvider} from "../lib/aave-v3-origin/src/contracts/interfaces/IPoolAddressesProvider.sol";
import {FlashLoanSimpleReceiverBase} from "../lib/aave-v3-origin/src/contracts/misc/flashloan/base/FlashLoanSimpleReceiverBase.sol";
import {IERC20} from "../lib/openzeppelin-contracts/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "../lib/openzeppelin-contracts/contracts/token/ERC20/utils/SafeERC20.sol";
import {Ownable} from "../lib/openzeppelin-contracts/contracts/access/Ownable.sol";
import {Pausable} from "../lib/openzeppelin-contracts/contracts/utils/Pausable.sol";
import {ReentrancyGuard} from "../lib/openzeppelin-contracts/contracts/utils/ReentrancyGuard.sol";

/// @title FlashLoanBase
/// @notice Shared Aave V3 flash-loan primitive for the strategy executors.
///
/// Holds the Aave Pool wiring, the callback guard (caller must be the
/// Pool, initiator must be this contract), the 5 bps premium math, and
/// the repayment helpers, so each executor does not re-implement them
/// by copy-paste.
///
/// NOTE: the deployed `BaseLiquidationSniper.sol` deliberately does NOT
/// inherit this base — it is already deployed and its addresses are
/// hardcoded in the Worker/scanner/tests. It stays exactly as-is; only
/// new executors (starting with `DexArbitrageExecutor`, Phase 6) build
/// on this base.
///
/// Reentrancy note: entry points that start a flash loan are marked
/// `nonReentrant`. `executeOperation` itself is NOT marked
/// `nonReentrant` on purpose — Aave calls it *inside* the outer
/// entry point's guard, so marking it would make every flash loan
/// revert. Its protection is the callback guard below plus the
/// per-executor `active` flag: it can only run while an execution
/// started by the owner is in flight, and only when called by the Pool.
abstract contract FlashLoanBase is FlashLoanSimpleReceiverBase, Ownable, Pausable, ReentrancyGuard {
    using SafeERC20 for IERC20;

    /// @notice Base mainnet only: chain ID 8453.
    uint256 public constant CHAIN_ID = 8453;

    /// @notice Aave V3 Base Pool Addresses Provider.
    address public constant AAVE_PROVIDER = 0xe20fCBdBfFC4Dd138cE8b2E6FBb6CB49777ad64D;

    /// @notice Aave V3 flash-loan premium: FLASHLOAN_PREMIUM_TOTAL() = 5 (0.05%).
    /// If Aave governance ever changes the premium, update this constant
    /// (or read it live from the Pool) — the Worker receipt check uses
    /// the same 5 bps figure (src/domain/risk.js).
    uint256 public constant FLASHLOAN_PREMIUM_BPS = 5;

    event FlashLoanRepaid(address indexed asset, uint256 amount, uint256 premium, uint256 repayment);

    constructor() FlashLoanSimpleReceiverBase(IPoolAddressesProvider(AAVE_PROVIDER)) Ownable(msg.sender) {
        require(block.chainid == CHAIN_ID, "Base mainnet only");
        require(address(POOL).code.length > 0, "Invalid Aave pool");
    }

    /// @notice Aave flash-loan premium for `amount`: amount * 5 / 10000.
    function flashLoanPremium(uint256 amount) public pure returns (uint256) {
        return (amount * FLASHLOAN_PREMIUM_BPS) / 10000;
    }

    /// @notice Total repayment for a flash loan of `amount`: amount + premium.
    function flashLoanRepayment(uint256 amount) public pure returns (uint256) {
        return amount + flashLoanPremium(amount);
    }

    /// @notice The callback guard shared by every executor: the caller
    /// must be the Aave Pool and the initiator must be this contract.
    /// @dev Call this first in every `executeOperation` implementation.
    function _validateFlashLoanCallback(address initiator) internal view {
        require(msg.sender == address(POOL), "Not Aave");
        require(initiator == address(this), "Invalid initiator");
    }

    /// @notice Approve the Pool for exactly `repayment` and record it.
    /// Callers must already have verified the contract holds at least
    /// `repayment` (plus any required profit) before calling this.
    function _approveRepayment(address asset, uint256 repayment, uint256 premium) internal {
        IERC20(asset).forceApprove(address(POOL), repayment);
        emit FlashLoanRepaid(asset, repayment - premium, premium, repayment);
    }

    /// @notice Owner pause / unpause. Pausing blocks new executions
    /// (`whenNotPaused` on the entry point); a loan already in flight
    /// cannot be paused mid-transaction (single-tx atomicity).
    function pause() external onlyOwner {
        _pause();
    }

    function unpause() external onlyOwner {
        _unpause();
    }
}
