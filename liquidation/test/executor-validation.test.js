// Per-strategy Executor validation tests (Phase 5).
//
// The Executor is the deterministic validation and transaction-control
// layer: strategy ID, approved execution pathway, contract address
// (allowlisted per strategy), allowed token/market, allowed
// router/protocol, amount limits, slippage limits, gas limits,
// minimum net profit or required yield, transaction deadline, quote
// freshness, simulation result, available balance and retained
// reserve, replay/duplicate protection, operator authorization. A
// proposal from one strategy must NEVER be executable through another
// strategy's contract or permissions, and a disabled strategy can
// never produce an executable proposal — even if the Director
// recommended it. The existing Aave approval/receipt flow (including
// the operator wallet binding) is covered by
// test/agents.test.js and stays as-is.
import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";

register("./stub-agents-hooks.mjs", import.meta.url);

let Agents = null;
let Validation = null;
let MorphoExecution = null;
let Strategies = null;
let loadError = null;
try {
  Agents = await import("../src/agents.js");
  Validation = await import("../src/domain/execution-validation.js");
  MorphoExecution = await import("../src/domain/morpho-execution.js");
  Strategies = await import("../src/domain/strategies.js");
} catch (error) {
  loadError = error;
}
const loaded = Agents !== null && Validation !== null && MorphoExecution !== null && Strategies !== null;
const needs = { skip: !loaded };

test("executor validation deps load", () => {
  if (!loaded) assert.fail(`could not import: ${loadError?.message}`);
  assert.equal(typeof Validation.validateStrategyExecutionProposal, "function");
});

const SNIPER = "0x9caC50F1caFB989E026424feEf8d127F195C3345";
const MORPHO_BLUE = "0xBBBBBbbBBb9cC5e90e3b3Af64bdAF62C37EEFFCb";
const OPERATOR = "0x6E57597d15E7069e60b2b98F136b1e109C23cBf2";
const USDC = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
const WETH = "0x4200000000000000000000000000000000000006";
const MARKET_A = "0x9103c3b4e834476c9a62ea009ba2c884ee42e94e6e314a26f04d312434191836";
const TX_DATA = `0xf888570b${"ab".repeat(64)}`;
// Real Morpho supply calldata (Phase 7 adapter encoder): the
// validator now checks that a morpho proposal's calldata is a supply
// or withdraw call, so the fixture must carry a genuine supply call
// instead of the placeholder selector above.
const MORPHO_TX_DATA = MorphoExecution.encodeMorphoSupplyCalldata(
  {
    loanToken: USDC,
    collateralToken: WETH,
    oracle: "0x1111111111111111111111111111111111111111",
    irm: "0x46415998764C29aB2a25CbeA6254146D50D22687",
    lltv: "860000000000000000"
  },
  "1000000",
  "0",
  OPERATOR
);
const NOW = Date.now();

const GATES_ALL_ON = {
  aave_liquidation: { prepareEnabled: true, executionEnabled: true },
  dex_arbitrage: { prepareEnabled: true, executionEnabled: true },
  morpho_lending: { prepareEnabled: true, executionEnabled: true }
};
const GATES_DEFAULT = {
  aave_liquidation: { prepareEnabled: true, executionEnabled: true },
  dex_arbitrage: { prepareEnabled: false, executionEnabled: false },
  morpho_lending: { prepareEnabled: false, executionEnabled: false }
};

function baseContext(overrides = {}) {
  return {
    gates: GATES_ALL_ON,
    latestBlock: 1000,
    nowMs: NOW,
    seenProposalIds: [],
    seenIdempotencyKeys: [],
    operatorAddress: OPERATOR,
    requireOperatorAuth: false,
    morphoAllowlist: [MARKET_A],
    ...overrides
  };
}

function aaveProposal(overrides = {}) {
  return {
    id: "prop-aave-1",
    strategyId: "aave_liquidation",
    candidateId: "test-candidate",
    borrower: "0x0000000000000000000000000000000000000001",
    cycleId: "cycle-1000",
    chainId: 8453,
    preparedBlock: 1000,
    sourceBlock: 1000,
    simulationStatus: "passed",
    preparedAt: new Date(NOW - 1000).toISOString(),
    expiresAt: NOW + 180000,
    grossProfitUsd: 45,
    netProfitUsd: 12,
    debtUsd: 30000,
    collateralUsd: 32000,
    feeEth: { l2: "0.00005", l1: "0.00003", aggregate: "0.00008" },
    estimatedFeeEth: "0.00008",
    operatorBalanceEth: 0.00025,
    operatorWallet: OPERATOR,
    flashloanAmount: "1000000",
    premium: "500",
    minDebtOut: "1000000",
    minAmountOut: "1000000",
    minProfit: "100",
    debtAsset: USDC,
    collateralAsset: WETH,
    prepIdempotencyKey: "prep-key-1",
    transaction: {
      to: SNIPER,
      data: TX_DATA,
      value: "0",
      gasLimit: "450000",
      maxFeePerGas: "100000000",
      maxPriorityFeePerGas: "10000000",
      chainId: 8453
    },
    ...overrides
  };
}

function dexProposal(overrides = {}) {
  return {
    id: "prop-dex-1",
    strategyId: "dex_arbitrage",
    chainId: 8453,
    pair: "WETH/USDC",
    direction: "WETH->USDC->WETH",
    tokenIn: "WETH",
    tokenOut: "USDC",
    tokenInAddress: WETH,
    tokenOutAddress: USDC,
    buyVenue: "uniswap_v3",
    sellVenue: "pancakeswap_v3",
    router: "0x2626664c2603336E57B271c5C0b26F421741e481",
    amountIn: "100000000000000000",
    amountInUsd: 1000,
    grossProfitUsd: 15,
    netProfitUsd: 5,
    gasUsd: 1,
    feeEth: { l2: "0.00005", l1: "0.00003", aggregate: "0.00008" },
    operatorBalanceEth: 0.00025,
    operatorWallet: OPERATOR,
    flashloanAmount: "100000000000000000",
    flashloanPremiumWei: "50000000000000",
    minRepayWei: "100050000000000000",
    slippageBps: 50,
    simulationStatus: "passed",
    preparedBlock: 1000,
    sourceBlock: 1000,
    quoteBlock: 1000,
    preparedAt: new Date(NOW - 1000).toISOString(),
    expiresAt: NOW + 60000,
    prepIdempotencyKey: "prep-key-dex-1",
    transaction: {
      to: "0x0000000000000000000000000000000000000000",
      data: TX_DATA,
      value: "0",
      gasLimit: "450000",
      maxFeePerGas: "100000000",
      maxPriorityFeePerGas: "10000000",
      chainId: 8453
    },
    ...overrides
  };
}

function morphoProposal(overrides = {}) {
  return {
    id: "prop-morpho-1",
    strategyId: "morpho_lending",
    chainId: 8453,
    marketId: MARKET_A,
    selector: `8453:${MARKET_A}`,
    loanToken: USDC,
    collateralToken: WETH,
    oracleAddress: "0x1111111111111111111111111111111111111111",
    irmAddress: "0x46415998764C29aB2a25CbeA6254146D50D22687",
    supplyUsd: 5000,
    estimatedNetYieldApy: 0.038,
    estimatedRealizedYieldApy: 0.038,
    grossProfitUsd: 0,
    netProfitUsd: 0,
    feeEth: { l2: "0.00005", l1: "0.00003", aggregate: "0.00008" },
    operatorBalanceEth: 0.00025,
    operatorWallet: OPERATOR,
    simulationStatus: "passed",
    preparedBlock: 1000,
    sourceBlock: 1000,
    preparedAt: new Date(NOW - 1000).toISOString(),
    expiresAt: NOW + 300000,
    prepIdempotencyKey: "prep-key-morpho-1",
    transaction: {
      to: MORPHO_BLUE,
      data: MORPHO_TX_DATA,
      value: "0",
      gasLimit: "450000",
      maxFeePerGas: "100000000",
      maxPriorityFeePerGas: "10000000",
      chainId: 8453
    },
    ...overrides
  };
}

function morphoWithdrawProposal(overrides = {}) {
  // Withdrawal twin of morphoProposal: same market, kind "withdraw",
  // genuine withdraw calldata. An exit needs no yield and no market
  // allowlist entry (emergency exit), but still needs the gates,
  // the Morpho Blue target, and a passed simulation.
  return {
    ...morphoProposal({
      kind: "withdraw",
      transaction: {
        ...morphoProposal().transaction,
        data: MorphoExecution.encodeMorphoWithdrawCalldata(
          {
            loanToken: USDC,
            collateralToken: WETH,
            oracle: "0x1111111111111111111111111111111111111111",
            irm: "0x46415998764C29aB2a25CbeA6254146D50D22687",
            lltv: "860000000000000000"
          },
          "1000000",
          "0",
          OPERATOR,
          OPERATOR
        )
      }
    }),
    ...overrides
  };
}

// --- Pure validator -------------------------------------------------

test("a valid Aave proposal passes every deterministic check", needs, () => {
  const check = Validation.validateStrategyExecutionProposal(aaveProposal(), baseContext());
  assert.equal(check.eligible, true);
  assert.deepEqual(check.reasons, []);
  assert.equal(check.strategyId, "aave_liquidation");
  assert.equal(check.contract, SNIPER.toLowerCase());
});

test("wrong-strategy contract is rejected: an Aave proposal naming the Morpho contract, and vice versa", needs, () => {
  const aaveToMorpho = Validation.validateStrategyExecutionProposal(
    aaveProposal({ transaction: { ...aaveProposal().transaction, to: MORPHO_BLUE } }),
    baseContext()
  );
  assert.equal(aaveToMorpho.eligible, false);
  assert.ok(aaveToMorpho.reasons.includes("cross_strategy_contract"));

  const morphoToSniper = Validation.validateStrategyExecutionProposal(
    morphoProposal({ transaction: { ...morphoProposal().transaction, to: SNIPER } }),
    baseContext()
  );
  assert.equal(morphoToSniper.eligible, false);
  assert.ok(morphoToSniper.reasons.includes("cross_strategy_contract"));

  const aaveToUnknown = Validation.validateStrategyExecutionProposal(
    aaveProposal({ transaction: { ...aaveProposal().transaction, to: "0x1111111111111111111111111111111111111111" } }),
    baseContext()
  );
  assert.equal(aaveToUnknown.eligible, false);
  assert.ok(aaveToUnknown.reasons.includes("wrong_strategy_contract"));
});

test("dex has an approved execution pathway now, and a proposal to any other contract is rejected", needs, () => {
  assert.equal(Validation.expectedContractForStrategy("dex_arbitrage", {}), "0xd98c528da54284c47c5df4b23879c9516b1945aa");
  // The fixture targets the zero address, which is not the approved
  // executor, so it is rejected with the wrong-contract reason —
  // not with no_approved_execution_pathway, which only fires when
  // the strategy has no approved contract at all.
  const check = Validation.validateStrategyExecutionProposal(dexProposal(), baseContext());
  assert.equal(check.eligible, false);
  assert.ok(check.reasons.includes("wrong_strategy_contract"));
  assert.ok(!check.reasons.includes("no_approved_execution_pathway"));
});

test("dex arb executor address is the deployed contract and resolves (Phase 13)", needs, () => {
  assert.equal(Validation.DEX_ARBITRAGE_EXECUTOR_ADDRESS, "0xd98c528da54284c47c5df4b23879c9516b1945aa");
  assert.equal(Validation.deployedDexArbitrageExecutor({}), "0xd98c528da54284c47c5df4b23879c9516b1945aa");
  assert.equal(Validation.deployedDexArbitrageExecutor({ DEX_ARBITRAGE_EXECUTOR_ADDRESS: "0x0000000000000000000000000000000000000000" }), null);
  assert.equal(
    Validation.deployedDexArbitrageExecutor({ DEX_ARBITRAGE_EXECUTOR_ADDRESS: "0x1111111111111111111111111111111111111111" }),
    "0x1111111111111111111111111111111111111111"
  );
  // The zero address is deliberately NOT in the allowlist: a dex
  // proposal naming the zero address must still be rejected with the
  // wrong-contract reason, not pass the contract check.
  const toZero = Validation.validateStrategyExecutionProposal(
    dexProposal({ transaction: { ...dexProposal().transaction, to: "0x0000000000000000000000000000000000000000" } }),
    baseContext()
  );
  assert.equal(toZero.eligible, false);
  assert.ok(toZero.reasons.includes("wrong_strategy_contract"));
});

test("a disabled strategy is rejected even when everything else is valid", needs, () => {
  const dexDisabled = Validation.validateStrategyExecutionProposal(dexProposal(), baseContext({ gates: GATES_DEFAULT }));
  assert.equal(dexDisabled.eligible, false);
  assert.ok(dexDisabled.reasons.includes("strategy_execution_disabled"));
  assert.ok(dexDisabled.reasons.includes("strategy_prepare_disabled"));

  const morphoDisabled = Validation.validateStrategyExecutionProposal(morphoProposal(), baseContext({ gates: GATES_DEFAULT }));
  assert.equal(morphoDisabled.eligible, false);
  assert.ok(morphoDisabled.reasons.includes("strategy_execution_disabled"));

  const aaveLiveOff = Validation.validateStrategyExecutionProposal(
    aaveProposal(),
    baseContext({ gates: { ...GATES_ALL_ON, aave_liquidation: { prepareEnabled: true, executionEnabled: false } } })
  );
  assert.equal(aaveLiveOff.eligible, false);
  assert.ok(aaveLiveOff.reasons.includes("strategy_execution_disabled"));
});

test("unknown strategy id is rejected outright", needs, () => {
  const check = Validation.validateStrategyExecutionProposal(aaveProposal({ strategyId: "moon_base" }), baseContext());
  assert.equal(check.eligible, false);
  assert.ok(check.reasons.includes("unknown_strategy_id"));
});

test("amount, slippage, gas and minimum-profit checks each reject", needs, () => {
  const overTrade = Validation.validateStrategyExecutionProposal(
    dexProposal({ amountInUsd: 99999, transaction: { ...dexProposal().transaction, to: SNIPER } }),
    baseContext()
  );
  assert.ok(overTrade.reasons.includes("trade_above_max_trade_usd"));

  const overSlippage = Validation.validateStrategyExecutionProposal(
    dexProposal({ slippageBps: 500, transaction: { ...dexProposal().transaction, to: SNIPER } }),
    baseContext()
  );
  assert.ok(overSlippage.reasons.includes("slippage_above_cap"));

  const overGas = Validation.validateStrategyExecutionProposal(
    aaveProposal({ transaction: { ...aaveProposal().transaction, gasLimit: "2000000", maxFeePerGas: "1000000000" } }),
    baseContext()
  );
  assert.ok(overGas.reasons.includes("max_fee_exceeds_aggregate_cap"));

  const lowNet = Validation.validateStrategyExecutionProposal(aaveProposal({ netProfitUsd: 0 }), baseContext());
  assert.ok(lowNet.reasons.includes("net_profit_below_floor"));
  const lowGross = Validation.validateStrategyExecutionProposal(aaveProposal({ grossProfitUsd: -5 }), baseContext());
  assert.ok(lowGross.reasons.includes("gross_profit_below_floor"));

  const lowYield = Validation.validateStrategyExecutionProposal(
    morphoProposal({ estimatedNetYieldApy: 0, estimatedRealizedYieldApy: 0 }),
    baseContext()
  );
  assert.ok(lowYield.reasons.includes("net_yield_below_minimum"));

  const overSupply = Validation.validateStrategyExecutionProposal(morphoProposal({ supplyUsd: 999999 }), baseContext());
  assert.ok(overSupply.reasons.includes("supply_above_max_supply_usd"));
});

test("deadline, freshness, simulation, balance and replay checks each reject", needs, () => {
  const expired = Validation.validateStrategyExecutionProposal(aaveProposal({ expiresAt: NOW - 1000 }), baseContext());
  assert.ok(expired.reasons.includes("proposal_expired"));

  const noDeadline = Validation.validateStrategyExecutionProposal(aaveProposal({ expiresAt: undefined }), baseContext());
  assert.ok(noDeadline.reasons.includes("deadline_missing"));

  const stale = Validation.validateStrategyExecutionProposal(aaveProposal({ preparedBlock: 900, sourceBlock: 900 }), baseContext());
  assert.ok(stale.reasons.includes("candidate_data_stale"));

  const future = Validation.validateStrategyExecutionProposal(aaveProposal({ preparedBlock: 1001, sourceBlock: 1001 }), baseContext());
  assert.ok(future.reasons.includes("candidate_from_future_block"));

  const noSim = Validation.validateStrategyExecutionProposal(aaveProposal({ simulationStatus: "failed" }), baseContext());
  assert.ok(noSim.reasons.includes("simulation_not_passed"));

  const broke = Validation.validateStrategyExecutionProposal(aaveProposal({ operatorBalanceEth: 0.0001 }), baseContext());
  assert.ok(broke.reasons.includes("wallet_reserve_would_be_breached_or_missing"));

  const replayId = Validation.validateStrategyExecutionProposal(
    aaveProposal(), baseContext({ seenProposalIds: ["prop-aave-1"] })
  );
  assert.ok(replayId.reasons.includes("duplicate_proposal"));

  const replayKey = Validation.validateStrategyExecutionProposal(
    aaveProposal(), baseContext({ seenIdempotencyKeys: ["prep-key-1"] })
  );
  assert.ok(replayKey.reasons.includes("duplicate_idempotency_key"));
});

test("Morpho market must be allowlisted; dex router and tokens must be allowlisted", needs, () => {
  const notAllowlisted = Validation.validateStrategyExecutionProposal(
    morphoProposal(), baseContext({ morphoAllowlist: [] })
  );
  assert.ok(notAllowlisted.reasons.includes("morpho_market_not_allowlisted"));

  const badRouter = Validation.validateStrategyExecutionProposal(
    dexProposal({ router: "0x1111111111111111111111111111111111111111" }),
    baseContext()
  );
  assert.ok(badRouter.reasons.includes("arbitrage_router_not_allowlisted"));

  const noRouter = Validation.validateStrategyExecutionProposal(
    dexProposal({ router: undefined }),
    baseContext()
  );
  assert.ok(noRouter.reasons.includes("arbitrage_router_missing"));

  const badToken = Validation.validateStrategyExecutionProposal(
    dexProposal({ tokenInAddress: "0x1111111111111111111111111111111111111111", tokenIn: "0x1111111111111111111111111111111111111111" }),
    baseContext()
  );
  assert.ok(badToken.reasons.includes("arbitrage_token_in_not_allowlisted"));
});

test("open mode: unlisted Morpho market and USDC/USDbC pair pass their allowlist checks, nothing else is waived", needs, () => {
  // Morpho: an unlisted market is rejected by default, accepted in
  // open mode (the adapter's risk checks — oracle, IRM, LLTV,
  // liquidity, approved assets — are a separate layer and still
  // apply at preparation time).
  const unlisted = Validation.validateStrategyExecutionProposal(
    morphoProposal(), baseContext({ morphoAllowlist: [] })
  );
  assert.ok(unlisted.reasons.includes("morpho_market_not_allowlisted"));
  const openMorpho = Validation.validateStrategyExecutionProposal(
    morphoProposal(), baseContext({ morphoAllowlist: [], morphoAllowAnyMarket: true })
  );
  assert.equal(openMorpho.eligible, true, openMorpho.reasons.join(","));
  assert.deepEqual(openMorpho.reasons, []);
  const otherMarket = Validation.validateStrategyExecutionProposal(
    morphoProposal({ marketId: `0x${"33".repeat(32)}` }),
    baseContext({ morphoAllowlist: [MARKET_A], morphoAllowAnyMarket: true })
  );
  assert.equal(otherMarket.eligible, true, otherMarket.reasons.join(","));
  // A malformed market id is still rejected in open mode.
  const badId = Validation.validateStrategyExecutionProposal(
    morphoProposal({ marketId: "0x1234" }),
    baseContext({ morphoAllowlist: [], morphoAllowAnyMarket: true })
  );
  assert.ok(badId.reasons.includes("morpho_market_id_invalid"));

  // Dex: USDC/USDbC is rejected by default and accepted in open
  // mode. The pair check is the ONLY thing open mode changes here:
  // the fixture targets the zero address, so it still fails the
  // contract binding (wrong_strategy_contract), and an unverified
  // router/token still fails.
  const USDBC = "0xd9aAEc86B65D86f6A7B5B1b0c42FFA531710b6CA";
  const pairProposal = dexProposal({
    pair: "USDC/USDbC",
    tokenIn: "USDC",
    tokenOut: "USDbC",
    tokenInAddress: USDC,
    tokenOutAddress: USDBC
  });
  const closedPair = Validation.validateStrategyExecutionProposal(pairProposal, baseContext());
  assert.ok(closedPair.reasons.includes("arbitrage_pair_not_allowlisted"));
  const openPair = Validation.validateStrategyExecutionProposal(pairProposal, baseContext({ arbAllowAnyPair: true }));
  assert.ok(!openPair.reasons.includes("arbitrage_pair_not_allowlisted"));
  assert.ok(openPair.reasons.includes("wrong_strategy_contract"));
  const badRouterOpen = Validation.validateStrategyExecutionProposal(
    dexProposal({ router: "0x1111111111111111111111111111111111111111" }),
    baseContext({ arbAllowAnyPair: true })
  );
  assert.ok(badRouterOpen.reasons.includes("arbitrage_router_not_allowlisted"));
  const badTokenOpen = Validation.validateStrategyExecutionProposal(
    dexProposal({ pair: "WETH/DAI", tokenOutAddress: "0x1111111111111111111111111111111111111111", tokenOut: "0x1111111111111111111111111111111111111111" }),
    baseContext({ arbAllowAnyPair: true })
  );
  assert.ok(badTokenOpen.reasons.includes("arbitrage_pair_not_allowlisted"));
  assert.ok(badTokenOpen.reasons.includes("arbitrage_token_out_not_allowlisted"));
});

test("operator authorization: wrong wallet is rejected when required, ignored when not required", needs, () => {
  const wrongWallet = Validation.validateStrategyExecutionProposal(
    aaveProposal({ operatorWallet: "0x0000000000000000000000000000000000000002" }),
    baseContext({ requireOperatorAuth: true })
  );
  assert.equal(wrongWallet.eligible, false);
  assert.ok(wrongWallet.reasons.includes("operator_not_authorized"));

  const notRequired = Validation.validateStrategyExecutionProposal(
    aaveProposal({ operatorWallet: "0x0000000000000000000000000000000000000002" }),
    baseContext({ requireOperatorAuth: false })
  );
  assert.equal(notRequired.eligible, true);
});

test("expectedContractForStrategy binds each strategy to its own contract, or null", needs, () => {
  assert.equal(Validation.expectedContractForStrategy("aave_liquidation", { EXPECTED_EXECUTOR_ADDRESS: SNIPER }), SNIPER.toLowerCase());
  assert.equal(Validation.expectedContractForStrategy("dex_arbitrage", {}), "0xd98c528da54284c47c5df4b23879c9516b1945aa");
  assert.equal(Validation.expectedContractForStrategy("morpho_lending", {}), MORPHO_BLUE.toLowerCase());
  assert.equal(Validation.expectedContractForStrategy("nope", {}), null);
});

// --- Phase 7: Morpho calldata + exit rules ---

test("Morpho calldata must be a supply or withdraw call — borrow/other functions rejected", needs, () => {
  // A Morpho Blue borrow call targets the right contract but is
  // never an allowed function for this strategy (no leverage).
  const borrowSelector = "0x8a5f2a2f"; // not supply (0xa99aad89) or withdraw (0x5c2bea49)
  const borrowCall = Validation.validateStrategyExecutionProposal(
    morphoProposal({
      transaction: { ...morphoProposal().transaction, data: `${borrowSelector}${"00".repeat(64)}` }
    }),
    baseContext()
  );
  assert.equal(borrowCall.eligible, false);
  assert.ok(borrowCall.reasons.includes("morpho_function_not_allowlisted"));
  const placeholder = Validation.validateStrategyExecutionProposal(
    morphoProposal({
      transaction: { ...morphoProposal().transaction, data: TX_DATA }
    }),
    baseContext()
  );
  assert.ok(placeholder.reasons.includes("morpho_function_not_allowlisted"));
  const missing = Validation.validateStrategyExecutionProposal(
    morphoProposal({
      transaction: { ...morphoProposal().transaction, data: "0x" }
    }),
    baseContext()
  );
  assert.ok(missing.reasons.includes("morpho_calldata_missing"));
  // A supply proposal carrying withdraw calldata (and vice versa) is a mismatch.
  const swapped = Validation.validateStrategyExecutionProposal(
    morphoProposal({
      kind: "supply",
      transaction: {
        ...morphoProposal().transaction,
        data: morphoWithdrawProposal().transaction.data
      }
    }),
    baseContext()
  );
  assert.ok(swapped.reasons.includes("morpho_supply_calldata_mismatch"));
});

test("Morpho withdrawal: no allowlist entry and no yield needed — an exit is never trapped", needs, () => {
  const withdraw = Validation.validateStrategyExecutionProposal(
    morphoWithdrawProposal({ estimatedNetYieldApy: 0.001, estimatedRealizedYieldApy: 0.001 }),
    baseContext({ morphoAllowlist: [] })
  );
  assert.equal(withdraw.eligible, true, withdraw.reasons.join(","));
  assert.deepEqual(withdraw.reasons, []);
  // The same market as a supply, with an empty allowlist, is still rejected.
  const supply = Validation.validateStrategyExecutionProposal(
    morphoProposal(), baseContext({ morphoAllowlist: [] })
  );
  assert.ok(supply.reasons.includes("morpho_market_not_allowlisted"));
});

// --- MORPHO_MARKET_ALLOWLIST Worker var wiring (Phase 13 fix) ---

test("parseMorphoMarketAllowlist: splits, trims, lowercases, drops empties", needs, () => {
  const { parseMorphoMarketAllowlist } = Strategies;
  assert.deepEqual(parseMorphoMarketAllowlist({ MORPHO_MARKET_ALLOWLIST: MARKET_A }), [MARKET_A]);
  // Whitespace, uppercase, and empty segments are all handled: the
  // parsed list is what the validator compares against.
  assert.deepEqual(
    parseMorphoMarketAllowlist({ MORPHO_MARKET_ALLOWLIST: `  ${MARKET_A.toUpperCase()} , , 0x${"22".repeat(32)} ,, ` }),
    [MARKET_A, `0x${"22".repeat(32)}`]
  );
  assert.deepEqual(parseMorphoMarketAllowlist({ MORPHO_MARKET_ALLOWLIST: "" }), []);
  assert.deepEqual(parseMorphoMarketAllowlist({ MORPHO_MARKET_ALLOWLIST: " , , " }), []);
  assert.deepEqual(parseMorphoMarketAllowlist({}), []);
  assert.deepEqual(parseMorphoMarketAllowlist(), []);
  assert.deepEqual(parseMorphoMarketAllowlist(null), []);
});

test("parsed allowlist drives the validator: allowlisted supply passes, other market fails", needs, () => {
  const { parseMorphoMarketAllowlist } = Strategies;
  const allowlisted = Validation.validateStrategyExecutionProposal(
    morphoProposal(),
    baseContext({ morphoAllowlist: parseMorphoMarketAllowlist({ MORPHO_MARKET_ALLOWLIST: ` ${MARKET_A.toUpperCase()} ` }) })
  );
  assert.equal(allowlisted.eligible, true, allowlisted.reasons.join(","));
  const otherMarket = Validation.validateStrategyExecutionProposal(
    morphoProposal(),
    baseContext({ morphoAllowlist: parseMorphoMarketAllowlist({ MORPHO_MARKET_ALLOWLIST: `0x${"22".repeat(32)}` }) })
  );
  assert.ok(otherMarket.reasons.includes("morpho_market_not_allowlisted"));
  // Empty/unset var means nothing passes.
  for (const env of [{ MORPHO_MARKET_ALLOWLIST: "" }, { MORPHO_MARKET_ALLOWLIST: " , " }, {}]) {
    const blocked = Validation.validateStrategyExecutionProposal(
      morphoProposal(),
      baseContext({ morphoAllowlist: parseMorphoMarketAllowlist(env) })
    );
    assert.ok(blocked.reasons.includes("morpho_market_not_allowlisted"));
  }
});

// --- ExecutorAgent enforcement --------------------------------------

async function buildWorld({ live = "true", env: extraEnv = {} } = {}) {
  const stub = await import("./stub-agents.mjs");
  stub.__resetStubRegistry();
  const bindings = { MonitorAgent: {}, ExecutorAgent: {}, OperationsRoom: {}, ManagerAgent: {} };
  const env = {
    ...bindings,
    LIVE_EXECUTION_ENABLED: live,
    LEGACY_AUTO_KEY_TEST_MODE: "true",
    EXPECTED_EXECUTOR_ADDRESS: SNIPER,
    OPERATOR_ADDRESS: OPERATOR,
    MAX_AUTO_EXECUTIONS_PER_DAY: "5",
    PROPOSAL_TTL_MS: "180000",
    ...extraEnv
  };
  const room = new Agents.OperationsRoom(null, env);
  room.state = structuredClone(room.initialState);
  stub.__stubRegistry.set(bindings.OperationsRoom, room);
  const monitor = new Agents.MonitorAgent(null, env);
  monitor.state = {
    agent: "monitor", status: "connected", chainId: 8453,
    cycleId: "cycle-1000", latestBlock: 1000, indexedBlock: 999,
    updatedAt: new Date().toISOString(), lastRefreshAt: new Date().toISOString(),
    lastError: null, counters: {}, candidates: []
  };
  stub.__stubRegistry.set(bindings.MonitorAgent, monitor);
  const executor = new Agents.ExecutorAgent(null, env);
  executor.state = structuredClone(executor.initialState);
  stub.__stubRegistry.set(bindings.ExecutorAgent, executor);
  return { env, bindings, room, monitor, executor };
}

test("Executor rejects a dex strategy proposal: disabled gates, wrong contract — nothing is stored", needs, async () => {
  const { executor } = await buildWorld();
  const result = await executor.createStrategyProposal(dexProposal());
  assert.equal(result.status, "rejected");
  assert.ok(result.reasons.includes("strategy_execution_disabled"));
  assert.ok(result.reasons.includes("wrong_strategy_contract"));
  assert.equal(await executor.getStrategyProposal("dex_arbitrage"), null);
  assert.equal(executor.state.pendingProposal, null);
});

test("Executor rejects a morpho strategy proposal: disabled gates — nothing is stored", needs, async () => {
  const { executor } = await buildWorld();
  const result = await executor.createStrategyProposal(morphoProposal());
  assert.equal(result.status, "rejected");
  assert.ok(result.reasons.includes("strategy_execution_disabled"));
  assert.equal(await executor.getStrategyProposal("morpho_lending"), null);
});

// The var -> validation wiring, end to end through the Executor
// (Phase 13 fix): the Executor reads MORPHO_MARKET_ALLOWLIST from
// its own env — no caller supplies morphoAllowlist here. The test
// env enables both Morpho gates so the allowlist is the only
// variable under test; the validator requires prepare AND execution
// enabled for eligibility (pre-existing behaviour, unchanged here),
// and the production wrangler.jsonc keeps both gates "false".
test("Executor reads MORPHO_MARKET_ALLOWLIST from env: allowlisted supply validates and is stored", needs, async () => {
  const { executor } = await buildWorld({
    env: {
      MORPHO_PREPARE_ENABLED: "true",
      MORPHO_EXECUTION_ENABLED: "true",
      MORPHO_MARKET_ALLOWLIST: `  ${MARKET_A.toUpperCase()} , `
    }
  });
  // Direct validation path: env-derived list, not a hardcoded [].
  const check = await executor.validateProposalForExecution(morphoProposal(), { latestBlock: 1000 });
  assert.equal(check.eligible, true, check.reasons.join(","));
  assert.deepEqual(check.reasons, []);
  // Full proposal path: the same var-derived list lets the proposal
  // be created and stored awaiting approval.
  const result = await executor.createStrategyProposal(morphoProposal());
  assert.equal(result.status, "AWAITING_HUMAN_APPROVAL");
  assert.equal((await executor.getStrategyProposal("morpho_lending"))?.id, "prop-morpho-1");
});

test("Executor with empty/unset MORPHO_MARKET_ALLOWLIST: every Morpho supply fails with morpho_market_not_allowlisted", needs, async () => {
  for (const allowlist of [undefined, "", " , "]) {
    const { executor } = await buildWorld({
      env: {
        MORPHO_PREPARE_ENABLED: "true",
        MORPHO_EXECUTION_ENABLED: "true",
        ...(allowlist === undefined ? {} : { MORPHO_MARKET_ALLOWLIST: allowlist })
      }
    });
    const check = await executor.validateProposalForExecution(morphoProposal(), { latestBlock: 1000 });
    assert.equal(check.eligible, false);
    assert.ok(check.reasons.includes("morpho_market_not_allowlisted"), check.reasons.join(","));
    const result = await executor.createStrategyProposal(morphoProposal());
    assert.equal(result.status, "rejected");
    assert.ok(result.reasons.includes("morpho_market_not_allowlisted"));
    assert.equal(await executor.getStrategyProposal("morpho_lending"), null);
  }
});

test("Executor with an allowlist naming another market: supply fails with morpho_market_not_allowlisted", needs, async () => {
  const { executor } = await buildWorld({
    env: {
      MORPHO_PREPARE_ENABLED: "true",
      MORPHO_EXECUTION_ENABLED: "true",
      MORPHO_MARKET_ALLOWLIST: `0x${"22".repeat(32)}`
    }
  });
  const check = await executor.validateProposalForExecution(morphoProposal(), { latestBlock: 1000 });
  assert.equal(check.eligible, false);
  assert.ok(check.reasons.includes("morpho_market_not_allowlisted"), check.reasons.join(","));
  const result = await executor.createStrategyProposal(morphoProposal());
  assert.equal(result.status, "rejected");
  assert.ok(result.reasons.includes("morpho_market_not_allowlisted"));
});

test("Executor rejects a proposal naming another strategy's contract at approval", needs, async () => {
  const { executor } = await buildWorld();
  // Hand-store a morpho proposal pointing at the sniper (bypassing
  // createStrategyProposal, which would already reject it) and prove
  // approval still refuses the cross-strategy contract.
  const cross = morphoProposal({
    transaction: { ...morphoProposal().transaction, to: SNIPER },
    // Economics that pass the Aave-floor pre-checks, so the approval
    // reaches the strategy -> contract binding check.
    grossProfitUsd: 45,
    netProfitUsd: 12,
    status: "AWAITING_HUMAN_APPROVAL"
  });
  executor._storeProposal(cross);
  await executor.recordConnectedWallet(OPERATOR, "8453", true);
  await assert.rejects(
    () => executor.approveProposal(cross.id, undefined, OPERATOR),
    /has no approved execution contract|does not match the configured executor contract/
  );
});

test("Executor auto-approval refuses a proposal that fails validation", needs, async () => {
  const { executor } = await buildWorld();
  // A stale Aave proposal: prepared 100 blocks ago.
  const stale = aaveProposal({ id: "prop-stale", preparedBlock: 900, sourceBlock: 900, status: "AWAITING_HUMAN_APPROVAL" });
  executor._storeProposal(stale);
  await executor.setMode("auto", OPERATOR);
  // A live timed window is required to reach validation at all.
  await executor.startAutoApprovalWindow(3600000, OPERATOR);
  const result = await executor.maybeAutoApprove("prop-stale");
  assert.equal(result.approved, false);
  assert.equal(result.reason, "validation_failed");
  assert.ok(result.reasons.includes("candidate_data_stale"));
});

test("strategy attribution: verifyReceipt records the strategy on lastExecution", needs, async () => {
  // Stub the Worker's RPC fetch: a successful receipt with exactly
  // one SnipeExecuted event, matching the stored Aave proposal.
  const Risk = await import("../src/domain/risk.js");
  const txHash = `0x${"d".repeat(64)}`;
  const borrower = "0x0000000000000000000000000000000000000001";
  const padAddress = (address) => `0x${"0".repeat(24)}${address.slice(2).toLowerCase()}`;
  const word = (value) => BigInt(value).toString(16).padStart(64, "0");
  const receipt = {
    status: "0x1",
    to: SNIPER,
    from: OPERATOR,
    blockNumber: "0x1000",
    gasUsed: "0x1000",
    effectiveGasPrice: "0x1000",
    logs: [{
      address: SNIPER,
      topics: [
        Risk.SNIPE_EXECUTED_TOPIC0,
        padAddress(borrower),
        padAddress(USDC),
        padAddress(WETH)
      ],
      data: `0x${word(1000000)}${word(500)}${word(1000000)}${word(1000000)}${word(100)}`
    }]
  };
  const tx = { hash: txHash, from: OPERATOR, to: SNIPER, input: TX_DATA };
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (_url, init) => {
    const body = JSON.parse(String(init?.body || "{}"));
    const result = body.method === "eth_getTransactionReceipt" ? receipt
      : body.method === "eth_getTransactionByHash" ? tx : null;
    return new Response(JSON.stringify({ jsonrpc: "2.0", id: body.id, result }), {
      headers: { "content-type": "application/json" }
    });
  };
  try {
    const stub = await import("./stub-agents.mjs");
    stub.__resetStubRegistry();
    const bindings = { MonitorAgent: {}, ExecutorAgent: {}, OperationsRoom: {}, ManagerAgent: {} };
    const env = {
      ...bindings,
      LIVE_EXECUTION_ENABLED: "true",
      EXPECTED_EXECUTOR_ADDRESS: SNIPER,
      OPERATOR_ADDRESS: OPERATOR,
      BASE_RPC_URL: "https://rpc.example"
    };
    const room = new Agents.OperationsRoom(null, env);
    room.state = structuredClone(room.initialState);
    stub.__stubRegistry.set(bindings.OperationsRoom, room);
    const monitor = new Agents.MonitorAgent(null, env);
    monitor.state = structuredClone(monitor.initialState);
    stub.__stubRegistry.set(bindings.MonitorAgent, monitor);
    const executor = new Agents.ExecutorAgent(null, env);
    executor.state = structuredClone(executor.initialState);
    stub.__stubRegistry.set(bindings.ExecutorAgent, executor);
    const proposal = aaveProposal({
      id: "prop-attr",
      borrower,
      healthFactor: 0.97,
      status: "TX_SUBMITTED",
      txHash,
      operatorWallet: OPERATOR,
      calldataHash: Risk.computeCalldataHash(TX_DATA)
    });
    executor._storeProposal(proposal);
    const result = await executor.verifyReceipt("prop-attr");
    assert.equal(result.status, "VERIFIED_SUCCESS");
    assert.equal(result.proposal.strategyId, "aave_liquidation");
    assert.equal(executor.state.lastExecution.strategyId, "aave_liquidation");
    assert.equal(executor.state.lastExecution.transactionHash, txHash);
  } finally {
    globalThis.fetch = originalFetch;
  }
});
