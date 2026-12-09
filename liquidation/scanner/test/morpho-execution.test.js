// Phase 7 Morpho execution tests (scanner side).
//
// Scanner twin of test/morpho-execution.test.js: the pure core is
// cross-checked against the Worker module and against ethers'
// Interface encoding byte for byte, and the scanner-only pieces
// (on-chain reads, quote-based price feed, eth_call simulation) are
// tested with mocked providers/contracts. No network, no signing,
// no sending anywhere in this file.
import test from "node:test";
import assert from "node:assert/strict";
import { AbiCoder, Interface } from "ethers";
import {
  MORPHO_BLUE_ADDRESS,
  MORPHO_SUPPLY_SELECTOR,
  MORPHO_WITHDRAW_SELECTOR,
  DEFAULT_MORPHO_EXECUTION_LIMITS,
  checkFlashloanAssistedRequest,
  createMorphoExecutionState,
  encodeMorphoSupplyCalldata,
  encodeMorphoWithdrawCalldata,
  evaluateTokenPrice,
  fetchLoanTokenPriceUsd,
  marketIdForParams,
  marketParamsForMarket,
  pauseMorphoExecution,
  readMorphoMarket,
  readMorphoPosition,
  reconcilePosition,
  recordSupply,
  simulateMorphoCall,
  validateSupplyEntry,
  validateWithdrawal
} from "../morpho-execution.mjs";
import {
  MORPHO_ADDRESSES,
  createMorphoLendingStrategy,
  normalizeMarket
} from "../morpho.mjs";
// Cross-check the mirror: the Worker encoder must produce byte-
// identical calldata to this module and to ethers.
import * as WorkerExecution from "../../src/domain/morpho-execution.js";

const USDC = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
const CBBTC = "0xcbB7C0000aB88B473b1f5aFd9ef808440eed33Bf";
const WETH = "0x4200000000000000000000000000000000000006";
const ORACLE = "0x663BECd10daE6C4A3Dcd89F1d76c1174199639B9";
const IRM = "0x46415998764C29aB2a25CbeA6254146D50D22687";
const OPERATOR = "0x6E57597d15E7069e60b2b98F136b1e109C23cBf2";
const MARKET_A = "0x9103c3b4e834476c9a62ea009ba2c884ee42e94e6e314a26f04d312434191836";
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
function marketA() {
  return normalizeMarket({ config: marketRow(MARKET_A), state: marketState(MARKET_A), apy: marketApy(MARKET_A) });
}
const CONFIG = {
  marketAllowlist: [MARKET_A],
  approvedAssets: [USDC, CBBTC],
  minScore: 50,
  minNetYieldBps: 50
};
const PRICE_USDC = { priceUsd: 1, enforceable: true, reason: null, basis: "usdc_numeraire_1_to_1", venueId: null, quotedAt: NOW, quoteBlock: 1000 };
const ONCHAIN_A = {
  exists: true,
  marketId: MARKET_A,
  totalSupplyAssets: "20000000000000",
  totalSupplyShares: "20000000000000",
  totalBorrowAssets: "12000000000000",
  totalBorrowShares: "12000000000000"
};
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
    limits: { approvedAssets: [USDC, CBBTC] },
    config: { ...CONFIG },
    nowMs: NOW,
    ...overrides
  };
}
const SIMULATION = { method: "executor-eth_call", status: "passed", passed: true, gasEstimate: "200000" };
const GATES_ON = { prepareEnabled: true, executionEnabled: true };
const MORPHO_IFACE = new Interface([
  "function supply((address loanToken, address collateralToken, address oracle, address irm, uint256 lltv) marketParams, uint256 assets, uint256 shares, address onBehalf, bytes data) returns (uint256, uint256)",
  "function withdraw((address loanToken, address collateralToken, address oracle, address irm, uint256 lltv) marketParams, uint256 assets, uint256 shares, address onBehalf, address receiver) returns (uint256, uint256)"
]);

// --- Mirror + encoding ground truth ---

test("scanner twin agrees with the Worker module: address, selectors, limits, market id", () => {
  assert.equal(MORPHO_BLUE_ADDRESS, MORPHO_ADDRESSES.morphoBlue);
  assert.equal(MORPHO_BLUE_ADDRESS, WorkerExecution.MORPHO_BLUE_ADDRESS);
  assert.equal(MORPHO_SUPPLY_SELECTOR, WorkerExecution.MORPHO_SUPPLY_SELECTOR);
  assert.equal(MORPHO_WITHDRAW_SELECTOR, WorkerExecution.MORPHO_WITHDRAW_SELECTOR);
  // The scanner intentionally applies a stricter discovery/supply
  // screen (50 bps) than the Worker's final acceptance floor (7 bps).
  // Compare every shared safety bound exactly and assert that the
  // scanner-side yield screen remains stricter; do not collapse either
  // value or lower the scanner's filter to satisfy this mirror test.
  const { minExpectedNetYieldBps: scannerYieldFloor, ...scannerLimits } = DEFAULT_MORPHO_EXECUTION_LIMITS;
  const { minExpectedNetYieldBps: workerYieldFloor, ...workerLimits } = WorkerExecution.DEFAULT_MORPHO_EXECUTION_LIMITS;
  assert.deepEqual(scannerLimits, workerLimits);
  assert.equal(scannerYieldFloor, 50);
  assert.equal(workerYieldFloor, 7);
  assert.ok(scannerYieldFloor > workerYieldFloor, "scanner discovery threshold stays stricter than Worker acceptance");
  assert.equal(marketIdForParams(marketParamsForMarket(marketA())), MARKET_A);
  assert.equal(WorkerExecution.marketIdForParams(WorkerExecution.marketParamsForMarket(marketA())), MARKET_A);
});

test("supply/withdraw calldata is byte-identical to ethers' Interface encoding (and to the Worker encoder)", () => {
  const params = marketParamsForMarket(marketA());
  const tuple = [params.loanToken, params.collateralToken, params.oracle, params.irm, params.lltv];
  const supply = encodeMorphoSupplyCalldata(params, "1000000", "0", OPERATOR);
  assert.equal(supply, MORPHO_IFACE.encodeFunctionData("supply", [tuple, 1000000n, 0n, OPERATOR, "0x"]));
  assert.equal(supply, WorkerExecution.encodeMorphoSupplyCalldata(params, "1000000", "0", OPERATOR));
  const withdraw = encodeMorphoWithdrawCalldata(params, "1000000", "0", OPERATOR, OPERATOR);
  assert.equal(withdraw, MORPHO_IFACE.encodeFunctionData("withdraw", [tuple, 1000000n, 0n, OPERATOR, OPERATOR]));
  assert.equal(withdraw, WorkerExecution.encodeMorphoWithdrawCalldata(params, "1000000", "0", OPERATOR, OPERATOR));
  const withData = encodeMorphoSupplyCalldata(params, "1000000", "0", OPERATOR, "0x1234");
  assert.equal(withData, MORPHO_IFACE.encodeFunctionData("supply", [tuple, 1000000n, 0n, OPERATOR, "0x1234"]));
});

test("market id matches ethers' AbiCoder + keccak256 for the documented market", async () => {
  const { AbiCoder, keccak256 } = await import("ethers");
  const coder = AbiCoder.defaultAbiCoder();
  const params = marketParamsForMarket(marketA());
  const encoded = coder.encode(
    ["address", "address", "address", "address", "uint256"],
    [params.loanToken, params.collateralToken, params.oracle, params.irm, params.lltv]
  );
  assert.equal(keccak256(encoded), MARKET_A);
  assert.equal(marketIdForParams(params), MARKET_A);
});

// --- Scanner-only: on-chain reads (mocked contracts) ---

function mockMorphoContract({ params, market, position } = {}) {
  return {
    idToMarketParams: async () => params ?? {
      loanToken: USDC, collateralToken: CBBTC, oracle: ORACLE, irm: IRM, lltv: 860000000000000000n
    },
    market: async () => market ?? {
      totalSupplyAssets: 20000000000000n, totalSupplyShares: 20000000000000n,
      totalBorrowAssets: 12000000000000n, totalBorrowShares: 12000000000000n,
      lastUpdate: 1790000000n, fee: 0n
    },
    position: async () => position ?? { supplyShares: 1000000000n, borrowShares: 0n, collateral: 0n }
  };
}

test("readMorphoMarket: exists + params hash to the id; zero loan token means no market; RPC failure is null", async () => {
  const provider = {};
  const found = await readMorphoMarket(provider, MARKET_A, { makeContract: () => mockMorphoContract() });
  assert.equal(found.exists, true);
  assert.equal(found.marketId, MARKET_A);
  assert.equal(found.totalSupplyAssets, "20000000000000");
  assert.equal(found.marketParams.lltv, "860000000000000000");
  const absent = await readMorphoMarket(provider, MARKET_A, {
    makeContract: () => mockMorphoContract({ params: { loanToken: "0x0000000000000000000000000000000000000000", collateralToken: CBBTC, oracle: ORACLE, irm: IRM, lltv: 0n } })
  });
  assert.equal(absent.exists, false);
  const failed = await readMorphoMarket(provider, MARKET_A, {
    makeContract: () => { throw new Error("rpc down"); }
  });
  assert.equal(failed, null);
  const mismatch = await readMorphoMarket(provider, MARKET_A, {
    makeContract: () => mockMorphoContract({ params: { loanToken: USDC, collateralToken: CBBTC, oracle: ORACLE, irm: IRM, lltv: 900000000000000000n } })
  });
  assert.equal(mismatch.exists, false);
  assert.equal(mismatch.reason, "params_hash_mismatch");
});

test("readMorphoPosition: shares, and a debt position is surfaced, never hidden", async () => {
  const provider = {};
  const clean = await readMorphoPosition(provider, MARKET_A, OPERATOR, { makeContract: () => mockMorphoContract() });
  assert.equal(clean.supplyShares, "1000000000");
  assert.equal(clean.hasDebtPosition, false);
  const indebted = await readMorphoPosition(provider, MARKET_A, OPERATOR, {
    makeContract: () => mockMorphoContract({ position: { supplyShares: 1000000000n, borrowShares: 500000000n, collateral: 100000000n } })
  });
  assert.equal(indebted.borrowShares, "500000000");
  assert.equal(indebted.hasDebtPosition, true);
  const failed = await readMorphoPosition(provider, MARKET_A, OPERATOR, { makeContract: () => { throw new Error("rpc down"); } });
  assert.equal(failed, null);
});

// --- Scanner-only: quote-based price feed (mocked quoter) ---

test("price feed: USDC needs no quote; WETH prices from a venue quote; no route refuses", async () => {
  const provider = {};
  let quoteCalls = 0;
  const usdc = await fetchLoanTokenPriceUsd(provider, USDC, {
    quoteFn: async () => { quoteCalls += 1; throw new Error("must not quote the numeraire"); },
    getBlockNumber: async () => 1000
  });
  assert.equal(usdc.priceUsd, 1);
  assert.equal(usdc.enforceable, true);
  assert.equal(quoteCalls, 0);
  const weth = await fetchLoanTokenPriceUsd(provider, WETH, {
    quoteFn: async (_provider, tokenIn, tokenOut, amountIn) => {
      assert.equal(tokenIn, WETH.toLowerCase());
      assert.equal(String(tokenOut).toLowerCase(), "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913");
      assert.equal(amountIn, 10n ** 18n / 100n); // 0.01 WETH probe
      return { best: { venueId: "uniswap_v3", amountOut: 16400000n }, quotes: [], failures: [] };
    },
    getBlockNumber: async () => 1000
  });
  assert.equal(weth.enforceable, true);
  assert.ok(Math.abs(weth.priceUsd - 1640) < 0.001);
  assert.equal(weth.venueId, "uniswap_v3");
  assert.equal(weth.quoteBlock, 1000);
  const noRoute = await fetchLoanTokenPriceUsd(provider, WETH, {
    quoteFn: async () => ({ best: null, quotes: [], failures: [{ venueId: "uniswap_v3", reason: "no_quote" }] }),
    getBlockNumber: async () => 1000
  });
  assert.equal(noRoute.enforceable, false);
  assert.equal(noRoute.reason, "no_liquid_quote_route");
  const unknown = await fetchLoanTokenPriceUsd(provider, "0x1111111111111111111111111111111111111111", {
    quoteFn: async () => { throw new Error("must not quote an unknown-decimals token"); },
    getBlockNumber: async () => 1000
  });
  assert.equal(unknown.reason, "token_decimals_unknown");
  // A fresh quote evaluates through the shared evaluator.
  const evaluated = evaluateTokenPrice(weth.quote, { nowMs: NOW });
  assert.equal(evaluated.enforceable, true);
});

// --- Scanner-only: eth_call simulation (mocked provider) ---

test("simulateMorphoCall: eth_call pass, revert fail, no provider fails closed", async () => {
  const tx = {
    to: MORPHO_BLUE_ADDRESS,
    data: encodeMorphoSupplyCalldata(marketParamsForMarket(marketA()), "1000000", "0", OPERATOR),
    value: "0"
  };
  const passing = await simulateMorphoCall({
    provider: { call: async () => "0x", estimateGas: async () => 210000n },
    operator: OPERATOR,
    transaction: tx
  });
  assert.equal(passing.passed, true);
  assert.equal(passing.status, "passed");
  assert.equal(passing.gasEstimate, "210000");
  assert.equal(passing.method, "executor-eth_call");
  const reverting = await simulateMorphoCall({
    provider: {
      call: async () => { const error = new Error("execution reverted"); error.reason = "ERC20: insufficient allowance"; throw error; },
      estimateGas: async () => 210000n
    },
    operator: OPERATOR,
    transaction: tx
  });
  assert.equal(reverting.passed, false);
  assert.equal(reverting.status, "failed");
  assert.ok(reverting.revertReason.includes("insufficient allowance"));
  const noProvider = await simulateMorphoCall({ provider: null, operator: OPERATOR, transaction: tx });
  assert.equal(noProvider.passed, false);
});

// --- Pure core mirror (compact): validation, pause, reconciliation, flashloan ---

test("pure core mirror: a healthy supply validates; an unallowlisted market does not", () => {
  const ok = validateSupplyEntry(validSupplyInput());
  assert.equal(ok.eligible, true);
  assert.equal(WorkerExecution.validateSupplyEntry(validSupplyInput()).eligible, true);
  const blocked = validateSupplyEntry(validSupplyInput({ config: { ...CONFIG, marketAllowlist: [] } }));
  assert.equal(blocked.eligible, false);
  assert.ok(blocked.reasons.includes("allowlist_empty"));
});

test("pure core mirror: open mode replaces the allowlist with the risk checks", () => {
  // Empty allowlist + open mode: the healthy market passes, and the
  // scanner mirror agrees with the Worker mirror.
  const open = validateSupplyEntry(validSupplyInput({ config: { ...CONFIG, marketAllowlist: [], allowAnyMarket: true } }));
  assert.equal(open.eligible, true, open.reasons.join(","));
  assert.equal(open.checks.market_allowlisted.detail, "open_mode_any_market");
  assert.equal(WorkerExecution.validateSupplyEntry(validSupplyInput({ config: { ...CONFIG, marketAllowlist: [], allowAnyMarket: true } })).eligible, true);
  // Open mode does not waive asset approvals.
  const noAssets = validateSupplyEntry(validSupplyInput({
    config: { ...CONFIG, marketAllowlist: [], allowAnyMarket: true },
    limits: { approvedAssets: [] }
  }));
  assert.equal(noAssets.eligible, false);
  assert.ok(noAssets.reasons.includes("loan_token_not_approved"));
  assert.ok(!noAssets.reasons.includes("allowlist_empty"));
});

test("pure core mirror: pause blocks supplies, never withdrawals", () => {
  const state = createMorphoExecutionState({}, CONFIG);
  pauseMorphoExecution(state, "test_pause");
  assert.equal(validateSupplyEntry(validSupplyInput({ paused: state.paused })).eligible, false);
  const storePosition = recordSupply(
    { positions: new Map(), events: [] },
    {
      marketId: MARKET_A, loanToken: USDC, collateralToken: CBBTC,
      principalAssets: "1000000000", principalUsd: 1000, shares: "1000000000",
      txHash: `0x${"11".repeat(32)}`, depositedAt: new Date(NOW - 30 * DAY_MS).toISOString()
    }
  );
  assert.equal(storePosition.ok, true);
  const withdrawal = validateWithdrawal({
    position: storePosition.position,
    market: marketA(),
    onChainPosition: { supplyShares: "1000000000" },
    onChainMarket: { ...ONCHAIN_A },
    paused: state.paused
  });
  assert.equal(withdrawal.eligible, true);
});

test("pure core mirror: reconciliation mismatch is recorded, principal untouched", () => {
  const store = { positions: new Map(), events: [] };
  const recorded = recordSupply(store, {
    marketId: MARKET_A, loanToken: USDC, collateralToken: CBBTC,
    principalAssets: "1000000000", principalUsd: 1000, shares: "1000000000",
    txHash: `0x${"11".repeat(32)}`, depositedAt: new Date(NOW - 30 * DAY_MS).toISOString()
  });
  const mismatched = reconcilePosition(recorded.position, {
    supplyShares: "900000000",
    totalSupplyAssets: "20000000000000",
    totalSupplyShares: "20000000000000"
  }, { sustainableApy: 0.042, nowMs: NOW });
  assert.equal(mismatched.status, "mismatch");
  assert.equal(mismatched.corrected, false);
  assert.equal(recorded.position.principalAssets, "1000000000");
});

test("pure core mirror: leveraged flashloan attempts rejected; clean design not_ready", () => {
  assert.equal(checkFlashloanAssistedRequest({ borrowFromMorpho: true }).status, "rejected");
  assert.equal(checkFlashloanAssistedRequest({
    flashloanToken: USDC, loanToken: USDC, repaymentSource: "same_tx_swap_leg"
  }).status, "not_ready");
});

// --- Strategy wiring (gates on) ---

test("scanner strategy prepare (gates on): builds an Executor-shaped supply proposal", () => {
  const strategy = createMorphoLendingStrategy(
    { marketAllowlist: [MARKET_A], approvedAssets: [USDC, CBBTC] },
    { gates: { ...GATES_ON } }
  );
  const proposal = strategy.prepareExecution({
    ...validSupplyInput(),
    gates: { ...GATES_ON },
    operatorWallet: OPERATOR,
    simulation: { ...SIMULATION },
    preparedBlock: 1000,
    latestBlock: 1000
  });
  assert.equal(proposal.status, "ok");
  assert.equal(proposal.strategyId, "morpho_lending");
  assert.equal(proposal.kind, "supply");
  assert.equal(proposal.transaction.to, MORPHO_BLUE_ADDRESS.toLowerCase());
  assert.ok(proposal.transaction.data.startsWith(MORPHO_SUPPLY_SELECTOR));
  assert.equal(proposal.supplyUsd, 1000);
  assert.equal(proposal.simulationStatus, "passed");
  assert.equal(
    proposal.transaction.data,
    MORPHO_IFACE.encodeFunctionData("supply", [
      [USDC.toLowerCase(), CBBTC.toLowerCase(), ORACLE.toLowerCase(), IRM.toLowerCase(), "860000000000000000"],
      1000000000n, 0n, OPERATOR.toLowerCase(), "0x"
    ])
  );
  const executed = strategy.execute({ ...validSupplyInput(), gates: { ...GATES_ON }, operatorWallet: OPERATOR, proposal });
  assert.equal(executed.status, "requires_operator_approval");
});

test("scanner strategy: gates off preserves the Phase 3 disabled/not_ready/not_applicable returns", () => {
  const strategy = createMorphoLendingStrategy({ marketAllowlist: [MARKET_A] }, {});
  assert.equal(strategy.prepareExecution({}).status, "disabled");
  assert.equal(strategy.execute({}).status, "disabled");
  assert.equal(strategy.simulateExecution({}).status, "not_ready");
  assert.equal(strategy.reconcileExecution({}).status, "not_applicable");
});
