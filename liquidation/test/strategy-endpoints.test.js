// Phase 8/10 endpoint tests: strategy history, performance,
// opportunities, positions, per-strategy snapshot ingest, and
// per-strategy pause/resume — auth, validation, replay, and the
// pause enforcement, through the real route handler.
import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";

register("./stub-agents-hooks.mjs", import.meta.url);
import { loginWallet, makeOperatorWallet, makeTestWallet, sessionHeaders } from "./test-wallet.mjs";
// Log a wallet in (challenge + sign + verify) and return its session.
async function loginAs(env, wallet, opts) {
  return loginWallet(callApi, env, wallet, opts);
}


let worker = null;
let Agents = null;
let Risk = null;
let loadError = null;
try {
  worker = (await import("../src/index.js")).default;
  Agents = await import("../src/agents.js");
  Risk = await import("../src/domain/risk.js");
} catch (error) {
  loadError = error;
}
const routesLoaded = worker !== null && Agents !== null && Risk !== null;
const needsRoutes = { skip: !routesLoaded };

test("src/index.js loads for strategy endpoint tests", () => {
  if (!routesLoaded) assert.fail(`src/index.js could not be imported: ${loadError?.message}`);
  assert.equal(typeof worker.fetch, "function");
});

const operatorWallet = makeOperatorWallet();
const OPERATOR = operatorWallet.address;
const SNIPER = "0x9caC50F1caFB989E026424feEf8d127F195C3345";
const DEBT_ASSET = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
const COLLATERAL_ASSET = "0x4200000000000000000000000000000000000006";
const BORROWER = "0x0000000000000000000000000000000000000001";
const MARKET_ID = "0x9103c3b4e834476c9a62ea009ba2c884ee42e94e6e314a26f04d312434191836";
const TX_DATA = `0xf888570b${"ab".repeat(64)}`;

function snapshotCandidate() {
  return {
    id: "test-candidate", borrower: BORROWER, healthFactor: 0.98,
    debtUsd: 30000, collateralUsd: 32000, grossProfitUsd: 40, netProfitUsd: 8,
    sourceBlock: 999, debtAsset: DEBT_ASSET, debtSymbol: "USDC",
    collateralAsset: COLLATERAL_ASSET, collateralSymbol: "WETH",
    simulationStatus: "passed", updatedAt: new Date().toISOString()
  };
}

function snapshotBody() {
  return {
    chainId: 8453, cycleId: "cycle-1000", status: "connected",
    latestBlock: 1000, indexedBlock: 999, updatedAt: new Date().toISOString(),
    candidates: [snapshotCandidate()]
  };
}

function morphoCandidate(overrides = {}) {
  return {
    id: `8453:${MARKET_ID}`, selector: `8453:${MARKET_ID}`, marketId: MARKET_ID,
    strategyId: "morpho_lending",
    loanToken: DEBT_ASSET, collateralToken: COLLATERAL_ASSET,
    oracleAddress: "0x1111111111111111111111111111111111111111",
    irmAddress: "0x46415998764C29aB2a25CbeA6254146D50D22687",
    lltv: 0.86, score: 65, rank: 1,
    publishedSupplyApy: 0.0421, sustainableSupplyApy: 0.04,
    estimatedRealizedYieldApy: 0.038, estimatedNetYieldApy: 0.038,
    supplyApyAverages: { avg7d: 0.039, avg30d: 0.041 },
    utilization: 0.6,
    liquidity: { availableAssets: "1000000", totalSupplyAssets: "5000000", totalBorrowAssets: "3000000", marketLiquidityAssets: "1000000", reallocatableLiquidityAssets: "500000" },
    liquidityStatus: "liquid",
    exitReadiness: "ready",
    qualifies: true, riskClassification: "medium", confidence: 0.9,
    grossProfitUsd: 32.88, netProfitUsd: 31.23,
    sourceBlock: 1000, updatedAt: new Date().toISOString(),
    ...overrides
  };
}

function morphoBatch(overrides = {}) {
  return {
    chainId: 8453, strategyId: "morpho_lending", cycleId: "morpho-cycle-1",
    status: "connected", latestBlock: 1000, indexedBlock: 999,
    updatedAt: new Date().toISOString(),
    counters: { morphoStatus: "ok", morphoCandidates: 1, morphoMarketsMonitored: 1 },
    candidates: [morphoCandidate()],
    ...overrides
  };
}

function makePrep(overrides = {}) {
  return {
    status: "simulation_passed", chainId: 8453, candidateId: "test-candidate",
    cycleId: "cycle-1000", borrower: BORROWER, healthFactor: 0.97,
    debtUsd: 30000, grossProfitUsd: 45, netProfitUsd: 12,
    feeEth: { l2: "0.00005", l1: "0.00003", aggregate: "0.00008" },
    estimatedFeeEth: "0.00008", operatorBalanceEth: 0.00025, preparedBlock: 1000,
    flashloanAmount: "1000000", premium: "500", minAmountOut: "1000000",
    minDebtOut: "1000000", minProfit: "100",
    debtAsset: DEBT_ASSET, collateralAsset: COLLATERAL_ASSET,
    dataHash: Risk.computeCalldataHash(TX_DATA),
    idempotencyKey: "prep-key-1",
    transaction: {
      to: SNIPER, data: TX_DATA, value: "0", gasLimit: "450000",
      maxFeePerGas: "100000000", maxPriorityFeePerGas: "10000000", chainId: 8453
    },
    ...overrides
  };
}

async function buildWorld({ live = "false", prepToken = "prep-secret", monitorToken = "mon-secret" } = {}) {
  const stub = await import("./stub-agents.mjs");
  stub.__resetStubRegistry();
  const bindings = { MonitorAgent: {}, ExecutorAgent: {}, OperationsRoom: {}, ManagerAgent: {} };
  const env = {
    ...bindings,
    LIVE_EXECUTION_ENABLED: live,
    EXPECTED_EXECUTOR_ADDRESS: SNIPER,
    OPERATOR_ADDRESS: OPERATOR,
    MAX_AUTO_EXECUTIONS_PER_DAY: "5",
    PROPOSAL_TTL_MS: "180000",
    ...(prepToken ? { SCANNER_PREP_TOKEN: prepToken } : {}),
    ...(monitorToken ? { MONITOR_ADAPTER_TOKEN: monitorToken } : {}),
    ASSETS: { fetch: async () => new Response("asset", { status: 200 }) }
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
  const manager = new Agents.ManagerAgent(null, env);
  manager.state = structuredClone(manager.initialState);
  stub.__stubRegistry.set(bindings.ManagerAgent, manager);
  return { env, bindings, room, monitor, executor, manager };
}

async function callApi(env, method, path, { token, session, body, headers = {} } = {}) {
  const init = { method, headers: { ...headers } };
  if (token) init.headers.authorization = `Bearer ${token}`;
  if (session) Object.assign(init.headers, sessionHeaders(session));
  if (body !== undefined) init.body = typeof body === "string" ? body : JSON.stringify(body);
  const res = await worker.fetch(new Request(`https://console.example${path}`, init), env);
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* non-JSON body */ }
  return { status: res.status, json, text };
}

async function ingestSnapshot(env) {
  const res = await callApi(env, "POST", "/api/scanner/snapshot", { token: "mon-secret", body: snapshotBody() });
  assert.equal(res.status, 200, `snapshot ingest failed: ${res.text}`);
  return res;
}

// --- Auth: private strategy reads require the operator token --------

test("strategy reporting reads: logged-out -> 401, any wallet may read; unconfigured operator refuses operator actions", needsRoutes, async () => {
  const { env } = await buildWorld();
  const session = await loginAs(env, makeTestWallet());
  for (const path of [
    "/api/strategies/history",
    "/api/strategies/performance",
    "/api/strategies/opportunities",
    "/api/strategies/positions",
    "/api/schedule",
    "/api/strategies"
  ]) {
    const missing = await callApi(env, "GET", path);
    assert.equal(missing.status, 401, path);
    assert.match(missing.json.error, /Wallet login required/);
    const bearerOnly = await callApi(env, "GET", path, { token: "wrong-token" });
    assert.equal(bearerOnly.status, 401, path);
    const read = await callApi(env, "GET", path, { session });
    assert.equal(read.status, 200, path);
  }
  // With no operator wallet configured, no session can be the
  // operator: reads still work, operator actions are refused.
  const noOperatorEnv = (await buildWorld()).env;
  delete noOperatorEnv.OPERATOR_ADDRESS;
  const noOpSession = await loginAs(noOperatorEnv, makeTestWallet());
  assert.equal((await callApi(noOperatorEnv, "GET", "/api/strategies/history", { session: noOpSession })).status, 200);
  const refused = await callApi(noOperatorEnv, "POST", "/api/strategies/dex_arbitrage/pause", { session: noOpSession, body: {} });
  assert.equal(refused.status, 403);
  assert.match(refused.json.error, /operator wallet required/);
});

test("pause/resume: logged-out -> 401, non-operator -> 403, unknown strategy -> 400", needsRoutes, async () => {
  const { env } = await buildWorld();
  const operatorSession = await loginAs(env, operatorWallet);
  const otherSession = await loginAs(env, makeTestWallet());
  const missing = await callApi(env, "POST", "/api/strategies/dex_arbitrage/pause", { body: { reason: "test" } });
  assert.equal(missing.status, 401);
  const nonOperator = await callApi(env, "POST", "/api/strategies/dex_arbitrage/pause", { session: otherSession, body: { reason: "test" } });
  assert.equal(nonOperator.status, 403);
  const unknown = await callApi(env, "POST", "/api/strategies/nope/pause", { session: operatorSession, body: {} });
  assert.equal(unknown.status, 400);
  assert.match(unknown.json.error, /Unknown strategy/);
});

// --- History + performance from a real snapshot ------------------------

test("history records discovered opportunities; performance never counts estimates as realized", needsRoutes, async () => {
  const { env } = await buildWorld();
  await ingestSnapshot(env);
  const session = await loginAs(env, makeTestWallet());
  const history = await callApi(env, "GET", "/api/strategies/history", { session });
  assert.equal(history.status, 200, history.text);
  assert.equal(history.json.total, 1);
  const entry = history.json.entries[0];
  assert.equal(entry.id, "test-candidate");
  assert.equal(entry.strategyId, "aave_liquidation");
  assert.equal(entry.lifecycle, "evaluated");
  assert.equal(entry.estimatedNetReturnUsd, 8);
  assert.equal(entry.actualRealizedProfitLossUsd, null);
  assert.equal(entry.txHash, null);

  const filtered = await callApi(env, "GET", "/api/strategies/history?strategy=dex_arbitrage", { session });
  assert.equal(filtered.json.total, 0);
  const byLifecycle = await callApi(env, "GET", "/api/strategies/history?lifecycle=failed", { session });
  assert.equal(byLifecycle.json.total, 0);
  const badStrategy = await callApi(env, "GET", "/api/strategies/history?strategy=nope", { session });
  assert.equal(badStrategy.status, 400);

  const performance = await callApi(env, "GET", "/api/strategies/performance", { session });
  assert.equal(performance.status, 200, performance.text);
  const aave = performance.json.aave_liquidation;
  assert.equal(aave.opportunitiesDiscovered, 1);
  assert.equal(aave.transactionsConfirmed, 0);
  assert.equal(aave.realizedNetPlUsd, null);
  assert.equal(aave.winRate, null);
  assert.equal(aave.estimatedNetReturnUsdTotal, 8);
  const badPeriod = await callApi(env, "GET", "/api/strategies/performance?period=1y", { session });
  assert.equal(badPeriod.status, 400);

  const opps = await callApi(env, "GET", "/api/strategies/opportunities", { session });
  assert.equal(opps.status, 200);
  assert.equal(opps.json.opportunities.length, 1);
  assert.equal(opps.json.opportunities[0].lifecycle, "evaluated");
});

test("proposal lifecycle is tracked in history: prepared -> rejected", needsRoutes, async () => {
  const { env } = await buildWorld();
  await ingestSnapshot(env);
  const prepared = await callApi(env, "POST", "/api/scanner/prepare", { token: "prep-secret", body: makePrep() });
  assert.equal(prepared.status, 200, prepared.text);
  const proposalId = prepared.json.proposalId;
  const session = await loginAs(env, makeTestWallet());
  const operatorSession = await loginAs(env, operatorWallet);
  let history = await callApi(env, "GET", "/api/strategies/history", { session });
  assert.equal(history.json.entries[0].lifecycle, "prepared");
  const rejected = await callApi(env, "POST", "/api/executor/reject", { session: operatorSession, body: { proposalId } });
  assert.equal(rejected.status, 200, rejected.text);
  history = await callApi(env, "GET", "/api/strategies/history", { session });
  assert.equal(history.json.entries[0].lifecycle, "rejected");
  const performance = await callApi(env, "GET", "/api/strategies/performance", { session });
  assert.equal(performance.json.aave_liquidation.opportunitiesRejected, 1);
  assert.equal(performance.json.aave_liquidation.transactionsConfirmed, 0);
  assert.equal(performance.json.aave_liquidation.realizedNetPlUsd, null);
});

test("replay protection: a duplicate preparation idempotency key is rejected with 409", needsRoutes, async () => {
  const { env } = await buildWorld();
  await ingestSnapshot(env);
  const first = await callApi(env, "POST", "/api/scanner/prepare", { token: "prep-secret", body: makePrep() });
  assert.equal(first.status, 200, first.text);
  const replay = await callApi(env, "POST", "/api/scanner/prepare", { token: "prep-secret", body: makePrep() });
  assert.equal(replay.status, 409);
  assert.match(replay.json.error, /Duplicate idempotency key/);
});

// --- Per-strategy snapshot ingest ---------------------------------------

test("POST /api/scanner/strategy-snapshot merges one strategy, validates, and dedupes replays", needsRoutes, async () => {
  const { env, monitor } = await buildWorld();
  await ingestSnapshot(env);
  const missing = await callApi(env, "POST", "/api/scanner/strategy-snapshot", { body: morphoBatch() });
  assert.equal(missing.status, 401);
  const wrong = await callApi(env, "POST", "/api/scanner/strategy-snapshot", { token: "wrong-token", body: morphoBatch() });
  assert.equal(wrong.status, 403);
  const badStrategy = await callApi(env, "POST", "/api/scanner/strategy-snapshot", { token: "mon-secret", body: morphoBatch({ strategyId: "nope" }) });
  assert.equal(badStrategy.status, 400);
  const crossStrategy = await callApi(env, "POST", "/api/scanner/strategy-snapshot", {
    token: "mon-secret",
    body: morphoBatch({ candidates: [snapshotCandidate()] })
  });
  assert.equal(crossStrategy.status, 400);
  assert.match(crossStrategy.json.error, /contains a candidate for/);

  const first = await callApi(env, "POST", "/api/scanner/strategy-snapshot", { token: "mon-secret", body: morphoBatch() });
  assert.equal(first.status, 200, first.text);
  assert.equal(first.json.status, "ingested");
  assert.equal(first.json.candidateCount, 1);
  // The Aave candidate from the full snapshot is still there (merge,
  // not replace), and the Morpho candidate joined it.
  const snapshot = await monitor.getSnapshot();
  assert.equal(snapshot.candidates.length, 2);
  const morpho = snapshot.candidates.find((c) => c.strategyId === "morpho_lending");
  assert.equal(morpho.supplyApyAverages.avg7d, 0.039);
  assert.equal(morpho.supplyApyAverages.avg30d, 0.041);
  assert.equal(morpho.utilization, 0.6);
  assert.equal(morpho.liquidityStatus, "liquid");
  assert.equal(morpho.exitReadiness, "ready");
  assert.equal(morpho.liquidity.availableAssets, "1000000");
  // History gained the Morpho opportunity without duplicating Aave.
  const session = await loginAs(env, makeTestWallet());
  const history = await callApi(env, "GET", "/api/strategies/history", { session });
  assert.equal(history.json.total, 2);
  // The desk snapshot carries the best Morpho market's APY averages,
  // liquidity status, and exit readiness.
  const strategies = await callApi(env, "GET", "/api/strategies", { session });
  const morphoDesk = strategies.json.strategies.find((s) => s.strategyId === "morpho_lending");
  assert.deepEqual(morphoDesk.snapshot.bestMarket.supplyApyAverages, { avg7d: 0.039, avg30d: 0.041 });
  assert.equal(morphoDesk.snapshot.bestMarket.liquidityStatus, "liquid");
  assert.equal(morphoDesk.snapshot.bestMarket.exitReadiness, "ready");

  // Replay: same (strategyId, cycleId) is a duplicate, not a second entry.
  const replay = await callApi(env, "POST", "/api/scanner/strategy-snapshot", { token: "mon-secret", body: morphoBatch() });
  assert.equal(replay.status, 200);
  assert.equal(replay.json.status, "duplicate");
  const historyAfter = await callApi(env, "GET", "/api/strategies/history", { session });
  assert.equal(historyAfter.json.total, 2);
});

// --- Pause enforcement ---------------------------------------------------

test("pause blocks strategy preparation and approval; resume restores them", needsRoutes, async () => {
  const { env } = await buildWorld({ live: "true" });
  await ingestSnapshot(env);
  const operatorSession = await loginAs(env, operatorWallet);
  const session = await loginAs(env, makeTestWallet());
  const paused = await callApi(env, "POST", "/api/strategies/dex_arbitrage/pause", { session: operatorSession, body: { reason: "halt arb" } });
  assert.equal(paused.status, 200, paused.text);
  assert.deepEqual(paused.json, { strategyId: "dex_arbitrage", paused: true });
  // A paused strategy's prepare is rejected, not validated.
  const blocked = await callApi(env, "POST", "/api/scanner/strategy-prepare", { token: "prep-secret", body: { strategyId: "dex_arbitrage", proposalId: "dex-1" } });
  assert.equal(blocked.status, 422, blocked.text);
  assert.ok(blocked.json.reasons.includes("strategy_paused"));
  // The desk reports the pause.
  const strategies = await callApi(env, "GET", "/api/strategies", { session });
  assert.equal(strategies.json.strategies.find((s) => s.strategyId === "dex_arbitrage").paused, true);

  // Aave pause blocks preparation (400) and approval (400).
  await callApi(env, "POST", "/api/strategies/aave_liquidation/pause", { session: operatorSession, body: { reason: "halt" } });
  const aaveBlocked = await callApi(env, "POST", "/api/scanner/prepare", { token: "prep-secret", body: makePrep() });
  assert.equal(aaveBlocked.status, 400);
  assert.match(aaveBlocked.json.error, /paused/);
  const resumed = await callApi(env, "POST", "/api/strategies/aave_liquidation/resume", { session: operatorSession, body: {} });
  assert.deepEqual(resumed.json, { strategyId: "aave_liquidation", paused: false });
  const prepared = await callApi(env, "POST", "/api/scanner/prepare", { token: "prep-secret", body: makePrep() });
  assert.equal(prepared.status, 200, prepared.text);
  const proposalId = prepared.json.proposalId;
  // Pause again: approval is refused while paused.
  await callApi(env, "POST", "/api/strategies/aave_liquidation/pause", { session: operatorSession, body: {} });
  const approveBlocked = await callApi(env, "POST", "/api/executor/approve", { session: operatorSession, body: { proposalId } });
  assert.equal(approveBlocked.status, 400);
  assert.match(approveBlocked.json.error, /paused/);
  await callApi(env, "POST", "/api/strategies/aave_liquidation/resume", { session: operatorSession, body: {} });
  const strategiesAfter = await callApi(env, "GET", "/api/strategies", { session });
  assert.equal(strategiesAfter.json.strategies.find((s) => s.strategyId === "aave_liquidation").paused, false);
});

// --- Durable positions -----------------------------------------------------

test("positions are recorded durably and are not exposed by the public status", needsRoutes, async () => {
  const { env, executor } = await buildWorld();
  const session = await loginAs(env, makeTestWallet());
  const empty = await callApi(env, "GET", "/api/strategies/positions", { session });
  assert.equal(empty.status, 200);
  assert.deepEqual(empty.json.positions, []);
  const recorded = await executor.recordStrategyPosition({
    strategyId: "morpho_lending",
    marketId: MARKET_ID,
    loanToken: DEBT_ASSET,
    collateralToken: COLLATERAL_ASSET,
    principalUsd: 1000,
    principalAssets: "1000000000",
    txHash: `0x${"b".repeat(64)}`,
    blockNumber: 1001,
    status: "open"
  });
  assert.equal(recorded.recorded, true);
  assert.equal(recorded.position.shares, null);
  assert.equal(recorded.position.sharesUnverified, true);
  // Duplicate (marketId, txHash) is rejected.
  const duplicate = await executor.recordStrategyPosition({
    strategyId: "morpho_lending", marketId: MARKET_ID, txHash: `0x${"b".repeat(64)}`, status: "open"
  });
  assert.equal(duplicate.recorded, false);
  const listed = await callApi(env, "GET", "/api/strategies/positions", { session });
  assert.equal(listed.json.positions.length, 1);
  assert.equal(listed.json.positions[0].marketId, MARKET_ID);
  // The status endpoint never carries positions.
  const status = await callApi(env, "GET", "/api/status", { session });
  assert.equal(status.status, 200);
  assert.equal("strategyPositions" in status.json.executor, false);
  // A fresh ExecutorAgent instance re-hydrated from the same state
  // still sees the position: the ledger is DO state, not memory.
  const fresh = new Agents.ExecutorAgent(null, env);
  fresh.state = structuredClone(executor.state);
  assert.equal((await fresh.getStrategyPositions()).length, 1);
});

// --- Schedule visibility ---------------------------------------------------

test("GET /api/schedule lists the Phase 11 jobs", needsRoutes, async () => {
  const { env } = await buildWorld();
  const session = await loginAs(env, makeTestWallet());
  const res = await callApi(env, "GET", "/api/schedule", { session });
  assert.equal(res.status, 200, res.text);
  assert.ok(res.json.jobs.includes("position_health"));
  assert.ok(res.json.jobs.includes("performance_reconciliation"));
  assert.ok(res.json.jobs.includes("receipt_reconciliation"));
  assert.deepEqual(res.json.runs, {});
});
