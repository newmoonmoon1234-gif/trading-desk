// Scanner-side strategy registry scaffold (Phase 1).
//
// Mirrors the Worker registry in src/domain/strategies.js for the
// scanner process. Same three strategies, same ten-method interface,
// same failure isolation (a throwing strategy is recorded against that
// strategy; the others keep running). The scanner registry is
// intentionally dependency-free (no Worker risk.js import): the Aave
// adapter delegates to the existing scanner modules (index.mjs
// discovery, prepare.mjs preparation) the same way the Worker adapter
// delegates to risk.js.
//
// Morpho discovery is real (scanner/morpho.mjs, Phase 3), wired into
// the registry in Phase 4/5. Dex discovery is real (Phase 2).
// Scaffold strategies return honest "not_implemented" states — never
// fake opportunities.
import { createMorphoLendingStrategy } from "./morpho.mjs";
import {
  LEDGER_FACTOR_MAX,
  LEDGER_FACTOR_MIN,
  entryDimensionKeys,
  ledgerFactors,
  summarizeLedger
} from "./performance-ledger.mjs";
export const STRATEGY_IDS = Object.freeze([
  "aave_liquidation",
  "dex_arbitrage",
  "morpho_lending"
]);

export const STRATEGY_INTERFACE_METHODS = Object.freeze([
  "discoverOpportunities",
  "evaluateOpportunity",
  "estimateCosts",
  "calculateNetProfit",
  "assessRisk",
  "prepareExecution",
  "simulateExecution",
  "execute",
  "reconcileExecution",
  "getStrategyStatus"
]);

export const STRATEGY_PHASE = Object.freeze({
  aave_liquidation: 0,
  dex_arbitrage: 2,
  morpho_lending: 3
});

/**
 * Scanner-side ranking with the performance ledger (same bounded
 * math as the Worker Director: factors clamped to
 * [LEDGER_FACTOR_MIN, LEDGER_FACTOR_MAX] = [0.85, 1.15], a
 * dimension with fewer than 3 realized trades gets 1.0).
 *
 * Each opportunity's factor is the mean of the ledger factors for
 * its own dimensions (pair, venue legs, route); an opportunity with
 * no dimension signal gets 1.0. The result carries
 * `performanceFactor` and `adjustedNetProfitUsd` (net * factor) and
 * is sorted by adjusted net desc. This ONLY reorders opportunities
 * for the scanner's own ranking — eligibility floors, caps, gates,
 * and allowlists are untouched (evaluateOpportunity still decides
 * eligibility on the raw figures), so a bad history can never
 * qualify a below-floor trade or enable an execution.
 */
export function applyPerformanceFactors(opportunities, historyEntries = [], lessonDeltas = {}) {
  const list = Array.isArray(opportunities) ? opportunities : [];
  const summary = summarizeLedger(historyEntries);
  const factors = ledgerFactors(summary, lessonDeltas);
  const ranked = list.map((opportunity) => {
    const keys = entryDimensionKeys({
      ...opportunity,
      venue: opportunity.buyVenue || opportunity.sellVenue || opportunity.venue,
      route: opportunity.buyVenue && opportunity.sellVenue
        ? `${opportunity.buyVenue}>${opportunity.sellVenue}:${opportunity.pair || ""}`
        : opportunity.route
    });
    const applicable = keys
      .map((key) => factors.dimensions[key])
      .filter((dim) => dim && dim.tradeCount >= 3);
    const factor = applicable.length > 0
      ? Math.min(LEDGER_FACTOR_MAX, Math.max(LEDGER_FACTOR_MIN, applicable.reduce((sum, dim) => sum + dim.factor, 0) / applicable.length))
      : 1.0;
    const net = Number(opportunity?.netProfitUsd);
    return {
      ...opportunity,
      performanceFactor: factor,
      adjustedNetProfitUsd: Number.isFinite(net) ? Math.round(net * factor * 100) / 100 : null
    };
  });
  ranked.sort((a, b) => {
    const aNet = a.adjustedNetProfitUsd ?? -Infinity;
    const bNet = b.adjustedNetProfitUsd ?? -Infinity;
    if (bNet !== aNet) return bNet - aNet;
    const aRaw = Number(a.netProfitUsd ?? -Infinity);
    const bRaw = Number(b.netProfitUsd ?? -Infinity);
    if (bRaw !== aRaw) return bRaw - aRaw;
    return String(a.id || "") < String(b.id || "") ? -1 : 1;
  });
  return ranked;
}

export function notImplemented(strategyId, method) {
  return {
    strategyId,
    method,
    status: "not_implemented",
    implemented: false,
    reason: `${strategyId}: ${method} is not implemented yet (real implementation lands in Phase ${STRATEGY_PHASE[strategyId] ?? "?"}).`,
    opportunities: []
  };
}

export function validateStrategyModule(definition) {
  if (!definition || typeof definition !== "object") throw new Error("Strategy definition must be an object");
  const strategyId = String(definition.strategyId || "");
  if (!strategyId) throw new Error("Strategy definition must have a strategyId");
  if (!STRATEGY_IDS.includes(strategyId)) throw new Error(`Unknown strategyId "${strategyId}"`);
  const missing = STRATEGY_INTERFACE_METHODS.filter(
    (method) => typeof definition[method] !== "function"
  );
  if (missing.length > 0) {
    throw new Error(`Strategy "${strategyId}" is missing interface methods: ${missing.join(", ")}`);
  }
  return true;
}

export function createStubStrategy(strategyId, description) {
  if (!STRATEGY_IDS.includes(strategyId)) throw new Error(`Unknown strategyId "${strategyId}"`);
  const definition = { strategyId, description: String(description || "") };
  for (const method of STRATEGY_INTERFACE_METHODS) {
    if (method === "getStrategyStatus") continue;
    definition[method] = () => notImplemented(strategyId, method);
  }
  definition.getStrategyStatus = (state = {}) => ({
    strategyId,
    description: definition.description,
    status: "not_implemented",
    implemented: false,
    enabled: state.enabled === true,
    prepareEnabled: false,
    executionEnabled: false,
    opportunityCount: Array.isArray(state.opportunities) ? state.opportunities.length : 0,
    errorCount: Array.isArray(state.errors) ? state.errors.length : 0,
    performanceEntries: Array.isArray(state.performance) ? state.performance.length : 0
  });
  return definition;
}

/**
 * Aave liquidation adapter (scanner side). Discovery, preparation and
 * execution live in index.mjs / prepare.mjs / adapter.mjs; this adapter
 * only exposes them through the common interface and stamps
 * strategyId on opportunity records.
 */
export function createAaveLiquidationStrategy() {
  const strategyId = "aave_liquidation";
  // Shared helper (not a method): registry.invoke() calls methods
  // unbound, so methods must not rely on `this`.
  const evaluate = (opportunity) => {
    const reasons = [];
    if (!opportunity || typeof opportunity !== "object") reasons.push("opportunity_missing");
    if (Number(opportunity?.healthFactor) >= 1 || Number(opportunity?.healthFactor) <= 0) reasons.push("borrower_not_liquidatable");
    if (Number(opportunity?.grossProfitUsd) < 25) reasons.push("gross_profit_below_floor");
    if (Number(opportunity?.netProfitUsd) < 1) reasons.push("net_profit_below_floor");
    return { strategyId, eligible: reasons.length === 0, reasons };
  };
  return {
    strategyId,
    description: "Aave V3 liquidation on Base (existing scanner flow: index.mjs discovery, prepare.mjs preparation).",
    discoverOpportunities(input = {}) {
      const candidates = input?.candidates;
      if (!Array.isArray(candidates)) {
        return {
          strategyId,
          status: "delegated",
          implemented: true,
          reason: "Discovery lives in scanner/index.mjs; pass that cycle's candidates to map them to opportunities.",
          opportunities: []
        };
      }
      return {
        strategyId,
        status: "ok",
        implemented: true,
        opportunities: candidates.map((candidate) => ({
          strategyId,
          id: String(candidate.id || candidate.borrower || ""),
          borrower: String(candidate.borrower || "").toLowerCase(),
          healthFactor: Number(candidate.healthFactor),
          grossProfitUsd: Number(candidate.grossProfitUsd ?? 0),
          netProfitUsd: Number(candidate.netProfitUsd ?? 0),
          discoveredAt: new Date().toISOString()
        }))
      };
    },
    evaluateOpportunity(opportunity) {
      return evaluate(opportunity);
    },
    estimateCosts(opportunity) {
      const feeEth = opportunity?.feeEth;
      if (!feeEth || typeof feeEth !== "object") {
        return { strategyId, status: "insufficient_data", implemented: true, reason: "No fee breakdown on the opportunity yet; costs are estimated by prepare.mjs at preparation time.", feeEth: null };
      }
      return { strategyId, status: "ok", implemented: true, feeEth };
    },
    calculateNetProfit(opportunity) {
      const net = Number(opportunity?.netProfitUsd);
      if (!Number.isFinite(net)) {
        return { strategyId, status: "insufficient_data", implemented: true, reason: "No net profit figure on the opportunity yet.", netProfitUsd: null };
      }
      return { strategyId, status: "ok", implemented: true, netProfitUsd: net, grossProfitUsd: Number(opportunity?.grossProfitUsd ?? 0) };
    },
    assessRisk(opportunity) {
      const result = evaluate(opportunity);
      return { strategyId, status: result.eligible ? "ok" : "blocked", implemented: true, eligible: result.eligible, reasons: result.reasons };
    },
    prepareExecution() {
      return { strategyId, status: "delegated", implemented: true, reason: "Preparation lives in scanner/prepare.mjs (buildProposal)." };
    },
    simulateExecution() {
      return { strategyId, status: "delegated", implemented: true, reason: "Exact simulation lives in scanner/prepare.mjs (eth_call)." };
    },
    execute() {
      return { strategyId, status: "requires_operator_approval", implemented: true, reason: "Execution requires the operator approval phrase plus a per-transaction wallet signature, or the gated auto-mode path; the registry never executes on its own." };
    },
    reconcileExecution() {
      return { strategyId, status: "delegated", implemented: true, reason: "Receipt reconciliation lives in the Worker ExecutorAgent (validateReceipt); the scanner reports outcomes via adapter.mjs." };
    },
    getStrategyStatus(state = {}) {
      return {
        strategyId,
        description: "Aave V3 liquidation on Base (existing scanner flow).",
        status: "active",
        implemented: true,
        enabled: state.enabled === true,
        prepareEnabled: state.prepareEnabled === true,
        executionEnabled: state.executionEnabled === true,
        opportunityCount: Array.isArray(state.opportunities) ? state.opportunities.length : 0,
        errorCount: Array.isArray(state.errors) ? state.errors.length : 0,
        performanceEntries: Array.isArray(state.performance) ? state.performance.length : 0
      };
    }
  };
}

/**
 * DEX arbitrage strategy (Phase 2 — implemented, scanner side).
 *
 * Discovery lives in scanner/arbitrage.mjs (live quoter eth_calls);
 * this adapter maps a cycle's dex_arbitrage candidates to opportunity
 * records and evaluates them against the dex policy. The checks here
 * deliberately mirror scanner/arbitrage.mjs evaluateArbitrageCandidate
 * and src/domain/risk.js validateArbitrageCandidate (same floors,
 * same staleness rule, same 5 bps premium math) — this module stays
 * dependency-free (no ethers, no Worker imports) by restating those
 * small pure rules instead of importing them.
 * Preparation and execution stay BLOCKED: the gates are false and
 * the arb executor contract does not exist until Phase 6.
 */
export function createDexArbitrageStrategy() {
  const strategyId = "dex_arbitrage";
  const policy = {
    minGrossProfitUsd: 10,
    minNetProfitUsd: 2,
    maxTradeUsd: 5000,
    maxSlippageBps: 50,
    maxQuoteAgeBlocks: 1,
    premiumBps: 5
  };
  const evaluate = (opportunity, latestBlock) => {
    const reasons = [];
    if (!opportunity || typeof opportunity !== "object") return { strategyId, eligible: false, reasons: ["candidate_missing"] };
    if (String(opportunity.strategyId || "") !== "dex_arbitrage") reasons.push("wrong_strategy_id");
    if (!Number.isFinite(Number(opportunity.grossProfitUsd)) || Number(opportunity.grossProfitUsd) < policy.minGrossProfitUsd) reasons.push("gross_profit_below_floor");
    if (!Number.isFinite(Number(opportunity.netProfitUsd)) || Number(opportunity.netProfitUsd) < policy.minNetProfitUsd) reasons.push("net_profit_below_floor");
    if (!Number.isFinite(Number(opportunity.amountInUsd)) || Number(opportunity.amountInUsd) <= 0) reasons.push("trade_amount_missing_or_not_positive");
    else if (Number(opportunity.amountInUsd) > policy.maxTradeUsd) reasons.push("trade_above_max_trade_usd");
    if (Number(opportunity.slippageBps) > policy.maxSlippageBps) reasons.push("slippage_above_cap");
    if (opportunity.simulationStatus !== "passed") reasons.push("simulation_not_passed");
    const sourceBlock = Number(opportunity.sourceBlock ?? opportunity.quoteBlock);
    const latest = Number(latestBlock);
    if (!Number.isSafeInteger(sourceBlock) || sourceBlock < 1) reasons.push("source_block_invalid");
    else if (Number.isSafeInteger(latest)) {
      if (sourceBlock > latest) reasons.push("candidate_from_future_block");
      else if (latest - sourceBlock > policy.maxQuoteAgeBlocks) reasons.push("candidate_data_stale");
    }
    try {
      const amount = BigInt(opportunity.flashloanAmount ?? 0);
      const premium = BigInt(opportunity.flashloanPremiumWei ?? opportunity.premium ?? 0);
      if (amount <= 0n) reasons.push("flashloan_amount_missing_or_not_positive");
      const expected = (amount * BigInt(policy.premiumBps)) / 10000n;
      const diff = premium >= expected ? premium - expected : expected - premium;
      if (diff > 1n) reasons.push("flashloan_premium_mismatch");
    } catch {
      reasons.push("flashloan_amount_invalid");
    }
    return { strategyId, eligible: reasons.length === 0, reasons };
  };
  return {
    strategyId,
    description: "DEX arbitrage on Base (live discovery in scanner/arbitrage.mjs across Uniswap V3, PancakeSwap V3, Aerodrome; flash-loan funded, Aave 5 bps premium).",
    discoverOpportunities(input = {}) {
      const candidates = input?.candidates;
      if (!Array.isArray(candidates)) {
        return {
          strategyId,
          status: "delegated",
          implemented: true,
          reason: "Discovery lives in scanner/arbitrage.mjs; pass that cycle's dex_arbitrage candidates to map them to opportunities.",
          opportunities: []
        };
      }
      return {
        strategyId,
        status: "ok",
        implemented: true,
        opportunities: applyPerformanceFactors(
          candidates
            .filter((c) => String(c?.strategyId || "") === strategyId)
            .map((candidate) => ({
              strategyId,
              id: String(candidate.id || ""),
              pair: String(candidate.pair || ""),
              direction: String(candidate.direction || ""),
              buyVenue: String(candidate.buyVenue || ""),
              sellVenue: String(candidate.sellVenue || ""),
              tokenIn: String(candidate.tokenIn || ""),
              tokenOut: String(candidate.tokenOut || ""),
              amountIn: String(candidate.amountIn || candidate.flashloanAmount || ""),
              amountInUsd: Number(candidate.amountInUsd ?? 0),
              grossProfitUsd: Number(candidate.grossProfitUsd ?? 0),
              netProfitUsd: Number(candidate.netProfitUsd ?? 0),
              gasUsd: Number(candidate.gasUsd ?? 0),
              flashloanAmount: String(candidate.flashloanAmount || ""),
              flashloanPremiumWei: String(candidate.flashloanPremiumWei ?? candidate.premium ?? ""),
              minRepayWei: String(candidate.minRepayWei ?? candidate.minRepay ?? ""),
              slippageBps: Number(candidate.slippageBps ?? 0),
              simulationStatus: String(candidate.simulationStatus || "not_run"),
              sourceBlock: Number(candidate.sourceBlock),
              quoteBlock: Number(candidate.quoteBlock ?? candidate.sourceBlock),
              discoveredAt: new Date().toISOString()
            })),
          Array.isArray(input?.performanceHistory) ? input.performanceHistory : [],
          input?.lessonDeltas && typeof input.lessonDeltas === "object" ? input.lessonDeltas : {}
        )
      };
    },
    evaluateOpportunity(opportunity, latestBlock) {
      return evaluate(opportunity, latestBlock);
    },
    estimateCosts(opportunity) {
      if (!opportunity || typeof opportunity !== "object") {
        return { strategyId, status: "insufficient_data", implemented: true, reason: "No opportunity to cost.", feeEth: null };
      }
      return {
        strategyId,
        status: "ok",
        implemented: true,
        feeEth: { gasEth: Number(opportunity.gasEth ?? 0), aggregate: Number(opportunity.gasEth ?? 0) },
        gasUsd: Number(opportunity.gasUsd ?? 0),
        flashloanPremiumUsd: Number(opportunity.flashloanPremiumUsd ?? 0),
        slippageAllowanceUsd: Number(opportunity.slippageAllowanceUsd ?? 0),
        estimatedDexFeeUsd: opportunity.estimatedDexFeeUsd ?? null
      };
    },
    calculateNetProfit(opportunity) {
      const net = Number(opportunity?.netProfitUsd);
      if (!Number.isFinite(net)) {
        return { strategyId, status: "insufficient_data", implemented: true, reason: "No net profit figure on the opportunity yet.", netProfitUsd: null };
      }
      return { strategyId, status: "ok", implemented: true, netProfitUsd: net, grossProfitUsd: Number(opportunity?.grossProfitUsd ?? 0) };
    },
    assessRisk(opportunity, latestBlock) {
      const result = evaluate(opportunity, latestBlock);
      return { strategyId, status: result.eligible ? "ok" : "blocked", implemented: true, eligible: result.eligible, reasons: result.reasons };
    },
    prepareExecution() {
      return { strategyId, status: "blocked", implemented: true, reason: "Preparation is disabled: DEX_ARBITRAGE_PREPARE_ENABLED is false and the arb executor contract does not exist until Phase 6. Discovery only — no proposal is ever prepared." };
    },
    simulateExecution(input = {}) {
      const simulation = input?.simulation || input?.candidate?.simulation || null;
      if (simulation && typeof simulation === "object") {
        return { strategyId, status: simulation.passed ? "passed" : "failed", implemented: true, simulation };
      }
      return { strategyId, status: "delegated", implemented: true, reason: "Simulation lives in scanner/arbitrage.mjs (both legs re-quoted fresh); the full atomic executor simulation waits for the Phase 6 contract." };
    },
    execute() {
      return { strategyId, status: "blocked", implemented: true, reason: "Execution is disabled: DEX_ARBITRAGE_EXECUTION_ENABLED is false and the arb executor contract does not exist until Phase 6. The registry never executes on its own." };
    },
    reconcileExecution() {
      return { strategyId, status: "not_implemented", implemented: false, reason: "No arbitrage receipt shape exists yet — reconciliation waits for the Phase 6 executor and its execution event." };
    },
    getStrategyStatus(state = {}) {
      return {
        strategyId,
        description: "DEX arbitrage on Base (live discovery; preparation and execution disabled).",
        status: "active",
        implemented: true,
        enabled: state.enabled === true,
        prepareEnabled: state.prepareEnabled === true,
        executionEnabled: state.executionEnabled === true,
        opportunityCount: Array.isArray(state.opportunities) ? state.opportunities.length : 0,
        errorCount: Array.isArray(state.errors) ? state.errors.length : 0,
        performanceEntries: Array.isArray(state.performance) ? state.performance.length : 0
      };
    }
  };
}

export function getExecutionGates(env = {}) {
  const flag = (value) => String(value ?? "").toLowerCase() === "true";
  return {
    aave_liquidation: {
      prepareEnabled: flag(env.PREPARE_ENABLED),
      executionEnabled: flag(env.LIVE_EXECUTION_ENABLED)
    },
    dex_arbitrage: {
      prepareEnabled: flag(env.DEX_ARBITRAGE_PREPARE_ENABLED),
      executionEnabled: flag(env.DEX_ARBITRAGE_EXECUTION_ENABLED)
    },
    morpho_lending: {
      prepareEnabled: flag(env.MORPHO_PREPARE_ENABLED),
      executionEnabled: flag(env.MORPHO_EXECUTION_ENABLED)
    }
  };
}

export function createStrategyRegistry(options = {}) {
  const gates = options.gates || getExecutionGates(options.env || process.env);
  const records = new Map();

  function newRecord(definition) {
    const strategyId = definition.strategyId;
    return {
      definition,
      enabled: strategyId === "aave_liquidation",
      config: {},
      prepareEnabled: Boolean(gates[strategyId]?.prepareEnabled),
      executionEnabled: Boolean(gates[strategyId]?.executionEnabled),
      opportunities: [],
      performance: [],
      errors: []
    };
  }

  const registry = {
    register(definition) {
      validateStrategyModule(definition);
      if (records.has(definition.strategyId)) throw new Error(`Strategy "${definition.strategyId}" is already registered`);
      records.set(definition.strategyId, newRecord(definition));
      return definition.strategyId;
    },
    has(strategyId) { return records.has(strategyId); },
    get(strategyId) {
      const record = records.get(strategyId);
      return record ? record.definition : null;
    },
    listIds() { return [...records.keys()]; },
    enable(strategyId) {
      const record = records.get(strategyId);
      if (!record) throw new Error(`Unknown strategy "${strategyId}"`);
      record.enabled = true;
      return true;
    },
    disable(strategyId) {
      const record = records.get(strategyId);
      if (!record) throw new Error(`Unknown strategy "${strategyId}"`);
      record.enabled = false;
      return true;
    },
    isEnabled(strategyId) { return records.get(strategyId)?.enabled === true; },
    setConfig(strategyId, config) {
      const record = records.get(strategyId);
      if (!record) throw new Error(`Unknown strategy "${strategyId}"`);
      if (!config || typeof config !== "object") throw new Error("Strategy config must be an object");
      record.config = { ...record.config, ...config };
      return record.config;
    },
    getConfig(strategyId) { return { ...(records.get(strategyId)?.config || {}) }; },
    getExecutionGates(strategyId) {
      const record = records.get(strategyId);
      if (!record) return null;
      return { prepareEnabled: record.prepareEnabled, executionEnabled: record.executionEnabled };
    },
    recordOpportunity(strategyId, opportunity) {
      const record = records.get(strategyId);
      if (!record) throw new Error(`Unknown strategy "${strategyId}"`);
      const entry = { strategyId, ...(opportunity || {}), recordedAt: new Date().toISOString() };
      record.opportunities = [entry, ...record.opportunities].slice(0, 250);
      return entry;
    },
    getOpportunities(strategyId) { return [...(records.get(strategyId)?.opportunities || [])]; },
    recordPerformance(strategyId, entry) {
      const record = records.get(strategyId);
      if (!record) throw new Error(`Unknown strategy "${strategyId}"`);
      const row = { strategyId, ...(entry || {}), recordedAt: new Date().toISOString() };
      record.performance = [row, ...record.performance].slice(0, 250);
      return row;
    },
    getPerformance(strategyId) { return [...(records.get(strategyId)?.performance || [])]; },
    recordError(strategyId, error) {
      const record = records.get(strategyId);
      if (!record) throw new Error(`Unknown strategy "${strategyId}"`);
      const entry = { strategyId, message: String(error?.message || error || "Unknown error").slice(0, 400), at: new Date().toISOString() };
      record.errors = [entry, ...record.errors].slice(0, 100);
      return entry;
    },
    getErrors(strategyId) { return [...(records.get(strategyId)?.errors || [])]; },
    getStrategyStatus(strategyId) {
      const record = records.get(strategyId);
      if (!record) throw new Error(`Unknown strategy "${strategyId}"`);
      return record.definition.getStrategyStatus({
        enabled: record.enabled,
        prepareEnabled: record.prepareEnabled,
        executionEnabled: record.executionEnabled,
        opportunities: record.opportunities,
        performance: record.performance,
        errors: record.errors
      });
    },
    getAllStatuses() {
      return STRATEGY_IDS.filter((id) => records.has(id)).map((id) => registry.getStrategyStatus(id));
    },
    async invoke(strategyId, method, ...args) {
      const record = records.get(strategyId);
      if (!record) return { strategyId, method, status: "error", implemented: false, reason: `Unknown strategy "${strategyId}"` };
      if (typeof record.definition[method] !== "function") {
        return { strategyId, method, status: "error", implemented: false, reason: `Strategy "${strategyId}" does not implement "${method}"` };
      }
      try {
        const result = await record.definition[method](...args);
        return result && typeof result === "object" ? result : { strategyId, method, status: "ok", value: result };
      } catch (error) {
        registry.recordError(strategyId, error);
        return { strategyId, method, status: "error", implemented: false, error: String(error?.message || error).slice(0, 400) };
      }
    },
    async invokeAll(method, ...args) {
      const results = {};
      for (const strategyId of registry.listIds()) {
        if (!registry.isEnabled(strategyId)) {
          results[strategyId] = { strategyId, method, status: "disabled", implemented: false, reason: `Strategy "${strategyId}" is disabled.` };
          continue;
        }
        results[strategyId] = await registry.invoke(strategyId, method, ...args);
      }
      return results;
    }
  };
  return registry;
}

export function createDefaultRegistry(options = {}) {
  // Gates are computed once and shared: the registry's per-strategy
  // gate records and the Morpho factory's own gate checks read the
  // same values, so a gate cannot be on in one place and off in the
  // other. New strategies start DISABLED (scanner .env).
  const gates = options.gates || getExecutionGates(options.env || process.env);
  const registry = createStrategyRegistry({ ...options, gates });
  registry.register(createAaveLiquidationStrategy());
  registry.register(createDexArbitrageStrategy());
  registry.register(createMorphoLendingStrategy(options.morphoConfig || {}, { ...(options.morphoDeps || {}), gates: gates.morpho_lending }));
  // Dex discovery is live in Phase 2 and Morpho discovery is wired in
  // Phase 4/5, so both are enabled — but their prepare/execution
  // gates are false, so enabling them can never cause a preparation
  // or an execution.
  registry.enable("dex_arbitrage");
  registry.enable("morpho_lending");
  return registry;
}
