// Multi-strategy framework (Phase 1).
//
// A strategy registry so additional strategies can be added without
// rewriting the application. Three strategies are registered:
//   - aave_liquidation: the EXISTING Aave liquidation flow. This module
//     does not replace it; the adapter delegates to the existing code
//     paths (src/domain/risk.js validators, scanner/index.mjs discovery,
//     scanner/prepare.mjs preparation). Discovery/preparation/execution
//     themselves still live there.
//   - dex_arbitrage: scaffold only (real discovery lands in Phase 2).
//   - morpho_lending: real Morpho Blue discovery + evaluation
//     (src/domain/morpho.js, Phase 3), wired into the registry in
//     Phase 4/5. Execution stays disabled until Phase 7.
//
// Scaffold strategies return honest "not_implemented" states from every
// interface method — they never fabricate opportunities, profits, or
// executions.
//
// Each strategy has INDEPENDENT configuration, risk limits, execution
// permissions, opportunity records, performance history, error reporting
// and enable/disable state. The registry isolates failures per strategy:
// a throwing strategy is recorded against that strategy and the other
// strategies keep running; invoke/invokeAll never throw across strategies.
import {
  DEFAULT_RISK_POLICY,
  STRATEGY_RISK_POLICIES,
  evaluateCandidate,
  validateArbitrageCandidate,
  validateReceipt
} from "./risk.js";
import { createMorphoLendingStrategy } from "./morpho.js";

export const STRATEGY_IDS = Object.freeze([
  "aave_liquidation",
  "dex_arbitrage",
  "morpho_lending"
]);

// Every strategy module must implement these ten methods (functions).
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

/**
 * Validate that a strategy definition conforms to the common interface.
 * THROWS listing every missing method, so a non-conforming strategy can
 * never be registered silently.
 */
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

function stubMethod(strategyId, method) {
  return () => notImplemented(strategyId, method);
}

/**
 * Scaffold strategy (dex_arbitrage / morpho_lending in Phase 1): every
 * interface method returns an honest "not_implemented" state. The only
 * exception is getStrategyStatus, which reports the real registry state
 * (enabled flag, gates, counts) so the dashboard can show the strategy
 * as registered-but-not-implemented rather than absent.
 */
export function createStubStrategy(strategyId, description) {
  if (!STRATEGY_IDS.includes(strategyId)) throw new Error(`Unknown strategyId "${strategyId}"`);
  const definition = { strategyId, description: String(description || "") };
  for (const method of STRATEGY_INTERFACE_METHODS) {
    if (method === "getStrategyStatus") continue;
    definition[method] = stubMethod(strategyId, method);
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
 * Aave liquidation adapter. Wraps — never replaces — the existing
 * infrastructure:
 *   discoverOpportunities: maps a Monitor snapshot's candidates to
 *     opportunity records (strategyId stamped). With no snapshot it
 *     reports "delegated": discovery lives in scanner/index.mjs and
 *     MonitorAgent.ingestSnapshot, not here.
 *   evaluateOpportunity / assessRisk: evaluateCandidate in risk.js.
 *   reconcileExecution: validateReceipt in risk.js.
 *   prepareExecution / simulateExecution / execute: these live in
 *     scanner/prepare.mjs + the ExecutorAgent approval flow; the
 *     adapter reports that honestly instead of pretending to do them.
 */
export function createAaveLiquidationStrategy(policy = DEFAULT_RISK_POLICY) {
  const strategyId = "aave_liquidation";
  return {
    strategyId,
    description: "Aave V3 liquidation on Base (existing flow: scanner discovery, Worker validation, wallet approval, receipt verification).",
    discoverOpportunities(input = {}) {
      const snapshot = input?.snapshot || null;
      if (!snapshot || !Array.isArray(snapshot.candidates)) {
        return {
          strategyId,
          status: "delegated",
          implemented: true,
          reason: "Discovery lives in scanner/index.mjs and MonitorAgent.ingestSnapshot; pass a monitor snapshot to map its candidates to opportunities.",
          opportunities: []
        };
      }
      const opportunities = snapshot.candidates.map((candidate) => ({
        strategyId,
        id: String(candidate.id || candidate.borrower || ""),
        borrower: String(candidate.borrower || "").toLowerCase(),
        cycleId: String(snapshot.cycleId || ""),
        healthFactor: Number(candidate.healthFactor),
        debtUsd: Number(candidate.debtUsd ?? 0),
        collateralUsd: Number(candidate.collateralUsd ?? 0),
        grossProfitUsd: Number(candidate.grossProfitUsd ?? 0),
        netProfitUsd: Number(candidate.netProfitUsd ?? 0),
        sourceBlock: Number(candidate.sourceBlock),
        simulationStatus: String(candidate.simulationStatus || "not_run"),
        discoveredAt: new Date().toISOString()
      }));
      return { strategyId, status: "ok", implemented: true, opportunities };
    },
    evaluateOpportunity(opportunity, snapshot) {
      const result = evaluateCandidate(opportunity, snapshot, policy);
      return { strategyId, ...result };
    },
    estimateCosts(opportunity) {
      const feeEth = opportunity?.feeEth;
      if (!feeEth || typeof feeEth !== "object") {
        return {
          strategyId,
          status: "insufficient_data",
          implemented: true,
          reason: "No fee breakdown on the opportunity yet; costs are estimated by scanner/prepare.mjs at preparation time.",
          feeEth: null
        };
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
    assessRisk(opportunity, snapshot) {
      const result = evaluateCandidate(opportunity, snapshot, policy);
      return { strategyId, status: result.eligible ? "ok" : "blocked", implemented: true, eligible: result.eligible, reasons: result.reasons };
    },
    prepareExecution() {
      return {
        strategyId,
        status: "delegated",
        implemented: true,
        reason: "Preparation lives in scanner/prepare.mjs (buildProposal) and ExecutorAgent.createProposalFromPreparation; the Worker never prepares a liquidation itself."
      };
    },
    simulateExecution() {
      return {
        strategyId,
        status: "delegated",
        implemented: true,
        reason: "Exact simulation lives in scanner/prepare.mjs (eth_call) and is re-validated by ExecutorAgent; the Worker never simulates a liquidation itself."
      };
    },
    execute() {
      return {
        strategyId,
        status: "requires_operator_approval",
        implemented: true,
        reason: "Execution requires the operator approval phrase plus a per-transaction browser-wallet signature (manual mode) or the gated auto-mode path in ExecutorAgent; the registry never executes on its own."
      };
    },
    reconcileExecution(receipt, tx, proposal) {
      const result = validateReceipt(receipt, tx, proposal);
      return { strategyId, ...result };
    },
    getStrategyStatus(state = {}) {
      return {
        strategyId,
        description: "Aave V3 liquidation on Base (existing flow).",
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
 * DEX arbitrage strategy (Phase 2 — implemented).
 *
 * Discovery lives in scanner/arbitrage.mjs (live quoter eth_calls);
 * this adapter maps a Monitor snapshot's dex_arbitrage candidates to
 * opportunity records and evaluates them against the dex_arbitrage
 * risk policy (validateArbitrageCandidate in risk.js). Preparation
 * and execution stay BLOCKED: DEX_ARBITRAGE_PREPARE_ENABLED and
 * DEX_ARBITRAGE_EXECUTION_ENABLED are false. The arb executor
 * contract is DEPLOYED (0xd98c528da54284c47c5df4b23879c9516b1945aa,
 * 2026-11-29) and recorded in src/domain/execution-validation.js —
 * the gates, not deployment, are now the blocker, and they flip only
 * after route registration + simulation against the deployed address.
 */
export function createDexArbitrageStrategy(policy = STRATEGY_RISK_POLICIES.dex_arbitrage, options = {}) {
  const strategyId = "dex_arbitrage";
  // Open mode (operator opt-in, ARB_ALLOW_ANY_PAIR env var): any
  // pair of two different verified tokens may be evaluated, not just
  // ARB_PAIRS. Token/router/loan-cap/min-profit checks are unchanged
  // (risk.js isValidArbPair + execution-validation.js).
  const allowAnyPair = options.allowAnyPair === true;
  return {
    strategyId,
    description: "DEX arbitrage on Base (live discovery in scanner/arbitrage.mjs across Uniswap V3, PancakeSwap V3, Aerodrome; flash-loan funded, Aave 5 bps premium).",
    discoverOpportunities(input = {}) {
      const snapshot = input?.snapshot || null;
      if (!snapshot || !Array.isArray(snapshot.candidates)) {
        return {
          strategyId,
          status: "delegated",
          implemented: true,
          reason: "Discovery lives in scanner/arbitrage.mjs; pass a monitor snapshot to map its dex_arbitrage candidates to opportunities.",
          opportunities: []
        };
      }
      const opportunities = snapshot.candidates
        .filter((candidate) => String(candidate.strategyId || "") === strategyId)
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
        }));
      return { strategyId, status: "ok", implemented: true, opportunities };
    },
    evaluateOpportunity(opportunity, snapshot) {
      const result = validateArbitrageCandidate(opportunity, snapshot, policy, { allowAnyPair });
      return { strategyId, ...result };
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
    assessRisk(opportunity, snapshot) {
      const result = validateArbitrageCandidate(opportunity, snapshot, policy, { allowAnyPair });
      return { strategyId, status: result.eligible ? "ok" : "blocked", implemented: true, eligible: result.eligible, reasons: result.reasons };
    },
    prepareExecution() {
      return {
        strategyId,
        status: "blocked",
        implemented: true,
        reason: "Preparation is disabled: DEX_ARBITRAGE_PREPARE_ENABLED is false. The arb executor is deployed (0xd98c528da54284c47c5df4b23879c9516b1945aa) and recorded, but preparation stays off until the operator enables the gate after route registration and simulation. Discovery only — no proposal is ever prepared."
      };
    },
    simulateExecution(input = {}) {
      const simulation = input?.simulation || input?.candidate?.simulation || null;
      if (simulation && typeof simulation === "object") {
        return { strategyId, status: simulation.passed ? "passed" : "failed", implemented: true, simulation };
      }
      return {
        strategyId,
        status: "delegated",
        implemented: true,
        reason: "Simulation lives in scanner/arbitrage.mjs (both legs re-quoted fresh, plus executor-calldata eth_call simulation against the deployed executor at 0xd98c528da54284c47c5df4b23879c9516b1945aa once its routes are owner-registered); the Worker never simulates an arbitrage itself."
      };
    },
    execute() {
      return {
        strategyId,
        status: "blocked",
        implemented: true,
        reason: "Execution is disabled: DEX_ARBITRAGE_EXECUTION_ENABLED is false. The arb executor is deployed (0xd98c528da54284c47c5df4b23879c9516b1945aa) and recorded, but execution stays off until the operator enables the gate after a manually approved first execution. The registry never executes on its own."
      };
    },
    reconcileExecution() {
      return {
        strategyId,
        status: "not_implemented",
        implemented: false,
        reason: "No arbitrage receipt shape exists yet — reconciliation waits for the Phase 6 executor and its execution event."
      };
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

/**
 * Per-strategy execution gates from Worker env vars. New strategies
 * start DISABLED: their gates default to false and can only be turned
 * on by an explicit wrangler.jsonc change. Aave execution follows the
 * existing LIVE_EXECUTION_ENABLED flag (preserved, never changed here).
 */
export function getExecutionGates(env = {}) {
  const flag = (value) => String(value ?? "").toLowerCase() === "true";
  return {
    aave_liquidation: {
      prepareEnabled: true,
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

/**
 * Morpho market allowlist from Worker env. `MORPHO_MARKET_ALLOWLIST`
 * is a comma-separated list of Morpho market ids (32-byte hashes);
 * empty/unset means nothing is allowlisted, so every Morpho supply
 * fails Worker validation with `morpho_market_not_allowlisted`.
 * Entries are trimmed, empty segments are dropped, and ids are
 * lowercased so comparison matches the validator, which lowercases
 * both sides (src/domain/execution-validation.js). Mirrors the
 * scanner-side parse in scanner/morpho.mjs.
 */
export function parseMorphoMarketAllowlist(env = {}) {
  const raw = env?.MORPHO_MARKET_ALLOWLIST;
  if (raw === null || raw === undefined) return [];
  return String(raw)
    .split(",")
    .map((entry) => entry.trim().toLowerCase())
    .filter((entry) => entry.length > 0);
}

/**
 * Open-mode opt-ins from Worker env. Both default OFF and are only
 * on when the var is exactly the string "true" (case-insensitive):
 *   MORPHO_ALLOW_ANY_MARKET — any Morpho Blue market may qualify,
 *     subject to the full risk checks in src/domain/morpho.js
 *     (assessRisk) and the adapter (src/domain/morpho-execution.js).
 *     An empty MORPHO_MARKET_ALLOWLIST with this off still blocks
 *     everything — open mode is never the accidental result of an
 *     empty list.
 *   ARB_ALLOW_ANY_PAIR — any pair of two different verified tokens
 *     (WETH/USDC/USDbC) may be evaluated/traded, instead of only
 *     ARB_PAIRS. Tokens, routers, loan caps, min profit and the
 *     owner-registered route requirement are unchanged.
 */
export function parseMorphoAllowAnyMarket(env = {}) {
  return String(env?.MORPHO_ALLOW_ANY_MARKET || "").toLowerCase() === "true";
}

export function parseArbAllowAnyPair(env = {}) {
  return String(env?.ARB_ALLOW_ANY_PAIR || "").toLowerCase() === "true";
}

/**
 * The registry. Holds one independent record per strategy:
 * definition, enabled flag, config, risk policy, execution gates,
 * opportunity records, performance history, and error reports.
 * Failure isolation: invoke()/invokeAll() catch a strategy's throw,
 * record it against that strategy, and return an error result — the
 * other strategies are unaffected and the caller never sees a throw
 * from a single strategy.
 */
export function createStrategyRegistry(options = {}) {
  const policies = options.policies || STRATEGY_RISK_POLICIES;
  const gates = options.gates || getExecutionGates(options.env || {});
  const records = new Map();

  function newRecord(definition) {
    const strategyId = definition.strategyId;
    return {
      definition,
      enabled: strategyId === "aave_liquidation",
      config: {},
      riskPolicy: policies[strategyId] || null,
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
    has(strategyId) {
      return records.has(strategyId);
    },
    get(strategyId) {
      const record = records.get(strategyId);
      return record ? record.definition : null;
    },
    listIds() {
      return [...records.keys()];
    },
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
    isEnabled(strategyId) {
      return records.get(strategyId)?.enabled === true;
    },
    setConfig(strategyId, config) {
      const record = records.get(strategyId);
      if (!record) throw new Error(`Unknown strategy "${strategyId}"`);
      if (!config || typeof config !== "object") throw new Error("Strategy config must be an object");
      record.config = { ...record.config, ...config };
      return record.config;
    },
    getConfig(strategyId) {
      return { ...(records.get(strategyId)?.config || {}) };
    },
    getRiskPolicy(strategyId) {
      return records.get(strategyId)?.riskPolicy || null;
    },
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
    getOpportunities(strategyId) {
      return [...(records.get(strategyId)?.opportunities || [])];
    },
    recordPerformance(strategyId, entry) {
      const record = records.get(strategyId);
      if (!record) throw new Error(`Unknown strategy "${strategyId}"`);
      const row = { strategyId, ...(entry || {}), recordedAt: new Date().toISOString() };
      record.performance = [row, ...record.performance].slice(0, 250);
      return row;
    },
    getPerformance(strategyId) {
      return [...(records.get(strategyId)?.performance || [])];
    },
    recordError(strategyId, error) {
      const record = records.get(strategyId);
      if (!record) throw new Error(`Unknown strategy "${strategyId}"`);
      const entry = {
        strategyId,
        message: String(error?.message || error || "Unknown error").slice(0, 400),
        at: new Date().toISOString()
      };
      record.errors = [entry, ...record.errors].slice(0, 100);
      return entry;
    },
    getErrors(strategyId) {
      return [...(records.get(strategyId)?.errors || [])];
    },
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
    /**
     * Invoke one method on one strategy. Async: a strategy method may
     * return a promise, and a rejection is isolated exactly like a
     * synchronous throw — recorded against that strategy and returned
     * as an error result, never re-thrown to the caller. (Phase 4/5
     * fix for the Phase 3 gap: the old sync invoke returned a
     * rejected promise instead of an isolated error result.)
     */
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
    /**
     * Invoke one method on every registered strategy. One strategy
     * throwing (or rejecting, or being disabled — disabled strategies
     * are skipped with a "disabled" result, not an error) never stops
     * the others. Async: always await the returned promise.
     */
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

/** Default registry: all three strategies, Aave enabled, dex enabled
 * for discovery (its prepare/execution gates stay disabled), morpho
 * enabled for discovery (its prepare/execution gates stay disabled).
 * Enabling a strategy for discovery can never cause a preparation or
 * an execution — those are gated separately in risk.js / wrangler. */
export function createDefaultRegistry(options = {}) {
  // Gates are computed once and shared: the registry's per-strategy
  // gate records and the Morpho factory's own gate checks read the
  // same values, so a gate cannot be on in one place and off in the
  // other. New strategies start DISABLED (wrangler.jsonc).
  const gates = options.gates || getExecutionGates(options.env || {});
  const registry = createStrategyRegistry({ ...options, gates });
  registry.register(createAaveLiquidationStrategy(options.aavePolicy || DEFAULT_RISK_POLICY));
  registry.register(createDexArbitrageStrategy(
    options.dexPolicy || STRATEGY_RISK_POLICIES.dex_arbitrage,
    { allowAnyPair: parseArbAllowAnyPair(options.env || {}) }
  ));
  // Morpho config: an explicitly passed morphoConfig wins; otherwise
  // the open-mode flag is read from env (MORPHO_ALLOW_ANY_MARKET).
  // The env market allowlist itself is NOT threaded here — it stays
  // enforced only by the Executor validator (agents.js) and the
  // scanner, exactly as before this change.
  const morphoConfig = { ...(options.morphoConfig || {}) };
  if (morphoConfig.allowAnyMarket === undefined) {
    morphoConfig.allowAnyMarket = parseMorphoAllowAnyMarket(options.env || {});
  }
  registry.register(createMorphoLendingStrategy(morphoConfig, null, { gates: gates.morpho_lending }));
  // Dex discovery is live in Phase 2 and Morpho discovery is wired in
  // Phase 4/5, so both are enabled — but their prepare/execution
  // gates are false (wrangler.jsonc), so enabling them can never cause
  // a preparation or an execution.
  registry.enable("dex_arbitrage");
  registry.enable("morpho_lending");
  return registry;
}
