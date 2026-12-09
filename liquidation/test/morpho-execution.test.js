// Phase 7 Morpho execution tests (Worker side).
//
// Adapter + strategy wiring for morpho_lending execution. Every
// market value comes from MOCK Morpho Read API responses below
// (same fixtures as test/morpho.test.js) and every on-chain value
// is a mock input — mocked results prove the validation math, never
// live yield and never a live execution. No transaction is signed
// or sent anywhere in this file.
import test from "node:test";
import assert from "node:assert/strict";
import {
  MORPHO_BLUE_ADDRESS,
  MORPHO_SUPPLY_SELECTOR,
  MORPHO_WITHDRAW_SELECTOR,
  MORPHO_FLASH_LOAN_SELECTOR,
  DEFAULT_MORPHO_EXECUTION_LIMITS,
  checkFlashloanAssistedRequest,
  createMorphoExecutionLimits,
  createMorphoExecutionState,
  createPositionStore,
  decodeMorphoMarketResult,
  decodeMorphoPositionResult,
  encodeMorphoSupplyCalldata,
  encodeMorphoWithdrawCalldata,
  evaluateTokenPrice,
  getMorphoExecutionStatus,
  marketIdForParams,
  marketParamsForMarket,
  monitorPositions,
  pauseMorphoExecution,
  prepareMorphoSupplyProposal,
  prepareMorphoWithdrawProposal,
  reconcilePosition,
  recordSupply,
  recordWithdrawal,
  refreshPositionFromChain,
  reevaluatePositionYield,
  resumeMorphoExecution,
  validateSupplyEntry,
  validateWithdrawal
} from "../src/domain/morpho-execution.js";
import {
  MORPHO_ADDRESSES,
  createMorphoLendingStrategy,
  normalizeMarket
} from "../src/domain/morpho.js";
import { validateStrategyExecutionProposal } from "../src/domain/execution-validation.js";

const USDC = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
const CBBTC = "0xcbB7C0000aB88B473b1f5aFd9ef808440eed33Bf";
const WETH = "0x4200000000000000000000000000000000000006";
const ORACLE = "0x663BECd10daE6C4A3Dcd89F1d76c1174199639B9";
const IRM = "0x46415998764C29aB2a25CbeA6254146D50D22687";
const OPERATOR = "0x6E57597d15E7069e60b2b98F136b1e109C23cBf2";
const MARKET_A = "0x9103c3b4e834476c9a62ea009ba2c884ee42e94e6e314a26f04d312434191836";
const MARKET_B = "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const NOW = Date.now();
const DAY_MS = 86400000;

function marketRow(marketId, overrides = {}) {
  return {
    chain_id: 8453,
    market_id: marketId,
    loan_token: USDC,
    collateral_token: CBBTC,
    oracle_address: ORACLE,
    irm_address: IRM,
    lltv_wad: "860000000000000000",
    creation_block_number: "10000000",
    creation_timestamp: 1704067200,
    ...overrides
  };
}
function marketState(marketId, overrides = {}) {
  return {
    chain_id: 8453,
    market_id: marketId,
    total_supply_assets: "20000000000000",
    total_borrow_assets: "12000000000000",
    total_supply_shares: "20000000000000",
    total_borrow_shares: "12000000000000",
    fee_wad: "0",
    rate_at_target_per_second_wad: "2440400000",
    last_accrual_timestamp: 1790000000,
    ...overrides
  };
}
function marketApy(marketId, overrides = {}) {
  return {
    chain_id: 8453,
    market_id: marketId,
    supply_apy_averages: { "6h": 0.05, "24h": 0.05, "7d": 0.045, "30d": 0.042, "90d": 0.04, "1y": 0.038 },
    borrow_apy_averages: { "6h": 0.08, "24h": 0.08, "7d": 0.075, "30d": 0.07, "90d": 0.065, "1y": 0.06 },
    ...overrides
  };
}
function bundleA() {
  return { config: marketRow(MARKET_A), state: marketState(MARKET_A), apy: marketApy(MARKET_A) };
}
function marketA() {
  return normalizeMarket(bundleA());
}

const CONFIG = {
  marketAllowlist: [MARKET_A],
  approvedAssets: [USDC, CBBTC],
  minScore: 50,
  minNetYieldBps: 50
};
const LIMITS = { approvedAssets: [USDC, CBBTC] };
const PRICE_USDC = { priceUsd: 1, enforceable: true, reason: null, basis: "usdc_numeraire_1_to_1", venueId: null, quotedAt: NOW, quoteBlock: 1000 };
const ONCHAIN_A = {
  exists: true,
  marketId: MARKET_A,
  totalSupplyAssets: "20000000000000",
  totalSupplyShares: "20000000000000",
  totalBorrowAssets: "12000000000000",
  totalBorrowShares: "12000000000000"
};
// 1000 USDC supply: 1000 * 10^6 smallest units.
function validSupplyInput(overrides = {}) {
  return {
    market: marketA(),
    amountAssets: "1000000000",
    price: PRICE_USDC,
    wallet: { loanTokenBalanceAssets: "5000000000", ethBalanceEth: 0.001, allowanceAssets: "5000000000" },
    gas: { gasUnits: 200000, gasPriceGwei: 0.1, ethPriceUsd: 3000, l1FeeEth: 0.00001 },
    onChainMarket: { ...ONCHAIN_A },
    oracleVerified: true,
    positions: { perMarketPrincipalUsd: 0, totalPrincipalUsd: 0, pendingUsd: 0 },
    paused: false,
    limits: { ...LIMITS },
    config: { ...CONFIG },
    nowMs: NOW,
    ...overrides
  };
}
const SIMULATION = { method: "executor-eth_call", status: "passed", passed: true, gasEstimate: "200000" };
const GATES_ON = { prepareEnabled: true, executionEnabled: true };

// --- Encoding / selectors (verified against Morpho docs) ---

test("Morpho Blue address matches the verified singleton; selectors match the documented interface", () => {
  assert.equal(MORPHO_BLUE_ADDRESS, MORPHO_ADDRESSES.morphoBlue);
  assert.equal(MORPHO_BLUE_ADDRESS, "0xBBBBBbbBBb9cC5e90e3b3Af64bdAF62C37EEFFCb");
  assert.equal(MORPHO_SUPPLY_SELECTOR, "0xa99aad89");
  assert.equal(MORPHO_WITHDRAW_SELECTOR, "0x5c2bea49");
  assert.equal(MORPHO_FLASH_LOAN_SELECTOR, "0xe0232b42");
});

test("marketIdForParams reproduces the documented cbBTC/USDC market id", () => {
  const params = marketParamsForMarket(marketA());
  assert.deepEqual(params, {
    loanToken: USDC.toLowerCase(),
    collateralToken: CBBTC.toLowerCase(),
    oracle: ORACLE.toLowerCase(),
    irm: IRM.toLowerCase(),
    lltv: "860000000000000000"
  });
  assert.equal(marketIdForParams(params), MARKET_A);
  // A different LLTV hashes to a different market id.
  assert.notEqual(marketIdForParams({ ...params, lltv: "900000000000000000" }), MARKET_A);
});

test("supply/withdraw calldata: selector, length, and embedded params", () => {
  const params = marketParamsForMarket(marketA());
  const supply = encodeMorphoSupplyCalldata(params, "1000000", "0", OPERATOR);
  assert.ok(supply.startsWith(MORPHO_SUPPLY_SELECTOR));
  assert.equal((supply.length - 2) / 2, 324); // 4 + 9 words + length word, empty bytes
  assert.ok(supply.toLowerCase().includes(OPERATOR.slice(2).toLowerCase()));
  assert.ok(supply.toLowerCase().includes("00000000000000000000000000000000000000000000000000000000000f4240")); // 1,000,000 assets
  const withdraw = encodeMorphoWithdrawCalldata(params, "1000000", "0", OPERATOR, OPERATOR);
  assert.ok(withdraw.startsWith(MORPHO_WITHDRAW_SELECTOR));
  assert.equal((withdraw.length - 2) / 2, 292); // 4 + 9 words, all static
  const withData = encodeMorphoSupplyCalldata(params, "1000000", "0", OPERATOR, "0x1234");
  assert.equal((withData.length - 2) / 2, 324 + 32); // one padded data word
});

test("market/position return-data decoders round-trip known values", () => {
  const word = (n) => BigInt(n).toString(16).padStart(64, "0");
  const marketHex = `0x${word("20000000000000")}${word("20000000000000")}${word("12000000000000")}${word("12000000000000")}${word(1790000000)}${word(0)}`;
  assert.deepEqual(decodeMorphoMarketResult(marketHex), {
    totalSupplyAssets: "20000000000000",
    totalSupplyShares: "20000000000000",
    totalBorrowAssets: "12000000000000",
    totalBorrowShares: "12000000000000",
    lastUpdate: "1790000000",
    fee: "0"
  });
  const positionHex = `0x${word("1000000000")}${word(0)}${word(0)}`;
  assert.deepEqual(decodeMorphoPositionResult(positionHex), {
    supplyShares: "1000000000",
    borrowShares: "0",
    collateral: "0"
  });
  assert.equal(decodeMorphoMarketResult("0x1234"), null);
});

// --- Hard limits ---

test("enforced limit table: defaults are the documented conservative values", () => {
  assert.deepEqual({ ...DEFAULT_MORPHO_EXECUTION_LIMITS }, {
    maxTotalCapitalUsd: 50000,
    maxCapitalPerMarketUsd: 10000,
    maxOperationalExposureUsd: 50000,
    approvedAssets: [],
    maxTxGasUnits: 500000,
    maxSingleFeeEth: 0.00008,
    maxAggregateFeeEth: 0.00012,
    minRetainedWalletFundsEth: 0.00015,
    minExpectedNetYieldBps: 7,
    maxUtilization: 0.95,
    minRateStability: 0.5,
    maxLltv: 0.98,
    priceMaxAgeMs: 300000,
    reconciliationToleranceBps: 100
  });
  // Approved assets default EMPTY: nothing can execute until the
  // operator explicitly approves assets.
  const defaults = createMorphoExecutionLimits();
  assert.deepEqual(defaults.approvedAssets, []);
  const withAssets = createMorphoExecutionLimits({ approvedAssets: [USDC, "not-an-address", USDC] });
  assert.deepEqual(withAssets.approvedAssets, [USDC.toLowerCase()]);
});

// --- Price feed ---

test("quote-based price evaluation: numeraire, spot quote, stale, missing, unknown decimals", () => {
  const usdc = evaluateTokenPrice({ token: USDC }, { nowMs: NOW });
  assert.equal(usdc.priceUsd, 1);
  assert.equal(usdc.enforceable, true);
  assert.equal(usdc.basis, "usdc_numeraire_1_to_1");
  // 0.01 WETH -> 16.4 USDC: price $1,640/WETH.
  const weth = evaluateTokenPrice({
    token: WETH,
    probeAmountAssets: "10000000000000000",
    probeAmountUsdMinor: "16400000",
    quotedAt: NOW,
    quoteBlock: 1000,
    venueId: "uniswap_v3"
  }, { nowMs: NOW });
  assert.equal(weth.enforceable, true);
  assert.ok(Math.abs(weth.priceUsd - 1640) < 0.001);
  assert.equal(weth.basis, "quote-based estimate: token->USDC spot quote");
  assert.equal(weth.venueId, "uniswap_v3");
  assert.deepEqual(
    (({ priceUsd, enforceable, reason }) => ({ priceUsd, enforceable, reason }))(evaluateTokenPrice(null, { nowMs: NOW })),
    { priceUsd: null, enforceable: false, reason: "price_token_invalid" }
  );
  assert.deepEqual(
    (({ priceUsd, enforceable, reason }) => ({ priceUsd, enforceable, reason }))(evaluateTokenPrice({ token: WETH }, { nowMs: NOW })),
    { priceUsd: null, enforceable: false, reason: "no_liquid_quote_route" }
  );
  const stale = evaluateTokenPrice({
    token: WETH,
    probeAmountAssets: "10000000000000000",
    probeAmountUsdMinor: "16400000",
    quotedAt: NOW - 600000,
    quoteBlock: 900
  }, { nowMs: NOW });
  assert.equal(stale.reason, "price_stale");
  assert.equal(stale.enforceable, false);
  const unknown = evaluateTokenPrice({
    token: "0x1111111111111111111111111111111111111111",
    probeAmountAssets: "1000000",
    probeAmountUsdMinor: "1000000",
    quotedAt: NOW
  }, { nowMs: NOW });
  assert.equal(unknown.reason, "token_decimals_unknown");
});

// --- Supply validation ---

test("supply validation passes the full check set on a healthy allowlisted market", () => {
  const result = validateSupplyEntry(validSupplyInput());
  assert.equal(result.eligible, true);
  assert.deepEqual(result.reasons, []);
  assert.equal(result.amountUsd, 1000);
  assert.ok(result.estimatedNetYieldApy > 0.005);
  assert.equal(result.marketParams.lltv, "860000000000000000");
  for (const name of ["market_allowlisted", "oracle_present", "oracle_verified", "lltv_within_limits", "loan_token_approved", "collateral_token_approved", "market_exists_onchain", "market_params_match", "sufficient_liquidity", "utilization_within_limits", "withdrawal_conditions", "rate_stable", "evaluation_eligible", "price_enforceable", "per_market_cap", "total_cap", "operational_exposure", "net_yield_above_minimum", "gas_within_limits", "wallet_balance_sufficient", "allowance_sufficient", "retained_funds"]) {
    assert.equal(result.checks[name]?.passed, true, `check ${name} should pass`);
  }
});

test("supply validation: allowlist, oracle, LLTV, approved assets", () => {
  const cases = [
    [{ config: { ...CONFIG, marketAllowlist: [] } }, "allowlist_empty"],
    [{ config: { ...CONFIG, marketAllowlist: [MARKET_B] } }, "market_not_allowlisted"],
    [{ market: normalizeMarket({ config: marketRow(MARKET_A, { oracle_address: "0x0000000000000000000000000000000000000000" }), state: marketState(MARKET_A), apy: marketApy(MARKET_A) }) }, "oracle_missing"],
    [{ oracleVerified: false }, "oracle_not_verified"],
    [{ market: normalizeMarket({ config: marketRow(MARKET_A, { lltv_wad: "990000000000000000" }), state: marketState(MARKET_A), apy: marketApy(MARKET_A) }) }, "lltv_above_max"],
    [{ limits: { approvedAssets: [CBBTC] } }, "loan_token_not_approved"],
    [{ limits: { approvedAssets: [USDC] } }, "collateral_token_not_approved"],
    [{ limits: { approvedAssets: [] } }, "loan_token_not_approved"]
  ];
  for (const [override, reason] of cases) {
    const result = validateSupplyEntry(validSupplyInput(override));
    assert.equal(result.eligible, false, `expected ineligible for ${reason}`);
    assert.ok(result.reasons.includes(reason), `expected ${reason} in ${result.reasons.join(",")}`);
  }
});

test("supply validation: open mode replaces the allowlist with the risk checks", () => {
  // Empty allowlist + open mode: the healthy market passes the
  // allowlist check and the whole entry set.
  const open = validateSupplyEntry(validSupplyInput({ config: { ...CONFIG, marketAllowlist: [], allowAnyMarket: true } }));
  assert.equal(open.eligible, true, open.reasons.join(","));
  assert.deepEqual(open.reasons, []);
  assert.equal(open.checks.market_allowlisted.passed, true);
  assert.equal(open.checks.market_allowlisted.detail, "open_mode_any_market");
  // Open mode does NOT waive the asset approvals: with no approved
  // assets the supply still fails — open mode opens markets, never
  // assets.
  const noAssets = validateSupplyEntry(validSupplyInput({
    config: { ...CONFIG, marketAllowlist: [], allowAnyMarket: true },
    limits: { approvedAssets: [] }
  }));
  assert.equal(noAssets.eligible, false);
  assert.ok(noAssets.reasons.includes("loan_token_not_approved"));
  assert.ok(!noAssets.reasons.includes("allowlist_empty"));
  // Unknown IRM blocks in open mode via the evaluation (the market
  // id must hash to its own params, so the fixture market is built
  // with the unknown IRM's own id).
  const UNKNOWN_IRM = "0x1111111111111111111111111111111111111111";
  const irmMarketId = marketIdForParams({
    loanToken: USDC.toLowerCase(),
    collateralToken: CBBTC.toLowerCase(),
    oracle: ORACLE.toLowerCase(),
    irm: UNKNOWN_IRM.toLowerCase(),
    lltv: "860000000000000000"
  });
  const irmMarket = normalizeMarket({
    config: marketRow(irmMarketId, { irm_address: UNKNOWN_IRM }),
    state: marketState(irmMarketId),
    apy: marketApy(irmMarketId)
  });
  const unknownIrm = validateSupplyEntry(validSupplyInput({
    config: { ...CONFIG, marketAllowlist: [], allowAnyMarket: true },
    market: irmMarket,
    onChainMarket: { ...ONCHAIN_A, marketId: irmMarketId }
  }));
  assert.equal(unknownIrm.eligible, false);
  assert.ok(unknownIrm.reasons.includes("unknown_irm"));
  assert.ok(!unknownIrm.reasons.includes("allowlist_empty"));
  // And the same unknown-IRM market is still blocked in closed mode
  // by the allowlist, not by the IRM (closed-mode behaviour
  // unchanged).
  const closedIrm = validateSupplyEntry(validSupplyInput({
    config: { ...CONFIG, marketAllowlist: [], allowAnyMarket: false },
    market: irmMarket,
    onChainMarket: { ...ONCHAIN_A, marketId: irmMarketId }
  }));
  assert.ok(closedIrm.reasons.includes("allowlist_empty"));
});

test("supply validation: on-chain market must exist and params must hash to the market id", () => {
  const missing = validateSupplyEntry(validSupplyInput({ onChainMarket: null }));
  assert.ok(missing.reasons.includes("onchain_market_unverified"));
  const notFound = validateSupplyEntry(validSupplyInput({ onChainMarket: { exists: false, marketId: MARKET_A } }));
  assert.ok(notFound.reasons.includes("market_not_found_onchain"));
  // Market id inconsistent with its own params: the id was swapped.
  const mismatched = validateSupplyEntry(validSupplyInput({
    market: { ...marketA(), marketId: MARKET_B },
    config: { ...CONFIG, marketAllowlist: [MARKET_B] },
    onChainMarket: { ...ONCHAIN_A, marketId: MARKET_B }
  }));
  assert.ok(mismatched.reasons.includes("market_params_mismatch"));
});

test("supply validation: utilization breach and insufficient liquidity", () => {
  const highUtil = validateSupplyEntry(validSupplyInput({
    market: normalizeMarket({
      config: marketRow(MARKET_A),
      state: marketState(MARKET_A, { total_supply_assets: "10000000000000", total_borrow_assets: "9600000000000", total_supply_shares: "10000000000000", total_borrow_shares: "9600000000000" }),
      apy: marketApy(MARKET_A)
    }),
    onChainMarket: { ...ONCHAIN_A, totalSupplyAssets: "10000000000000", totalBorrowAssets: "9600000000000", totalSupplyShares: "10000000000000", totalBorrowShares: "9600000000000" }
  }));
  assert.ok(highUtil.reasons.includes("utilization_too_high"));
  const noLiquidity = validateSupplyEntry(validSupplyInput({ amountAssets: "9000000000000" }));
  assert.ok(noLiquidity.reasons.includes("insufficient_available_liquidity"));
});

test("supply validation: rate stability and minimum net yield (a high APY alone never qualifies)", () => {
  // 7d/30d diverge hard: stability ~0 -> blocked on rate, not yield.
  const unstable = validateSupplyEntry(validSupplyInput({
    market: normalizeMarket({
      config: marketRow(MARKET_A),
      state: marketState(MARKET_A),
      apy: marketApy(MARKET_A, { supply_apy_averages: { "7d": 0.09, "30d": 0.03 } })
    })
  }));
  assert.ok(unstable.reasons.includes("rate_unstable"));
  // Sustainable yield 0.05% is below the 0.07% minimum even though the
  // market is otherwise healthy.
  const lowYield = validateSupplyEntry(validSupplyInput({
    market: normalizeMarket({
      config: marketRow(MARKET_A),
      state: marketState(MARKET_A),
      apy: marketApy(MARKET_A, { supply_apy_averages: { "7d": 0.0005, "30d": 0.0005 } })
    })
  }));
  assert.ok(lowYield.reasons.includes("net_yield_below_minimum"));
});

test("supply validation: price missing or stale refuses the supply rather than guessing", () => {
  const noPrice = validateSupplyEntry(validSupplyInput({ price: null }));
  assert.equal(noPrice.eligible, false);
  assert.ok(noPrice.reasons.includes("price_unavailable"));
  assert.equal(noPrice.amountUsd, null);
  const stale = validateSupplyEntry(validSupplyInput({
    price: { priceUsd: 1, enforceable: false, reason: "price_stale", basis: "quote-based estimate: token->USDC spot quote", quotedAt: NOW - 600000 }
  }));
  assert.ok(stale.reasons.includes("price_stale"));
});

test("supply validation: per-market cap, total cap, operational exposure", () => {
  const overMarket = validateSupplyEntry(validSupplyInput({ amountAssets: "15000000000" }));
  assert.ok(overMarket.reasons.includes("supply_above_per_market_cap"));
  const existingMarket = validateSupplyEntry(validSupplyInput({
    positions: { perMarketPrincipalUsd: { [MARKET_A]: 9500 }, totalPrincipalUsd: 9500, pendingUsd: 0 }
  }));
  assert.ok(existingMarket.reasons.includes("per_market_cap_would_be_exceeded"));
  const overTotal = validateSupplyEntry(validSupplyInput({
    positions: { perMarketPrincipalUsd: 0, totalPrincipalUsd: 49500, pendingUsd: 0 }
  }));
  assert.ok(overTotal.reasons.includes("supply_above_total_cap"));
  const overExposure = validateSupplyEntry(validSupplyInput({
    positions: { perMarketPrincipalUsd: 0, totalPrincipalUsd: 0, pendingUsd: 49500 }
  }));
  assert.ok(overExposure.reasons.includes("exposure_above_max"));
  assert.ok(!overExposure.reasons.includes("supply_above_total_cap"));
});

test("supply validation: gas caps, retained funds, balance, allowance", () => {
  const cases = [
    [{ gas: { gasUnits: 600000, gasPriceGwei: 0.1, ethPriceUsd: 3000, l1FeeEth: 0 } }, "gas_above_max_units"],
    [{ gas: { gasUnits: 200000, gasPriceGwei: 1, ethPriceUsd: 3000, l1FeeEth: 0 } }, "fee_above_single_cap"],
    [{ gas: { gasUnits: 200000, gasPriceGwei: 0.4, ethPriceUsd: 3000, l1FeeEth: 0.00005 } }, "fee_above_aggregate_cap"],
    [{ wallet: { loanTokenBalanceAssets: "5000000000", ethBalanceEth: 0.00016, allowanceAssets: "5000000000" } }, "retained_funds_below_minimum"],
    [{ wallet: { loanTokenBalanceAssets: "500000000", ethBalanceEth: 0.001, allowanceAssets: "5000000000" } }, "wallet_balance_insufficient"],
    [{ wallet: { loanTokenBalanceAssets: "5000000000", ethBalanceEth: 0.001, allowanceAssets: "500000000" } }, "allowance_insufficient"]
  ];
  for (const [override, reason] of cases) {
    const result = validateSupplyEntry(validSupplyInput(override));
    assert.equal(result.eligible, false, `expected ineligible for ${reason}`);
    assert.ok(result.reasons.includes(reason), `expected ${reason} in ${result.reasons.join(",")}`);
  }
});

test("supply validation: paused state blocks new supplies", () => {
  const result = validateSupplyEntry(validSupplyInput({ paused: true }));
  assert.equal(result.eligible, false);
  assert.ok(result.reasons.includes("execution_paused"));
});

// --- Withdrawal ---

function recordedPosition(overrides = {}) {
  const store = createPositionStore();
  const recorded = recordSupply(store, {
    marketId: MARKET_A,
    loanToken: USDC,
    collateralToken: CBBTC,
    principalAssets: "1000000000",
    principalUsd: 1000,
    shares: "1000000000",
    txHash: `0x${"11".repeat(32)}`,
    depositedAt: new Date(NOW - 30 * DAY_MS).toISOString(),
    ...overrides
  });
  assert.equal(recorded.ok, true, recorded.reason);
  return { store, position: recorded.position };
}

test("withdrawal validation: partial and full exits, shares math, liquidity", () => {
  const { position } = recordedPosition();
  const base = {
    position,
    market: marketA(),
    onChainPosition: { supplyShares: "1000000000" },
    onChainMarket: { ...ONCHAIN_A },
    limits: { ...LIMITS },
    config: { ...CONFIG }
  };
  const partial = validateWithdrawal({ ...base, amountAssets: "500000000" });
  assert.equal(partial.eligible, true);
  assert.equal(partial.assets, "500000000");
  assert.equal(partial.shares, "500000000");
  assert.equal(partial.isFull, false);
  const full = validateWithdrawal({ ...base, amountAssets: undefined });
  assert.equal(full.eligible, true);
  assert.equal(full.assets, "1000000000");
  assert.equal(full.shares, "1000000000");
  assert.equal(full.isFull, true);
  const exceeds = validateWithdrawal({ ...base, amountAssets: "2000000000" });
  assert.ok(exceeds.reasons.includes("withdrawal_exceeds_position"));
  const illiquid = validateWithdrawal({
    ...base,
    onChainMarket: {
      ...ONCHAIN_A,
      totalSupplyAssets: "1200000000000",
      totalSupplyShares: "1200000000000",
      totalBorrowAssets: "1199500000000",
      totalBorrowShares: "1199500000000"
    }
  });
  assert.ok(illiquid.reasons.includes("insufficient_liquidity_for_withdrawal"));
});

test("withdrawal validation: pause and allowlist never block an exit", () => {
  const { position } = recordedPosition();
  const result = validateWithdrawal({
    position,
    market: marketA(),
    onChainPosition: { supplyShares: "1000000000" },
    onChainMarket: { ...ONCHAIN_A },
    paused: true,
    config: { marketAllowlist: [] },
    limits: { ...LIMITS }
  });
  assert.equal(result.eligible, true, result.reasons.join(","));
});

// --- Positions + reconciliation ---

test("position store: record, duplicate rejection, totals, partial/full withdrawal", () => {
  const store = createPositionStore();
  const first = recordSupply(store, {
    marketId: MARKET_A, loanToken: USDC, collateralToken: CBBTC,
    principalAssets: "1000000000", principalUsd: 1000, shares: "1000000000",
    txHash: `0x${"11".repeat(32)}`, depositedAt: new Date(NOW - 30 * DAY_MS).toISOString()
  });
  assert.equal(first.ok, true);
  assert.equal(first.position.status, "open");
  const duplicate = recordSupply(store, {
    marketId: MARKET_A, loanToken: USDC, collateralToken: CBBTC,
    principalAssets: "1000000000", principalUsd: 1000, shares: "1000000000",
    txHash: `0x${"11".repeat(32)}`, depositedAt: new Date().toISOString()
  });
  assert.equal(duplicate.ok, false);
  assert.equal(duplicate.reason, "duplicate_position");
  const bad = recordSupply(store, { marketId: "nope", loanToken: USDC, txHash: `0x${"22".repeat(32)}`, principalAssets: "1" });
  assert.equal(bad.ok, false);
  const partial = recordWithdrawal(store, first.position.id, { assets: "400000000", shares: "400000000", txHash: `0x${"22".repeat(32)}`, at: new Date(NOW).toISOString() });
  assert.equal(partial.ok, true);
  assert.equal(partial.position.status, "partially_withdrawn");
  assert.equal(partial.position.principalAssets, "600000000");
  const full = recordWithdrawal(store, first.position.id, { assets: "600000000", shares: "600000000", txHash: `0x${"33".repeat(32)}`, isFull: true, at: new Date(NOW).toISOString() });
  assert.equal(full.position.status, "closed");
  assert.equal(full.position.principalAssets, "0");
});

test("reconciliation: match, mismatch recorded without correcting the principal", () => {
  const { store, position } = recordedPosition();
  const onChainMarket = { totalSupplyAssets: "20000000000000", totalSupplyShares: "20000000000000" };
  // 30 days at 4.2% sustainable: expected 1,000,000,000 * 1.003452.
  const expected = Math.round(1000000000 * (1 + 0.042 * (30 / 365)));
  const matched = reconcilePosition(position, {
    supplyShares: String(expected),
    ...onChainMarket
  }, { sustainableApy: 0.042, nowMs: NOW });
  assert.equal(matched.status, "matched");
  assert.equal(matched.corrected, false);
  assert.equal(matched.expectedAssets, String(expected));
  const mismatched = reconcilePosition(position, {
    supplyShares: "900000000",
    ...onChainMarket
  }, { sustainableApy: 0.042, nowMs: NOW });
  assert.equal(mismatched.status, "mismatch");
  assert.equal(mismatched.corrected, false);
  assert.ok(mismatched.differenceBps > 100);
  // Applying the mismatch updates only chain metadata, never principal.
  const refreshed = refreshPositionFromChain(store, position.id, { supplyShares: "900000000" }, mismatched);
  assert.equal(refreshed.ok, true);
  assert.equal(refreshed.position.principalAssets, "1000000000");
  assert.equal(refreshed.position.shares, "900000000");
  assert.equal(refreshed.position.lastReconciliationStatus, "mismatch");
  assert.equal(refreshed.position.reconciliationHistory.length, 1);
  const noData = reconcilePosition(position, null, { sustainableApy: 0.042, nowMs: NOW });
  assert.equal(noData.status, "insufficient_data");
});

// --- Yield reevaluation + monitoring ---

test("yield reevaluation flags positions whose yield fell below the minimum", () => {
  const { position } = recordedPosition();
  const fresh = marketA();
  const ok = reevaluatePositionYield(position, fresh, { minNetYieldBps: 50 });
  assert.equal(ok.yieldBelowMinimum, false);
  assert.equal(ok.sustainableApy, 0.042);
  const lowMarket = normalizeMarket({
    config: marketRow(MARKET_A),
    state: marketState(MARKET_A),
    apy: marketApy(MARKET_A, { supply_apy_averages: { "7d": 0.003, "30d": 0.003 } })
  });
  const low = reevaluatePositionYield(position, lowMarket, { minNetYieldBps: 50 });
  assert.equal(low.yieldBelowMinimum, true);
  assert.ok(low.flags.includes("yield_below_minimum"));
  const monitored = monitorPositions([position], { [MARKET_A]: lowMarket }, { minNetYieldBps: 50 });
  assert.equal(monitored.length, 1);
  assert.ok(monitored[0].alerts.includes("yield_below_minimum"));
  const missing = monitorPositions([position], {}, { minNetYieldBps: 50 });
  assert.ok(missing[0].alerts.includes("market_data_missing"));
});

// --- Pause / recovery ---

test("emergency pause stops supplies, never withdrawals; recovery needs revalidation + clean reconciliation", () => {
  const state = createMorphoExecutionState({}, CONFIG);
  assert.equal(state.paused, false);
  const paused = pauseMorphoExecution(state, "oracle_anomaly");
  assert.equal(paused.ok, true);
  assert.equal(state.paused, true);
  assert.equal(state.pauseReason, "oracle_anomaly");
  assert.equal(pauseMorphoExecution(state, "again").ok, false);
  const blocked = validateSupplyEntry(validSupplyInput({ paused: state.paused }));
  assert.ok(blocked.reasons.includes("execution_paused"));
  // Withdrawals still validate while paused (tested in the
  // withdrawal section with paused: true).
  assert.equal(resumeMorphoExecution(state, {}).reason, "resume_requires_market_revalidation");
  assert.equal(resumeMorphoExecution(state, { marketsRevalidated: true }).reason, "resume_requires_clean_reconciliation");
  const resumed = resumeMorphoExecution(state, { marketsRevalidated: true, reconciliationClean: true, reason: "oracle_verified" });
  assert.equal(resumed.ok, true);
  assert.equal(state.paused, false);
  const status = getMorphoExecutionStatus(state);
  assert.equal(status.paused, false);
  assert.equal(status.limits.maxTotalCapitalUsd, 50000);
});

// --- Flashloan-assisted path (design-only) ---

test("flashloan-assisted supply: leveraged attempts rejected, clean design returns not_ready", () => {
  const leveraged = checkFlashloanAssistedRequest({
    flashloanToken: USDC, loanToken: USDC, borrowFromMorpho: true, repaymentSource: "morpho_debt", loop: true
  });
  assert.equal(leveraged.status, "rejected");
  assert.ok(leveraged.violations.includes("borrow_from_morpho_forbidden"));
  assert.ok(leveraged.violations.includes("repayment_from_debt_forbidden"));
  assert.ok(leveraged.violations.includes("looping_forbidden"));
  const collateral = checkFlashloanAssistedRequest({ supplyCollateral: true });
  assert.ok(collateral.violations.includes("supply_collateral_forbidden"));
  const wrongToken = checkFlashloanAssistedRequest({ flashloanToken: WETH, loanToken: USDC });
  assert.ok(wrongToken.violations.includes("flashloan_token_mismatch"));
  const clean = checkFlashloanAssistedRequest({
    flashloanToken: USDC,
    loanToken: USDC,
    repaymentSource: "same_tx_swap_leg",
    router: "0x2626664c2603336E57B271c5C0b26F421741e481"
  });
  assert.equal(clean.status, "not_ready");
  assert.equal(clean.implemented, false);
  assert.deepEqual(clean.violations, []);
  assert.ok(clean.reason.includes("No flashloan-assisted helper contract"));
});

// --- Strategy wiring (gates on / off) ---

function gatesOnStrategy() {
  return createMorphoLendingStrategy(
    { marketAllowlist: [MARKET_A], approvedAssets: [USDC, CBBTC] },
    null,
    { gates: { ...GATES_ON } }
  );
}

test("strategy prepare (gates on): builds an Executor-ready supply proposal", () => {
  const strategy = gatesOnStrategy();
  const input = {
    ...validSupplyInput(),
    gates: { ...GATES_ON },
    operatorWallet: OPERATOR,
    simulation: { ...SIMULATION },
    preparedBlock: 1000,
    latestBlock: 1000
  };
  const proposal = strategy.prepareExecution(input);
  assert.equal(proposal.status, "ok");
  assert.equal(proposal.implemented, true);
  assert.equal(proposal.strategyId, "morpho_lending");
  assert.equal(proposal.kind, "supply");
  assert.equal(proposal.marketId, MARKET_A);
  assert.equal(proposal.transaction.to, MORPHO_BLUE_ADDRESS.toLowerCase());
  assert.ok(proposal.transaction.data.startsWith(MORPHO_SUPPLY_SELECTOR));
  assert.equal(proposal.transaction.value, "0");
  assert.equal(proposal.supplyUsd, 1000);
  assert.equal(proposal.simulationStatus, "passed");
  assert.ok(proposal.prepIdempotencyKey.length > 0);
  // The prepared proposal passes the Phase 5 Executor validation.
  const check = validateStrategyExecutionProposal(proposal, {
    gates: {
      aave_liquidation: { prepareEnabled: true, executionEnabled: true },
      dex_arbitrage: { prepareEnabled: false, executionEnabled: false },
      morpho_lending: { ...GATES_ON }
    },
    latestBlock: 1000,
    nowMs: NOW,
    seenProposalIds: [],
    seenIdempotencyKeys: [],
    morphoAllowlist: [MARKET_A]
  });
  assert.equal(check.eligible, true, check.reasons.join(","));
  assert.deepEqual(check.reasons, []);
});

test("strategy prepare without a passed simulation is not_ready; with gates off it is disabled", () => {
  const strategy = gatesOnStrategy();
  const noSim = strategy.prepareExecution({ ...validSupplyInput(), gates: { ...GATES_ON }, operatorWallet: OPERATOR });
  assert.equal(noSim.status, "not_ready");
  const off = createMorphoLendingStrategy({ marketAllowlist: [MARKET_A] });
  assert.equal(off.prepareExecution({}).status, "disabled");
  assert.equal(off.prepareExecution({}).implemented, false);
  assert.equal(off.execute({}).status, "disabled");
});

test("strategy execute (gates on): validation first, then requires operator approval — never sends", () => {
  const strategy = gatesOnStrategy();
  const input = {
    ...validSupplyInput(),
    gates: { ...GATES_ON },
    operatorWallet: OPERATOR,
    simulation: { ...SIMULATION },
    preparedBlock: 1000,
    latestBlock: 1000
  };
  const proposal = strategy.prepareExecution(input);
  assert.equal(proposal.status, "ok");
  const executed = strategy.execute({ ...input, proposal });
  assert.equal(executed.status, "requires_operator_approval");
  assert.equal(executed.implemented, true);
  const blocked = strategy.execute({ ...input, proposal, amountAssets: "15000000000" });
  assert.equal(blocked.status, "blocked");
  assert.ok(blocked.reasons.includes("supply_above_per_market_cap"));
});

test("strategy reconcile records the position; withdrawal closes it; status reports execution state", () => {
  const strategy = gatesOnStrategy();
  const input = {
    ...validSupplyInput(),
    gates: { ...GATES_ON },
    operatorWallet: OPERATOR,
    simulation: { ...SIMULATION },
    preparedBlock: 1000,
    latestBlock: 1000
  };
  const proposal = strategy.prepareExecution(input);
  const txHash = `0x${"11".repeat(32)}`;
  const receipt = { status: 1, to: MORPHO_BLUE_ADDRESS, transactionHash: txHash };
  const reconciled = strategy.reconcileExecution({ receipt, transaction: proposal.transaction, proposal });
  assert.equal(reconciled.status, "ok");
  assert.equal(reconciled.kind, "supply");
  assert.equal(reconciled.position.status, "open");
  assert.equal(reconciled.position.principalAssets, "1000000000");
  assert.equal(reconciled.position.shares, null); // Morpho emits no events: shares unverified until reconciliation
  let status = strategy.getExecutionState();
  assert.equal(status.positions, 1);
  assert.equal(status.openPositions, 1);
  assert.equal(status.totalPrincipalUsd, 1000);
  // A bad receipt is rejected, never recorded.
  const bad = strategy.reconcileExecution({
    receipt: { status: 0, to: MORPHO_BLUE_ADDRESS, transactionHash: `0x${"44".repeat(32)}` },
    transaction: proposal.transaction,
    proposal
  });
  assert.equal(bad.status, "rejected");
  assert.ok(bad.reasons.includes("receipt_status_not_success"));
  // Full withdrawal: prepare + reconcile closes the position.
  const withdrawInput = {
    ...validSupplyInput(),
    kind: "withdraw",
    gates: { ...GATES_ON },
    operatorWallet: OPERATOR,
    position: reconciled.position,
    onChainPosition: { supplyShares: "1000000000" },
    simulation: { ...SIMULATION },
    preparedBlock: 1000,
    latestBlock: 1000
  };
  const withdrawProposal = strategy.prepareExecution(withdrawInput);
  assert.equal(withdrawProposal.status, "ok", JSON.stringify(withdrawProposal.reasons));
  assert.equal(withdrawProposal.kind, "withdraw");
  assert.ok(withdrawProposal.transaction.data.startsWith(MORPHO_WITHDRAW_SELECTOR));
  assert.equal(withdrawProposal.isFullWithdrawal, true);
  // The withdrawal proposal also passes Executor validation (an exit
  // needs no yield and no allowlist entry).
  const withdrawCheck = validateStrategyExecutionProposal(withdrawProposal, {
    gates: {
      aave_liquidation: { prepareEnabled: true, executionEnabled: true },
      dex_arbitrage: { prepareEnabled: false, executionEnabled: false },
      morpho_lending: { ...GATES_ON }
    },
    latestBlock: 1000,
    nowMs: NOW,
    seenProposalIds: [],
    seenIdempotencyKeys: [],
    morphoAllowlist: []
  });
  assert.equal(withdrawCheck.eligible, true, withdrawCheck.reasons.join(","));
  const withdrawReceipt = { status: 1, to: MORPHO_BLUE_ADDRESS, transactionHash: `0x${"22".repeat(32)}` };
  const withdrawReconciled = strategy.reconcileExecution({
    receipt: withdrawReceipt,
    transaction: withdrawProposal.transaction,
    proposal: withdrawProposal
  });
  assert.equal(withdrawReconciled.status, "ok");
  assert.equal(withdrawReconciled.position.status, "closed");
  status = strategy.getExecutionState();
  assert.equal(status.positions, 1);
  assert.equal(status.openPositions, 0);
  assert.equal(status.totalPrincipalUsd, 0);
});

test("strategy pause blocks new supplies but not withdrawals; resume restores preparation", () => {
  const strategy = gatesOnStrategy();
  const input = {
    ...validSupplyInput(),
    gates: { ...GATES_ON },
    operatorWallet: OPERATOR,
    simulation: { ...SIMULATION },
    preparedBlock: 1000,
    latestBlock: 1000
  };
  assert.equal(strategy.pauseExecution("oracle_anomaly").ok, true);
  assert.equal(strategy.getExecutionState().paused, true);
  const blocked = strategy.prepareExecution(input);
  assert.equal(blocked.status, "blocked");
  assert.ok(blocked.reasons.includes("execution_paused"));
  assert.equal(strategy.resumeExecution({}).ok, false);
  assert.equal(strategy.resumeExecution({ marketsRevalidated: true, reconciliationClean: true }).ok, true);
  assert.equal(strategy.prepareExecution(input).status, "ok");
});

test("prepare helpers are directly usable: supply + withdraw proposal shapes", () => {
  const supply = prepareMorphoSupplyProposal({
    ...validSupplyInput(),
    gates: { ...GATES_ON },
    operatorWallet: OPERATOR,
    simulation: { ...SIMULATION },
    preparedBlock: 1000,
    latestBlock: 1000
  });
  assert.equal(supply.status, "ok");
  const { position } = recordedPosition();
  const withdraw = prepareMorphoWithdrawProposal({
    ...validSupplyInput(),
    kind: "withdraw",
    gates: { ...GATES_ON },
    operatorWallet: OPERATOR,
    position,
    onChainPosition: { supplyShares: "1000000000" },
    simulation: { ...SIMULATION },
    preparedBlock: 1000,
    latestBlock: 1000
  });
  assert.equal(withdraw.status, "ok");
  assert.equal(withdraw.kind, "withdraw");
});
