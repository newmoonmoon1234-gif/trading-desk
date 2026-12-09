// Learning-loop tests: performance ledger (src/domain/performance-
// ledger.js), thread memory (src/domain/thread-memory.js), the
// OperationsRoom storage, the Manager / Monitor / Executor wiring in
// src/agents.js, and GET /api/thread-memory.
//
// The line under test throughout: chat proposes and informs, and the
// ledger only reorders rankings inside [0.85, 1.15]. Neither can
// authorize execution, change a safeguard, or move funds — the
// Executor's deterministic validation takes no ledger input at all.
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
let Ledger = null;
let Thread = null;
let Director = null;
let Validation = null;
let loadError = null;
try {
  worker = (await import("../src/index.js")).default;
  Agents = await import("../src/agents.js");
  Ledger = await import("../src/domain/performance-ledger.js");
  Thread = await import("../src/domain/thread-memory.js");
  Director = await import("../src/domain/director.js");
  Validation = await import("../src/domain/execution-validation.js");
} catch (error) {
  loadError = error;
}
const loaded = worker !== null && Agents !== null && Ledger !== null && Thread !== null && Director !== null && Validation !== null;
const needs = { skip: !loaded };

test("learning-loop deps load", () => {
  if (!loaded) assert.fail(`could not import: ${loadError?.message}`);
});

const operatorWallet = makeOperatorWallet();
const OPERATOR = operatorWallet.address;
const SNIPER = "0x9caC50F1caFB989E026424feEf8d127F195C3345";
const EXECUTOR_ADDRESS = "0xd98c528da54284c47c5df4b23879c9516b1945aa";
const USDC = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
const WETH = "0x4200000000000000000000000000000000000006";

function historyEntry({ id, strategyId = "dex_arbitrage", pair = "WETH/USDC", marketId = null, venue = null, route = null, realized = 10, estimated = 12, discoveredAt = null, lifecycle = "confirmed", failureReason = null } = {}) {
  const at = discoveredAt || new Date().toISOString();
  const reached = lifecycle === "confirmed"
    ? [{ state: "discovered", at }, { state: "confirmed", at }]
    : [{ state: "discovered", at }, { state: lifecycle, at }];
  return {
    id, strategyId, pair, marketId, venue, route, lifecycle,
    discoveredAt: at, history: reached,
    actualRealizedProfitLossUsd: realized,
    estimatedNetReturnUsd: estimated,
    failureReason
  };
}

function winningHistory(count, { realized = 10, ...rest } = {}) {
  return Array.from({ length: count }, (_, i) => historyEntry({ id: `win-${i}`, realized, ...rest }));
}

// --- Performance ledger (pure) -------------------------------------------

test("ledger factor never leaves [0.85, 1.15] under extreme history", needs, () => {
  // 100 wins averaging +$1,000 realized: raw would be 1 + 0.10 + 0.05.
  const best = Ledger.summarizeLedger(winningHistory(100, { realized: 1000 }));
  const bestFactors = Ledger.ledgerFactors(best);
  assert.equal(bestFactors.dimensions["pair:WETH/USDC"].factor, 1.15);
  // 100 losses averaging -$1,000 realized: raw would be 1 - 0.10 - 0.05.
  const worst = Ledger.summarizeLedger(winningHistory(100, { realized: -1000 }));
  const worstFactors = Ledger.ledgerFactors(worst);
  assert.equal(worstFactors.dimensions["pair:WETH/USDC"].factor, 0.85);
  // applyLedgerFactors clamps again, even for a hand-built factor.
  const adjusted = Ledger.applyLedgerFactors(
    [{ strategyId: "dex_arbitrage", score: 50, estimatedNetUsd: 8, clearsFloors: true }],
    { strategies: { dex_arbitrage: { factor: 99, reason: "forged" } } }
  );
  assert.equal(adjusted[0].ledgerFactor, 1.15);
  assert.equal(adjusted[0].adjustedScore, 57.5);
});

test("ledger: fewer than 3 realized trades means factor 1.0 (no signal yet)", needs, () => {
  const summary = Ledger.summarizeLedger(winningHistory(2, { realized: 500 }));
  assert.equal(Ledger.ledgerFactors(summary).dimensions["pair:WETH/USDC"].factor, 1.0);
  assert.equal(Ledger.ledgerFactors(summary).strategies.dex_arbitrage.factor, 1.0);
  assert.equal(Ledger.summarizeLedger([]).totals.realizedTrades, 0);
});

test("ledger: realized and estimated stay strictly separated; unconfirmed entries never count", needs, () => {
  const entries = [
    ...winningHistory(3, { realized: 10, estimated: 500 }),
    // Unconfirmed: reached "prepared" only — an estimate, never realized.
    historyEntry({ id: "unconfirmed", realized: null, estimated: 999, lifecycle: "prepared" }),
    // Confirmed but realized USD unknown (null) — unknown, never $0.
    historyEntry({ id: "unknown-usd", realized: null, estimated: 7, lifecycle: "confirmed" }),
    // Failed entry: counts toward revert reasons, never toward realized.
    historyEntry({ id: "failed-1", realized: null, estimated: null, lifecycle: "failed", failureReason: "Below minimum profit" })
  ];
  const summary = Ledger.summarizeLedger(entries);
  const stat = summary.dimensions["pair:WETH/USDC"];
  assert.equal(stat.tradeCount, 3);
  assert.equal(stat.realizedNetUsd, 30);
  assert.equal(stat.estimatedNetUsd, 1500);
  assert.equal(stat.winRate, 1);
  assert.equal(stat.failedCount, 1);
  assert.deepEqual(stat.revertReasons, { "Below minimum profit": 1 });
  assert.equal(summary.totals.realizedTrades, 3);
});

test("ledger: per-dimension stats for venue, route, and Morpho market", needs, () => {
  const entries = [
    ...winningHistory(3, { realized: 5, venue: "uniswap_v3", route: "uniswap_v3:WETH/USDC" }),
    ...Array.from({ length: 3 }, (_, i) => historyEntry({
      id: `morpho-${i}`, strategyId: "morpho_lending", pair: null, marketId: "0xabc", realized: 4, estimated: 4
    }))
  ];
  const summary = Ledger.summarizeLedger(entries);
  assert.equal(summary.dimensions["venue:uniswap_v3"].tradeCount, 3);
  assert.equal(summary.dimensions["route:uniswap_v3:WETH/USDC"].tradeCount, 3);
  assert.equal(summary.dimensions["market:0xabc"].tradeCount, 3);
  assert.equal(summary.dimensions["market:0xabc"].realizedNetUsd, 12);
});

test("ledger: applyLedgerFactors multiplies scores, logs factor + reason, keeps floors", needs, () => {
  const ranked = [
    { strategyId: "aave_liquidation", score: 60, estimatedNetUsd: 8, clearsFloors: true },
    { strategyId: "dex_arbitrage", score: 50, estimatedNetUsd: 8, clearsFloors: false }
  ];
  const factors = {
    strategies: {
      aave_liquidation: { factor: 1.1, reason: "test" },
      dex_arbitrage: { factor: 0.9, reason: "test" }
    }
  };
  const adjusted = Ledger.applyLedgerFactors(ranked, factors);
  assert.equal(adjusted[0].strategyId, "aave_liquidation");
  assert.equal(adjusted[0].adjustedScore, 66);
  assert.equal(adjusted[0].ledgerFactor, 1.1);
  assert.equal(adjusted[0].ledgerFactorReason, "test");
  assert.equal(adjusted[1].adjustedScore, 45);
  // A below-floor strategy stays below-floor: the factor reorders,
  // it never clears a floor.
  assert.equal(adjusted[1].clearsFloors, false);
});

// --- Thread memory (pure) -------------------------------------------------

test("thread: an idea without testable criteria throws; a lesson without outcome evidence throws", needs, () => {
  assert.throws(
    () => Thread.createThreadIdea({ agent: "monitor", kind: "idea", text: "Try wider scans" }),
    /testable criteria/
  );
  assert.throws(
    () => Thread.createThreadIdea({
      agent: "monitor", kind: "lesson", text: "Venue X is unreliable",
      dimension: { strategyId: "dex_arbitrage", venue: "uniswap_v3" }
    }),
    /outcome evidence/
  );
  const lesson = Thread.createThreadIdea({
    agent: "executor", kind: "lesson", text: "Route reverted twice with the same reason",
    dimension: { strategyId: "dex_arbitrage", pair: "WETH/USDC" },
    outcome: { status: "recorded", evidence: "2 reverts, same reason, same route", at: new Date().toISOString() }
  });
  assert.equal(lesson.status, "open");
  assert.equal(lesson.outcome.evidence, "2 reverts, same reason, same route");
});

test("thread: ungrounded numbers force a downgrade to hypothesis, stripped, never stored as fact", needs, () => {
  const result = Thread.classifyThreadText("I made 999 USD on 8 trades", ["8"]);
  assert.equal(result.downgraded, true);
  assert.deepEqual(result.ungroundedNumbers, ["999"]);
  assert.doesNotMatch(result.text, /999/);
  assert.match(result.text, /\[hypothesis — ungrounded numbers removed\]/);
  const grounded = Thread.classifyThreadText("I saw 8 trades", ["8"]);
  assert.equal(grounded.downgraded, false);
  assert.equal(grounded.text, "I saw 8 trades");
});

test("thread: illegal transitions throw; legal path is open -> testing -> validated | refuted; any -> stale", needs, () => {
  const idea = Thread.createThreadIdea({
    agent: "manager", kind: "hypothesis", text: "Widening the scan finds more borrowers",
    test: { proves: "more candidates", kills: "no change", nextStep: "watch one cycle" }
  });
  assert.throws(() => Thread.transitionThreadIdea(idea, "validated", { status: "validated", evidence: "x" }), /Illegal thread transition "open" -> "validated"/);
  const testing = Thread.transitionThreadIdea(idea, "testing");
  assert.equal(testing.status, "testing");
  assert.throws(() => Thread.transitionThreadIdea(testing, "validated"), /outcome evidence/);
  const validated = Thread.transitionThreadIdea(testing, "validated", { status: "validated", evidence: "3 cycles, more candidates" });
  assert.equal(validated.status, "validated");
  assert.equal(validated.outcome.evidence, "3 cycles, more candidates");
  assert.throws(() => Thread.transitionThreadIdea(validated, "testing"), /Illegal thread transition/);
  assert.equal(Thread.transitionThreadIdea(validated, "stale").status, "stale");
});

test("thread: validated lessons strengthen (+0.05), refuted weaken (-0.05), capped per dimension", needs, () => {
  const lessons = [
    Thread.createThreadIdea({
      agent: "executor", kind: "lesson", text: "Pair works", dimension: { strategyId: "dex_arbitrage", pair: "WETH/USDC" },
      outcome: { status: "recorded", evidence: "e", at: new Date().toISOString() }
    }),
    Thread.createThreadIdea({
      agent: "executor", kind: "lesson", text: "Pair works again", dimension: { strategyId: "dex_arbitrage", pair: "WETH/USDC" },
      outcome: { status: "recorded", evidence: "e", at: new Date().toISOString() }
    })
  ];
  const bothValidated = lessons.map((lesson) => ({ ...lesson, status: "validated" }));
  assert.deepEqual(Thread.validatedLessonAdjustments(bothValidated), { "pair:WETH/USDC": 0.05 });
  const refuted = [{ ...lessons[0], status: "refuted" }];
  assert.deepEqual(Thread.validatedLessonAdjustments(refuted), { "pair:WETH/USDC": -0.05 });
  assert.deepEqual(Thread.validatedLessonAdjustments([{ ...lessons[0], status: "open" }]), {});
  assert.deepEqual(Thread.validatedLessonAdjustments([{ ...lessons[0], status: "validated", dimension: null }]), {});
});

// --- OperationsRoom storage ------------------------------------------------

async function buildWorld({ live = "true" } = {}) {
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
    SCANNER_PREP_TOKEN: "prep-secret",
    MONITOR_ADAPTER_TOKEN: "mon-secret",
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

function ideaInput(overrides = {}) {
  return {
    agent: "monitor",
    kind: "hypothesis",
    text: "Widening the scan finds more borrowers",
    cycleId: "cycle-1",
    grounding: { numbers: [], sources: ["cycle:cycle-1"] },
    test: { proves: "more candidates next cycle", kills: "no change next cycle", nextStep: "watch one cycle" },
    dimension: { strategyId: "aave_liquidation" },
    ...overrides
  };
}

test("room: postThreadIdea stores, lists, filters, and caps at 50 newest-first", needs, async () => {
  const { room } = await buildWorld();
  const posted = await room.postThreadIdea(ideaInput());
  assert.equal(posted.downgraded, false);
  assert.deepEqual(posted.ungroundedNumbers, []);
  assert.equal(posted.record.status, "open");
  assert.equal(posted.record.kind, "hypothesis");

  const all = await room.getThreadMemory();
  assert.equal(all.length, 1);
  assert.equal(all[0].id, posted.record.id);

  assert.equal((await room.listThreadMemory({ status: "open" })).length, 1);
  assert.equal((await room.listThreadMemory({ status: "validated" })).length, 0);
  assert.equal((await room.listThreadMemory({ strategyId: "dex_arbitrage" })).length, 0);
  assert.equal((await room.listThreadMemory({ strategyId: "aave_liquidation" })).length, 1);

  for (let i = 0; i < 55; i++) {
    // No numbers in the text: a number not in the grounding
    // allow-list would (correctly) be stripped as ungrounded.
    await room.postThreadIdea(ideaInput({ text: "Cap test idea", cycleId: `cycle-cap-${i}` }));
  }
  const capped = await room.getThreadMemory();
  assert.equal(capped.length, 50);
  assert.equal(capped[0].cycleId, "cycle-cap-54");
  assert.ok(capped.every((record) => record.cycleId !== "cycle-cap-0"));
});

test("room: ungrounded post is downgraded to hypothesis with numbers stripped", needs, async () => {
  const { room } = await buildWorld();
  const posted = await room.postThreadIdea(ideaInput({
    kind: "idea",
    text: "This venue made 999 USD on 8 trades",
    grounding: { numbers: ["8"], sources: ["cycle:cycle-1"] }
  }));
  assert.equal(posted.downgraded, true);
  assert.deepEqual(posted.ungroundedNumbers, ["999"]);
  assert.equal(posted.record.kind, "hypothesis");
  assert.doesNotMatch(posted.record.text, /999/);
  assert.match(posted.record.text, /ungrounded numbers removed/);
});

test("room: updateThreadIdea enforces legal transitions and records outcome evidence", needs, async () => {
  const { room } = await buildWorld();
  const { record } = await room.postThreadIdea(ideaInput());
  await assert.rejects(
    () => room.updateThreadIdea({ id: record.id, status: "validated", outcome: { status: "validated", evidence: "x" } }),
    /Illegal thread transition/
  );
  await assert.rejects(
    () => room.updateThreadIdea({ id: "missing", status: "testing" }),
    /not found/
  );
  const testing = await room.updateThreadIdea({ id: record.id, status: "testing" });
  assert.equal(testing.status, "testing");
  const validated = await room.updateThreadIdea({
    id: record.id, status: "validated",
    outcome: { status: "validated", evidence: "3 cycles, more candidates" }
  });
  assert.equal(validated.status, "validated");
  assert.equal(validated.outcome.evidence, "3 cycles, more candidates");
});

test("GET /api/thread-memory requires a wallet session and supports filters", needs, async () => {
  const { env, room } = await buildWorld();
  assert.equal((await callApi(env, "GET", "/api/thread-memory")).status, 401);
  assert.equal((await callApi(env, "GET", "/api/thread-memory", { token: "wrong" })).status, 401);
  const session = await loginAs(env, makeTestWallet());
  const empty = await callApi(env, "GET", "/api/thread-memory", { session });
  assert.equal(empty.status, 200);
  assert.deepEqual(empty.json, { ideas: [] });

  await room.postThreadIdea(ideaInput());
  const all = await callApi(env, "GET", "/api/thread-memory", { session });
  assert.equal(all.json.ideas.length, 1);
  const filtered = await callApi(env, "GET", "/api/thread-memory?status=validated", { session });
  assert.equal(filtered.json.ideas.length, 0);
  const bad = await callApi(env, "GET", "/api/thread-memory?status=bogus", { session });
  assert.equal(bad.status, 400);
});

// --- Guard: a bad history can never enable execution ------------------------

test("guard: a below-min-profit / wrong-contract proposal is rejected regardless of ledger state", needs, async () => {
  // Even the maximum positive ledger signal (factor 1.15 from 100
  // winning dex trades) does not touch validation: the validator
  // takes no ledger input at all.
  const factors = Ledger.ledgerFactors(Ledger.summarizeLedger(winningHistory(100, { realized: 1000 })));
  assert.equal(factors.strategies.dex_arbitrage.factor, 1.15);
  const badProposal = {
    id: "prop-bad-1",
    strategyId: "dex_arbitrage",
    chainId: 8453,
    pair: "WETH/USDC",
    tokenIn: "WETH",
    tokenOut: "USDC",
    tokenInAddress: WETH,
    tokenOutAddress: USDC,
    buyVenue: "uniswap_v3",
    sellVenue: "pancakeswap_v3",
    amountInUsd: 1000,
    grossProfitUsd: 15,
    netProfitUsd: 0, // zero net profit: no profit at all after fees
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
    preparedAt: new Date().toISOString(),
    expiresAt: Date.now() + 60000,
    prepIdempotencyKey: "prep-key-bad-1",
    transaction: { to: SNIPER, data: `0xf888570b${"ab".repeat(64)}`, value: "0", gasLimit: "450000", maxFeePerGas: "100000000", maxPriorityFeePerGas: "10000000", chainId: 8453 }
  };
  const check = Validation.validateStrategyExecutionProposal(badProposal, {
    gates: {
      aave_liquidation: { prepareEnabled: true, executionEnabled: true },
      dex_arbitrage: { prepareEnabled: true, executionEnabled: true },
      morpho_lending: { prepareEnabled: false, executionEnabled: false }
    },
    latestBlock: 1000,
    nowMs: Date.now(),
    seenProposalIds: [],
    seenIdempotencyKeys: [],
    operatorAddress: OPERATOR,
    requireOperatorAuth: false,
    morphoAllowlist: []
  });
  assert.equal(check.eligible, false);
  assert.ok(check.reasons.includes("net_profit_below_floor"), check.reasons.join(","));
  assert.ok(check.reasons.includes("cross_strategy_contract"), check.reasons.join(","));

  // The agent-level path rejects it too (gates off in this env), even
  // with the extreme winning history in the Monitor.
  const { executor, monitor } = await buildWorld();
  monitor.state = { ...monitor.state, strategyHistory: winningHistory(100, { realized: 1000 }) };
  const agentCheck = await executor.validateProposalForExecution(badProposal);
  assert.equal(agentCheck.eligible, false);
});

// --- Manager: ideas flow into decisions -------------------------------------

function strategySnapshot(strategyId, overrides = {}) {
  return {
    strategyId, status: "connected", cycleId: "cycle-3000",
    candidateCount: 2, qualifyingCount: 1,
    topNetProfitUsd: 8, topGrossProfitUsd: 40,
    bestCandidateId: `${strategyId}-best`,
    estimatedNetYieldApy: null, confidence: 1, freshnessMs: 10000,
    lastError: null, riskWarnings: [], updatedAt: new Date().toISOString(),
    ...overrides
  };
}

async function buildDirectorWorld({ ai = undefined, cycleId = "cycle-3000", historyEntries = [] } = {}) {
  const stub = await import("./stub-agents.mjs");
  stub.__resetStubRegistry();
  const bindings = { MonitorAgent: {}, ExecutorAgent: {}, OperationsRoom: {}, ManagerAgent: {} };
  const env = {
    ...bindings,
    LIVE_EXECUTION_ENABLED: "true",
    EXPECTED_EXECUTOR_ADDRESS: SNIPER,
    OPERATOR_ADDRESS: OPERATOR,
    AI_MODEL: "@cf/zai-org/glm-4.7-flash",
    AI_REASONING_MODEL: "@cf/openai/gpt-oss-120b",
    ...(ai !== undefined ? { AI: ai } : {}),
    ASSETS: { fetch: async () => new Response("asset", { status: 200 }) }
  };
  const room = new Agents.OperationsRoom(null, env);
  room.state = structuredClone(room.initialState);
  stub.__stubRegistry.set(bindings.OperationsRoom, room);
  const monitor = new Agents.MonitorAgent(null, env);
  monitor.state = {
    agent: "monitor", status: "connected", chainId: 8453,
    cycleId, latestBlock: 1000, indexedBlock: 999,
    updatedAt: new Date().toISOString(), lastRefreshAt: new Date().toISOString(),
    lastError: null, scanRequestedAt: null,
    counters: {}, candidates: [],
    strategySnapshots: {
      aave_liquidation: strategySnapshot("aave_liquidation"),
      dex_arbitrage: strategySnapshot("dex_arbitrage"),
      morpho_lending: strategySnapshot("morpho_lending", { topNetProfitUsd: 4.11, topGrossProfitUsd: 4.11, estimatedNetYieldApy: 0.005 })
    },
    strategyHistory: historyEntries,
    lastStrategyCycleIds: {},
    lastDiscussionCycleId: null,
    lastCycleFailureReasons: {},
    consecutiveRefreshFailures: 0,
    liveReads: null
  };
  stub.__stubRegistry.set(bindings.MonitorAgent, monitor);
  const executor = new Agents.ExecutorAgent(null, env);
  executor.state = structuredClone(executor.initialState);
  stub.__stubRegistry.set(bindings.ExecutorAgent, executor);
  const manager = new Agents.ManagerAgent(null, env);
  manager.state = structuredClone(manager.initialState);
  stub.__stubRegistry.set(bindings.ManagerAgent, manager);
  return { env, bindings, room, monitor, executor, manager };
}

test("manager: ledger factors move the Director ranking (winning dex history outranks aave)", needs, async () => {
  const { manager } = await buildDirectorWorld({
    historyEntries: winningHistory(3, { realized: 10, estimated: 10 })
  });
  const base = Director.rankStrategies({
    aave_liquidation: strategySnapshot("aave_liquidation"),
    dex_arbitrage: strategySnapshot("dex_arbitrage"),
    morpho_lending: strategySnapshot("morpho_lending", { topNetProfitUsd: 4.11, topGrossProfitUsd: 4.11, estimatedNetYieldApy: 0.005 })
  }, []);
  const baseDex = base.find((entry) => entry.strategyId === "dex_arbitrage").score;
  const result = await manager.decideStrategyPriority();
  assert.equal(result.decided, true);
  // 3 wins, avg realized $10: factor 1 + 0.10 + 0.01 = 1.11.
  assert.equal(result.decision.ledger.factors.dex_arbitrage.factor, 1.11);
  assert.ok(result.decision.scores.dex_arbitrage > baseDex, `${result.decision.scores.dex_arbitrage} vs base ${baseDex}`);
  assert.equal(result.decision.recommendation, "dex_arbitrage");
  const applied = result.decision.ledger.applied.find((item) => item.strategyId === "dex_arbitrage");
  assert.equal(applied.baseScore, baseDex);
  assert.equal(applied.ledgerFactor, 1.11);
  assert.match(applied.ledgerFactorReason, /pair:WETH\/USDC x1\.11/);
  const dimensionReason = Ledger.ledgerFactors(Ledger.summarizeLedger(winningHistory(3, { realized: 10, estimated: 10 }))).dimensions["pair:WETH/USDC"].reason;
  assert.match(dimensionReason, /win rate 100%/);
});

test("manager: an idea posted in one cycle is readable in a later cycle and lands in the AI context as a hypothesis", needs, async () => {
  let captured = null;
  const ai = {
    run: async (_model, request) => {
      captured = request.messages.find((item) => item.role === "user").content;
      return { response: JSON.stringify({ recommendation: "no_action", reason: "Waiting for a clearer signal this cycle.", evidence: [] }) };
    }
  };
  const world = await buildDirectorWorld({ ai });
  const { room, manager, monitor } = world;
  const posted = await room.postThreadIdea(ideaInput({
    agent: "monitor",
    kind: "hypothesis",
    text: "Aerodrome quotes look stale this cycle",
    test: { proves: "fresh quotes next cycle", kills: "quotes stay stale", nextStep: "re-check the quoter" },
    dimension: { strategyId: "dex_arbitrage", venue: "aerodrome" }
  }));
  const first = await manager.decideStrategyPriority();
  assert.equal(first.decided, true);
  assert.ok(first.decision.ledger.ideasConsulted.includes(posted.record.id));
  assert.match(captured, /Aerodrome quotes look stale this cycle/);
  assert.match(captured, /hypothesis/);
  assert.match(captured, /NOT facts/);
  assert.match(captured, /proves "fresh quotes next cycle"/);

  // Later cycle: a new snapshot batch, same idea still readable.
  monitor.state = {
    ...monitor.state,
    cycleId: "cycle-3001",
    strategySnapshots: {
      aave_liquidation: strategySnapshot("aave_liquidation", { cycleId: "cycle-3001" }),
      dex_arbitrage: strategySnapshot("dex_arbitrage", { cycleId: "cycle-3001" }),
      morpho_lending: strategySnapshot("morpho_lending", { cycleId: "cycle-3001", topNetProfitUsd: 4.11, topGrossProfitUsd: 4.11, estimatedNetYieldApy: 0.005 })
    }
  };
  const second = await manager.decideStrategyPriority();
  assert.equal(second.decided, true);
  assert.ok(second.decision.ledger.ideasConsulted.includes(posted.record.id));
  assert.match(captured, /Aerodrome quotes look stale this cycle/);
});

test("manager: validation loop marks a matching idea validated against realized outcomes", needs, async () => {
  const world = await buildDirectorWorld({ cycleId: "cycle-4000" });
  const { room, manager, monitor } = world;
  const posted = await room.postThreadIdea({
    agent: "monitor",
    kind: "hypothesis",
    text: "WETH/USDC arbitrage is profitable right now",
    cycleId: "cycle-4000",
    grounding: { numbers: [], sources: ["cycle:cycle-4000"] },
    test: {
      proves: "Realized profit is positive on WETH/USDC trades",
      kills: "Realized losses on WETH/USDC trades",
      nextStep: "Keep watching the pair"
    },
    dimension: { strategyId: "dex_arbitrage", pair: "WETH/USDC" }
  });
  // Confirmed trades AFTER the idea was posted, matching its dimension.
  const after = new Date(Date.now() + 3600_000).toISOString();
  monitor.state = {
    ...monitor.state,
    strategyHistory: winningHistory(3, { realized: 5, estimated: 5, discoveredAt: after })
  };
  const result = await manager.decideStrategyPriority();
  assert.equal(result.decided, true);
  assert.deepEqual(result.decision.ledger.validated.map((item) => item.id), [posted.record.id]);
  const ideas = await room.getThreadMemory();
  const updated = ideas.find((item) => item.id === posted.record.id);
  assert.equal(updated.status, "validated");
  assert.match(updated.outcome.evidence, /3 realized trades/);
  assert.match(updated.outcome.evidence, /\$15\.00/);
});

test("manager: decideTuning includes a ledger summary in its context", needs, async () => {
  const { manager, monitor } = await buildDirectorWorld({
    historyEntries: winningHistory(3, { realized: 10, estimated: 10 })
  });
  let tuningData = null;
  manager.env.AI = {
    run: async (_model, request) => {
      const content = request.messages.find((item) => item.role === "user").content;
      tuningData = JSON.parse(content.slice(content.indexOf("{")));
      return JSON.stringify({ action: "none" });
    }
  };
  const result = await manager.decideTuning();
  assert.equal(result.decided, false);
  assert.ok(tuningData.performanceLedger, "ledger summary missing from tuning context");
  assert.equal(tuningData.performanceLedger.dex_arbitrage.realizedTrades, 3);
  assert.equal(tuningData.performanceLedger.dex_arbitrage.ledgerFactor, 1.11);
});

// --- Monitor: one deterministic idea per cycle, only on a real pattern ---

function failedCandidate(id, reason) {
  return {
    id, strategyId: "dex_arbitrage", borrower: "0x0000000000000000000000000000000000000001",
    healthFactor: 0.8, debtUsd: 100, collateralUsd: 100, grossProfitUsd: 0, netProfitUsd: 0,
    sourceBlock: 999, debtAsset: USDC, debtSymbol: "USDC",
    collateralAsset: WETH, collateralSymbol: "WETH",
    simulationStatus: "failed", failureReason: reason,
    updatedAt: new Date().toISOString()
  };
}

test("monitor: a repeated failure reason raises at most one grounded hypothesis; no pattern posts nothing", needs, async () => {
  const { monitor, room, env } = await buildWorld();
  // The discussion message is real AI thought: the mock answers from
  // the cycle facts (no AI binding would post nothing at all).
  env.AI = { run: async () => ({ choices: [{ message: { content: "3 candidates failed the simulation stage of 10 borrowers checked." } }] }) };
  const base = {
    chainId: 8453, status: "connected", latestBlock: 1000, indexedBlock: 999,
    updatedAt: new Date().toISOString(),
    counters: { borrowersChecked: 10, simulationPassed: 0, simulationFailed: 3, eModeSkipped: 0 }
  };
  await monitor.postCycleDiscussion({
    ...base, cycleId: "cycle-idea-1",
    candidates: [failedCandidate("f1", "quote_failed"), failedCandidate("f2", "quote_failed"), failedCandidate("f3", "quote_failed")]
  });
  let ideas = await room.getThreadMemory();
  assert.equal(ideas.length, 1);
  assert.equal(ideas[0].agent, "monitor");
  assert.equal(ideas[0].kind, "hypothesis");
  assert.match(ideas[0].text, /3 candidates failed with "quote_failed"/);
  assert.equal(ideas[0].test.proves, 'No candidates fail with "quote_failed" in the next cycle.');
  assert.equal(ideas[0].dimension.strategyId, "dex_arbitrage");
  // The discussion thread has exactly one cycle's exchange (4
  // messages): the idea lives in thread memory, not in the discussion.
  assert.equal((await room.listDiscussion()).messages.length, 4);

  // A second cycle with two different reasons firing still posts at
  // most one idea.
  await monitor.postCycleDiscussion({
    ...base, cycleId: "cycle-idea-2",
    candidates: [
      failedCandidate("g1", "quote_failed"), failedCandidate("g2", "quote_failed"), failedCandidate("g3", "quote_failed"),
      failedCandidate("h1", "gas_estimate_failed"), failedCandidate("h2", "gas_estimate_failed"), failedCandidate("h3", "gas_estimate_failed")
    ]
  });
  ideas = await room.getThreadMemory();
  assert.equal(ideas.length, 2);

  // No pattern: no failures at all posts no idea.
  await monitor.postCycleDiscussion({
    ...base, cycleId: "cycle-idea-3", candidates: [],
    counters: { borrowersChecked: 10, simulationPassed: 0, simulationFailed: 0, eModeSkipped: 0 }
  });
  ideas = await room.getThreadMemory();
  assert.equal(ideas.length, 2);
});

// --- Executor: a repeated simulation revert posts one observation ------

test("executor: the same revert reason repeating for the same route posts one grounded observation", needs, async () => {
  const { env, executor, room } = await buildWorld();
  env.BASE_RPC_URL = "https://rpc.example";
  executor._storeProposal({
    id: "prop-sim-1",
    strategyId: "dex_arbitrage",
    pair: "WETH/USDC",
    netProfitUsd: 5,
    grossProfitUsd: 15,
    cycleId: "cycle-sim",
    transaction: {
      to: EXECUTOR_ADDRESS, data: "0x12345678", value: "0",
      gasLimit: "450000", maxFeePerGas: "100000000", maxPriorityFeePerGas: "10000000", chainId: 8453
    }
  });
  const realFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response(JSON.stringify({
    jsonrpc: "2.0", id: 1,
    error: { code: -32000, message: "execution reverted: Below minimum profit" }
  }), { status: 200, headers: { "content-type": "application/json" } });
  try {
    const first = await executor.simulateProposal("prop-sim-1");
    assert.equal(first.result.passed, false);
    assert.match(first.result.revertReason, /Below minimum profit/);
    assert.equal((await room.getThreadMemory()).length, 0); // first revert: no observation yet

    const second = await executor.simulateProposal("prop-sim-1");
    assert.equal(second.result.passed, false);
    const ideas = await room.getThreadMemory();
    assert.equal(ideas.length, 1);
    assert.equal(ideas[0].agent, "executor");
    assert.equal(ideas[0].kind, "observation");
    assert.match(ideas[0].text, /reverted 2 times with "RPC error: execution reverted: Below minimum profit"/);
    assert.match(ideas[0].text, /WETH\/USDC/);

    // A third identical revert does not post a second observation.
    await executor.simulateProposal("prop-sim-1");
    assert.equal((await room.getThreadMemory()).length, 1);
  } finally {
    globalThis.fetch = realFetch;
  }
});
