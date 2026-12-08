// Per-strategy deterministic execution validation (Phase 5).
//
// The ExecutorAgent is the deterministic validation and
// transaction-control layer. For every proposed transaction it must
// independently check the items in validateStrategyExecutionProposal
// — strategy ID, approved execution pathway, contract address
// (allowlisted per strategy), allowed token/market, allowed
// router/protocol, amount limits, slippage limits, gas limits,
// minimum net profit or required yield, transaction deadline, quote
// freshness, simulation result, available balance and retained
// reserve, replay/duplicate-submission protection, and operator
// authorization where required.
//
// Strategy -> contract/pathway binding: a proposal from one strategy
// can NEVER execute through another strategy's contract or
// permissions. The allowlist below is the binding: dex_arbitrage has
// NO approved contract yet (its executor lands in Phase 6), and
// morpho_lending's only approved contract is the Morpho Blue
// singleton (its supply/withdraw executor lands in Phase 7) — any
// proposal naming another strategy's contract is rejected as a
// cross-strategy contract, not merely as a wrong address.
//
// This validator never throws on a bad proposal: it returns
// { eligible, reasons }. The Executor decides what to do with the
// result (reject the proposal / refuse approval). A recommendation
// from the AI Strategy Director is never an input here — the gates
// below decide every transaction on their own.
import {
  ARB_TOKEN_ADDRESSES,
  FLASHLOAN_PREMIUM_TOTAL_BPS,
  SNIPER_ADDRESS,
  STRATEGY_IDS,
  STRATEGY_RISK_POLICIES,
  ethToWei,
  isValidArbPair,
  parseWei
} from "./risk.js";
import { MORPHO_ADDRESSES } from "./morpho.js";
import {
  MORPHO_SUPPLY_SELECTOR,
  MORPHO_WITHDRAW_SELECTOR
} from "./morpho-execution.js";
import { getExecutionGates } from "./strategies.js";

// Approved execution contract per strategy (lowercase). An empty
// list means NO approved execution pathway exists yet for that
// strategy — every proposal for it is rejected, however good it
// looks. Aave's sniper is the deployed, live contract; Morpho Blue
// is the verified singleton (docs/MORPHO.md); the dex arb executor
// was deployed 2026-11-29 (0xd98c528da54284c47c5df4b23879c9516b1945aa,
// CREATE tx 0x1fac9f2e2363d3819e46cd145d77d8a622eb222d7f9c54101ae2dbae694bedbd,
// block 63743447) and is recorded here.
export const STRATEGY_CONTRACT_ALLOWLIST = Object.freeze({
  aave_liquidation: Object.freeze([SNIPER_ADDRESS.toLowerCase()]),
  dex_arbitrage: Object.freeze(["0xd98c528da54284c47c5df4b23879c9516b1945aa"]),
  morpho_lending: Object.freeze([MORPHO_ADDRESSES.morphoBlue.toLowerCase()])
});

// Dex arbitrage executor deployment (Phase 6 contract, deployed
// 2026-11-29): 0xd98c528da54284c47c5df4b23879c9516b1945aa, CREATE tx
// 0x1fac9f2e2363d3819e46cd145d77d8a622eb222d7f9c54101ae2dbae694bedbd,
// block 63743447. Verified live on-chain: owner() and
// profitRecipient() are the operator address, loan caps 3 WETH /
// 5,000 USDC as designed. The same address is set as
// DEX_ARBITRAGE_EXECUTOR_ADDRESS in wrangler env and in
// scanner/.env.example. `deployedDexArbitrageExecutor()` returns null
// only when the env override is missing or the zero address. Never
// put the zero address into STRATEGY_CONTRACT_ALLOWLIST: a proposal
// targeting address zero must fail the contract check.
export const DEX_ARBITRAGE_EXECUTOR_ADDRESS = "0xd98c528da54284c47c5df4b23879c9516b1945aa";

/** The deployed dex arb executor address, or null while undeployed. */
export function deployedDexArbitrageExecutor(env = {}) {
  const configured = String(env.DEX_ARBITRAGE_EXECUTOR_ADDRESS || DEX_ARBITRAGE_EXECUTOR_ADDRESS || "").toLowerCase();
  if (!isAddress(configured) || configured === "0x0000000000000000000000000000000000000000") return null;
  return configured;
}

// Verified DEX routers the arb executor may route through (Phase 6).
// From docs/DEX-VENUES.md: Uniswap SwapRouter02, Aerodrome V2 Router,
// Aerodrome Slipstream SwapRouter, PancakeSwap SmartRouter. Only these
// four are allowlisted — a proposal naming any other router is rejected.
export const ARB_ROUTER_ADDRESSES = Object.freeze([
  "0x2626664c2603336E57B271c5C0b26F421741e481", // Uniswap V3 SwapRouter02
  "0xcF77a3Ba9A5CA399B7c97c74d54e5b1Beb874E43", // Aerodrome V2 Router
  "0xBE6D8f0d05cC4be24d5167a3eF062215bE6D18a5", // Aerodrome Slipstream SwapRouter
  "0x678Aa4bF4E210cf2166753e054d5b7c31cc7fa86" // PancakeSwap V3 SmartRouter
].map((address) => address.toLowerCase()));

const ADDRESS_RE = /^0x[a-f0-9]{40}$/;
const isAddress = (value) => ADDRESS_RE.test(String(value || "").toLowerCase());

/** The single approved execution contract for a strategy, or null when it has no approved pathway yet. */
export function expectedContractForStrategy(strategyId, env = {}) {
  if (strategyId === "aave_liquidation") {
    const configured = String(env.EXPECTED_EXECUTOR_ADDRESS || "").toLowerCase();
    return isAddress(configured) ? configured : SNIPER_ADDRESS.toLowerCase();
  }
  const allowlist = STRATEGY_CONTRACT_ALLOWLIST[strategyId];
  if (!allowlist || allowlist.length === 0) return null;
  return allowlist[0];
}

function parsePreparedAt(value) {
  if (value === null || value === undefined) return null;
  if (typeof value === "number" && Number.isFinite(value)) return value;
  const ms = Date.parse(String(value));
  return Number.isFinite(ms) ? ms : null;
}

/**
 * Validate one proposed transaction against every deterministic
 * Executor check. `proposal` is the stored (or draft) proposal;
 * `context` carries the live inputs the proposal alone cannot prove:
 *   gates: per-strategy execution gates (default: from env — aave
 *     follows LIVE_EXECUTION_ENABLED, new strategies default false),
 *   latestBlock: monitor's latest block (freshness), null = unknown,
 *   nowMs: evaluation time (deadline/TTL),
 *   seenProposalIds / seenIdempotencyKeys: already-processed ids
 *     (replay protection; the proposal's own id/key must NOT be in
 *     these lists — the Executor excludes them),
 *   operatorAddress: configured operator (lowercase compare),
 *   requireOperatorAuth: when true, the proposal's operator wallet
 *     must equal operatorAddress,
 *   operatorWallet: operator wallet to check (defaults to the
 *     proposal's operatorWallet),
 *   morphoAllowlist: market ids allowed to receive Morpho supply.
 *     Ignored when morphoAllowAnyMarket is true (open mode — see
 *     below).
 *   morphoAllowAnyMarket: explicit operator opt-in (MORPHO_ALLOW_ANY_MARKET
 *     Worker var). When true, any Morpho market may be supplied,
 *     subject to the full risk checks in the adapter + this
 *     validator (oracle, LLTV, approved loan token, caps, yield);
 *     the allowlist is not consulted. Default false: an empty
 *     allowlist still blocks every supply.
 *   arbAllowAnyPair: explicit operator opt-in (ARB_ALLOW_ANY_PAIR
 *     Worker var). When true, any pair of two different verified
 *     tokens may be arbitraged (risk.js isValidArbPair); the
 *     token/router/loan-cap/min-profit checks below are unchanged.
 *     Default false: only ARB_PAIRS may trade.
 * Returns { eligible, reasons, strategyId, contract }.
 */
export function validateStrategyExecutionProposal(proposal, context = {}) {
  const reasons = [];
  if (!proposal || typeof proposal !== "object") return { eligible: false, reasons: ["proposal_missing"], strategyId: null, contract: null };
  const strategyId = String(proposal.strategyId || "");
  if (!STRATEGY_IDS.includes(strategyId)) {
    return { eligible: false, reasons: ["unknown_strategy_id"], strategyId, contract: null };
  }
  const policy = STRATEGY_RISK_POLICIES[strategyId];
  const gates = context.gates || getExecutionGates(context.env || {});
  const gate = gates[strategyId];
  if (!gate) reasons.push("strategy_gates_missing");
  else {
    if (!gate.prepareEnabled) reasons.push("strategy_prepare_disabled");
    if (!gate.executionEnabled) reasons.push("strategy_execution_disabled");
  }

  // --- Approved execution pathway / contract binding ---
  const tx = proposal.transaction && typeof proposal.transaction === "object" ? proposal.transaction : null;
  if (!tx) {
    reasons.push("transaction_missing");
  } else {
    const to = String(tx.to || "").toLowerCase();
    const allowlist = STRATEGY_CONTRACT_ALLOWLIST[strategyId];
    if (!isAddress(to)) reasons.push("transaction_target_invalid");
    else if (!allowlist || allowlist.length === 0) reasons.push("no_approved_execution_pathway");
    else if (!allowlist.includes(to)) {
      const otherStrategy = Object.entries(STRATEGY_CONTRACT_ALLOWLIST)
        .find(([id, list]) => id !== strategyId && list.includes(to));
      reasons.push(otherStrategy ? "cross_strategy_contract" : "wrong_strategy_contract");
    }
  }

  // --- Allowed token / market / router ---
  if (strategyId === "aave_liquidation") {
    if (proposal.debtAsset && !isAddress(proposal.debtAsset)) reasons.push("debt_asset_invalid");
    if (proposal.collateralAsset && !isAddress(proposal.collateralAsset)) reasons.push("collateral_asset_invalid");
    try {
      if (parseWei(proposal.flashloanAmount ?? proposal.liquidateAmount ?? 0) <= 0n) reasons.push("flashloan_amount_missing_or_not_positive");
    } catch {
      reasons.push("flashloan_amount_invalid");
    }
    try {
      const amount = parseWei(proposal.flashloanAmount ?? proposal.liquidateAmount ?? 0);
      const premium = parseWei(proposal.premium ?? 0);
      const expected = (amount * BigInt(FLASHLOAN_PREMIUM_TOTAL_BPS)) / 10000n;
      const diff = premium >= expected ? premium - expected : expected - premium;
      if (diff > 1n) reasons.push("flashloan_premium_mismatch");
    } catch {
      reasons.push("flashloan_premium_invalid");
    }
  }
  if (strategyId === "dex_arbitrage") {
    const tokenIn = String(proposal.tokenInAddress || proposal.tokenIn || "").toLowerCase();
    const tokenOut = String(proposal.tokenOutAddress || proposal.tokenOut || "").toLowerCase();
    const knownTokens = Object.values(ARB_TOKEN_ADDRESSES).map((a) => a.toLowerCase());
    if (!knownTokens.includes(tokenIn)) reasons.push("arbitrage_token_in_not_allowlisted");
    if (!knownTokens.includes(tokenOut)) reasons.push("arbitrage_token_out_not_allowlisted");
    if (tokenIn && tokenIn === tokenOut) reasons.push("arbitrage_tokens_must_differ");
    // Pair: closed mode requires ARB_PAIRS membership; open mode
    // (ARB_ALLOW_ANY_PAIR) accepts any pair of two different
    // verified tokens. The token checks above and the router check
    // below apply in both modes — open mode never admits an
    // unverified token or router.
    if (!isValidArbPair(String(proposal.pair || ""), context.arbAllowAnyPair === true)) reasons.push("arbitrage_pair_not_allowlisted");
    if (proposal.buyVenue && proposal.sellVenue && proposal.buyVenue === proposal.sellVenue) reasons.push("arbitrage_venues_must_differ");
    const router = String(proposal.router || tx?.router || "").toLowerCase();
    if (!router) reasons.push("arbitrage_router_missing");
    else if (!ARB_ROUTER_ADDRESSES.includes(router)) reasons.push("arbitrage_router_not_allowlisted");
  }
  if (strategyId === "morpho_lending") {
    const marketId = String(proposal.marketId || "").toLowerCase();
    const allowlist = Array.isArray(context.morphoAllowlist) ? context.morphoAllowlist.map((id) => String(id).toLowerCase()) : [];
    if (!/^0x[a-f0-9]{64}$/.test(marketId)) reasons.push("morpho_market_id_invalid");
    // The market allowlist gates ENTRY only, never exit: a
    // withdrawal from a de-allowlisted market must still validate
    // (trapping funds in a market that turned risky would be worse
    // than letting the operator out). The adapter enforces the same
    // rule in validateWithdrawal. Open mode (MORPHO_ALLOW_ANY_MARKET)
    // skips the allowlist check for entries too — the market must
    // still pass the adapter's full risk checks (oracle, IRM, LLTV,
    // liquidity, approved loan token, caps) and this validator's
    // other checks below.
    else if (proposal.kind !== "withdraw" && context.morphoAllowAnyMarket !== true && !allowlist.includes(marketId)) reasons.push("morpho_market_not_allowlisted");
    if (proposal.loanToken && !isAddress(proposal.loanToken)) reasons.push("morpho_loan_token_invalid");
    if (proposal.collateralToken && !isAddress(proposal.collateralToken)) reasons.push("morpho_collateral_token_invalid");
    // Calldata must be a supply or withdraw call to Morpho Blue —
    // never borrow / supplyCollateral / repay / liquidate. A
    // proposal naming another Morpho function is rejected here,
    // before any approval, even if it targets the right contract.
    if (tx) {
      const data = String(tx.data || "");
      if (!data || data === "0x") reasons.push("morpho_calldata_missing");
      else {
        const selector = data.slice(0, 10).toLowerCase();
        if (selector !== MORPHO_SUPPLY_SELECTOR && selector !== MORPHO_WITHDRAW_SELECTOR) {
          reasons.push("morpho_function_not_allowlisted");
        } else if (proposal.kind === "withdraw" && selector !== MORPHO_WITHDRAW_SELECTOR) {
          reasons.push("morpho_withdraw_calldata_mismatch");
        } else if (proposal.kind && proposal.kind !== "withdraw" && selector !== MORPHO_SUPPLY_SELECTOR) {
          reasons.push("morpho_supply_calldata_mismatch");
        }
      }
    }
  }

  // --- Amount limits ---
  if (strategyId === "dex_arbitrage") {
    const tradeUsd = Number(proposal.amountInUsd);
    if (!Number.isFinite(tradeUsd) || tradeUsd <= 0) reasons.push("trade_amount_missing_or_not_positive");
    else if (tradeUsd > policy.maxTradeUsd) reasons.push("trade_above_max_trade_usd");
  }
  if (strategyId === "morpho_lending") {
    const supplyUsd = Number(proposal.supplyUsd ?? proposal.amountInUsd);
    if (!Number.isFinite(supplyUsd) || supplyUsd <= 0) reasons.push("supply_amount_missing_or_not_positive");
    else if (supplyUsd > policy.maxSupplyUsd) reasons.push("supply_above_max_supply_usd");
  }
  if (strategyId === "aave_liquidation") {
    const debtUsd = Number(proposal.debtUsd);
    if (!Number.isFinite(debtUsd) || debtUsd <= 0) reasons.push("debt_missing_or_not_positive");
  }

  // --- Slippage / minimum output ---
  if (strategyId === "dex_arbitrage") {
    const slippage = Number(proposal.slippageBps);
    if (!Number.isFinite(slippage)) reasons.push("slippage_missing");
    else if (slippage > policy.maxSlippageBps) reasons.push("slippage_above_cap");
  }
  if (strategyId === "aave_liquidation") {
    try {
      if (parseWei(proposal.minDebtOut ?? proposal.minAmountOut ?? 0) <= 0n) reasons.push("min_amount_out_missing_or_not_positive");
    } catch {
      reasons.push("min_amount_out_invalid");
    }
  }

  // --- Gas limits ---
  if (tx) {
    const gasLimit = Number(tx.gasLimit);
    if (!Number.isSafeInteger(gasLimit) || gasLimit <= 0) reasons.push("transaction_gas_limit_invalid");
    let maxFeeWei = null;
    let maxPriorityWei = null;
    try { maxFeeWei = parseWei(tx.maxFeePerGas); } catch { reasons.push("max_fee_per_gas_missing_or_invalid"); }
    try { maxPriorityWei = parseWei(tx.maxPriorityFeePerGas); } catch { reasons.push("max_priority_fee_missing_or_invalid"); }
    if (maxFeeWei !== null && maxFeeWei <= 0n) reasons.push("max_fee_per_gas_missing_or_invalid");
    if (maxPriorityWei !== null && maxPriorityWei < 0n) reasons.push("max_priority_fee_missing_or_invalid");
    if (maxFeeWei !== null && maxPriorityWei !== null && maxPriorityWei > maxFeeWei) reasons.push("priority_fee_exceeds_max_fee");
    if (maxFeeWei !== null && Number.isSafeInteger(gasLimit) && gasLimit > 0) {
      const l2CostWei = BigInt(gasLimit) * maxFeeWei;
      let l1Wei = 0n;
      try {
        if (proposal.feeEth && proposal.feeEth.l1 !== undefined) l1Wei = ethToWei(proposal.feeEth.l1);
      } catch { /* fee breakdown invalid is caught below */ }
      if (l2CostWei + l1Wei > ethToWei(policy.maxAggregateFeeEth)) reasons.push("max_fee_exceeds_aggregate_cap");
    }
  }
  if (proposal.feeEth && typeof proposal.feeEth === "object" && proposal.feeEth.aggregate !== undefined) {
    try {
      if (ethToWei(proposal.feeEth.aggregate) > ethToWei(policy.maxAggregateFeeEth)) reasons.push("aggregate_fee_cap_exceeded");
    } catch {
      reasons.push("fee_breakdown_invalid");
    }
  }

  // --- Minimum net profit / required yield ---
  const gross = Number(proposal.grossProfitUsd);
  const net = Number(proposal.netProfitUsd);
  if (strategyId === "aave_liquidation") {
    if (!Number.isFinite(gross) || gross < policy.minGrossProfitUsd) reasons.push("gross_profit_below_floor");
    if (!Number.isFinite(net) || net < policy.minNetProfitUsd) reasons.push("net_profit_below_floor");
  }
  if (strategyId === "dex_arbitrage") {
    if (!Number.isFinite(gross) || gross < policy.minGrossProfitUsd) reasons.push("gross_profit_below_floor");
    if (!Number.isFinite(net) || net < policy.minNetProfitUsd) reasons.push("net_profit_below_floor");
  }
  if (strategyId === "morpho_lending" && proposal.kind !== "withdraw") {
    // A supply must clear the minimum expected net yield. A
    // withdrawal does not: the yield was the entry reason, and an
    // exit must never be blocked for earning too little.
    const apy = Number(proposal.estimatedNetYieldApy ?? proposal.estimatedRealizedYieldApy);
    const apyBps = Number.isFinite(apy) ? apy : Number(proposal.netYieldBps ?? NaN) / 10000;
    if (!Number.isFinite(apyBps) || apyBps < policy.minNetApyBps / 10000) reasons.push("net_yield_below_minimum");
  }

  // --- Deadline / TTL ---
  const nowMs = Number(context.nowMs ?? Date.now());
  if (proposal.expiresAt === undefined || proposal.expiresAt === null) {
    reasons.push("deadline_missing");
  } else {
    const expiresMs = typeof proposal.expiresAt === "number" ? proposal.expiresAt : Date.parse(String(proposal.expiresAt));
    if (!Number.isFinite(expiresMs)) reasons.push("deadline_invalid");
    else if (nowMs >= expiresMs) reasons.push("proposal_expired");
  }
  const preparedMs = parsePreparedAt(proposal.preparedAt);
  if (preparedMs !== null && Number.isFinite(nowMs) && nowMs - preparedMs > policy.maxProposalTtlMs) {
    reasons.push("proposal_ttl_exceeded");
  }

  // --- Quote freshness ---
  const quoteBlock = Number(proposal.preparedBlock ?? proposal.sourceBlock ?? proposal.quoteBlock);
  const latestBlock = Number(context.latestBlock);
  if (!Number.isSafeInteger(quoteBlock) || quoteBlock < 1) {
    reasons.push("quote_block_missing");
  } else if (Number.isSafeInteger(latestBlock)) {
    if (quoteBlock > latestBlock) reasons.push("candidate_from_future_block");
    else if (latestBlock - quoteBlock > policy.maxCandidateAgeBlocks) reasons.push("candidate_data_stale");
  }

  // --- Simulation result ---
  if (proposal.simulationStatus !== "passed") reasons.push("simulation_not_passed");

  // --- Available balance + retained reserve ---
  const feeEth = Number(proposal.feeEth?.aggregate ?? proposal.estimatedFeeEth ?? 0);
  const balanceEth = Number(context.balanceEth ?? proposal.operatorBalanceEth);
  if (!Number.isFinite(balanceEth)) reasons.push("operator_balance_missing");
  else if (Number.isFinite(feeEth) && balanceEth < feeEth + policy.minRetainedEth) {
    reasons.push("wallet_reserve_would_be_breached_or_missing");
  }

  // --- Replay / duplicate-submission protection ---
  const seenProposalIds = Array.isArray(context.seenProposalIds) ? context.seenProposalIds : [];
  const seenIdempotencyKeys = Array.isArray(context.seenIdempotencyKeys) ? context.seenIdempotencyKeys : [];
  if (proposal.id && seenProposalIds.includes(proposal.id)) reasons.push("duplicate_proposal");
  const idempotencyKey = String(proposal.prepIdempotencyKey || proposal.idempotencyKey || "").trim();
  if (idempotencyKey && seenIdempotencyKeys.includes(idempotencyKey)) reasons.push("duplicate_idempotency_key");

  // --- Operator authorization where required ---
  if (context.requireOperatorAuth === true) {
    const operatorAddress = String(context.operatorAddress || "").toLowerCase();
    const wallet = String(context.operatorWallet || proposal.operatorWallet || "").toLowerCase();
    if (!operatorAddress) reasons.push("operator_address_not_configured");
    else if (!wallet) reasons.push("operator_wallet_missing");
    else if (wallet !== operatorAddress) reasons.push("operator_not_authorized");
  }

  return {
    eligible: reasons.length === 0,
    reasons,
    strategyId,
    contract: tx ? String(tx.to || "").toLowerCase() || null : null
  };
}
