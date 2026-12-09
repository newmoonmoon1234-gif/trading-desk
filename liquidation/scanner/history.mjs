// Scanner-side strategy history (Phase 8). Mirror of the Worker-side
// src/domain/history.js pure core (same lifecycle, same transition
// rules, same estimated-vs-realized separation, same performance
// math) — change accounting in both files together. The scanner keeps
// the working record (in-memory list + JSONL lines via
// recordCycleHistory); the Worker Durable Object holds the durable
// ledger of record.
//
// The one rule, same as the Worker side: an unexecuted estimate must
// NEVER appear as realized profit. Estimated figures and realized
// figures live in separate fields, and summarizePerformance() sums
// realized ONLY over entries that reached "confirmed" with a
// non-null realized value. Null stays null, never $0.00.

export const STRATEGY_IDS = Object.freeze([
  "aave_liquidation",
  "dex_arbitrage",
  "morpho_lending"
]);

export const HISTORY_LIFECYCLE = Object.freeze([
  "discovered",
  "evaluated",
  "recommended",
  "simulated",
  "prepared",
  "approved",
  "submitted",
  "confirmed",
  "failed",
  "reconciled",
  "rejected"
]);

export const HISTORY_TRANSITIONS = Object.freeze({
  discovered: ["evaluated", "failed"],
  evaluated: ["recommended", "failed", "rejected"],
  recommended: ["simulated", "failed", "rejected"],
  simulated: ["prepared", "failed", "rejected"],
  prepared: ["approved", "failed", "rejected"],
  approved: ["submitted", "failed", "rejected"],
  submitted: ["confirmed", "failed"],
  confirmed: ["reconciled"],
  failed: ["reconciled"],
  reconciled: [],
  rejected: []
});

export const HISTORY_MAX_ENTRIES = 500;

function finiteOrNull(value) {
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

function stringOrNull(value, maxLength = 200) {
  if (value === null || value === undefined) return null;
  const text = String(value).trim();
  if (!text) return null;
  return text.slice(0, maxLength);
}

function isoOrNull(value) {
  if (value === null || value === undefined) return null;
  const date = new Date(String(value));
  return Number.isFinite(date.getTime()) ? date.toISOString() : null;
}

export function normalizeOpportunity(candidate, snapshot = {}) {
  if (!candidate || typeof candidate !== "object") {
    throw new Error("Opportunity candidate must be an object");
  }
  const strategyId = String(candidate.strategyId || "aave_liquidation");
  if (!STRATEGY_IDS.includes(strategyId)) {
    throw new Error(`Unknown strategy "${strategyId}"`);
  }
  const id = stringOrNull(candidate.id) || stringOrNull(candidate.borrower) || stringOrNull(candidate.marketId);
  if (!id) throw new Error("Opportunity id is required");
  const discoveredAt = isoOrNull(candidate.discoveredAt || candidate.updatedAt || snapshot.updatedAt) || new Date().toISOString();
  return {
    id,
    opportunityId: id,
    strategyId,
    chainId: 8453,
    token: strategyId === "dex_arbitrage"
      ? stringOrNull(candidate.tokenIn)
      : (strategyId === "morpho_lending" ? stringOrNull(candidate.loanToken) : stringOrNull(candidate.debtAsset)),
    pair: strategyId === "dex_arbitrage"
      ? stringOrNull(candidate.pair)
      : (strategyId === "aave_liquidation"
        ? [stringOrNull(candidate.collateralSymbol), stringOrNull(candidate.debtSymbol)].filter(Boolean).join("/") || null
        : null),
    marketId: strategyId === "morpho_lending" ? stringOrNull(candidate.marketId) : null,
    borrower: strategyId === "aave_liquidation" ? stringOrNull(candidate.borrower, 42) : null,
    discoveredAt,
    observationBlock: Number.isSafeInteger(Number(candidate.sourceBlock)) ? Number(candidate.sourceBlock) : null,
    cycleId: stringOrNull(snapshot.cycleId || candidate.cycleId, 120),
    inputAmount: stringOrNull(candidate.amountIn ?? candidate.flashloanAmount ?? candidate.repayAmount, 120),
    inputAmountUsd: finiteOrNull(candidate.amountInUsd),
    expectedOutput: stringOrNull(candidate.minRepayWei ?? candidate.minDebtOut ?? candidate.quoteAmountOut, 120),
    estimatedGrossReturnUsd: finiteOrNull(candidate.grossProfitUsd),
    estimatedCosts: {
      feeEth: finiteOrNull(candidate.feeEth?.aggregate ?? candidate.gasEth),
      feeUsd: finiteOrNull(candidate.gasUsd),
      flashloanPremiumUsd: finiteOrNull(candidate.flashloanPremiumUsd),
      slippageAllowanceUsd: finiteOrNull(candidate.slippageAllowanceUsd)
    },
    estimatedNetReturnUsd: finiteOrNull(candidate.netProfitUsd),
    estimatedNetYieldApy: finiteOrNull(candidate.estimatedNetYieldApy ?? candidate.estimatedRealizedYieldApy),
    confidence: finiteOrNull(candidate.confidence),
    riskClassification: stringOrNull(candidate.riskClassification, 32),
    simulationResult: stringOrNull(candidate.simulationStatus, 32) || "not_run",
    proposalStatus: null,
    executionStatus: null,
    lifecycle: "discovered",
    txHash: null,
    confirmedBlock: null,
    actualGasPaid: { units: null, eth: null },
    actualFeesPaidEth: null,
    actualRealizedProfitLossUsd: null,
    realizedProfitDebtUnits: null,
    failureReason: null,
    history: [{ state: "discovered", at: discoveredAt }]
  };
}

export function transitionOpportunity(entry, to, facts = {}) {
  if (!entry || typeof entry !== "object") throw new Error("History entry must be an object");
  if (!HISTORY_LIFECYCLE.includes(to)) throw new Error(`Unknown lifecycle state "${String(to)}"`);
  const from = String(entry.lifecycle || "");
  if (from === to) return { ...entry };
  const allowed = HISTORY_TRANSITIONS[from] || [];
  if (!allowed.includes(to)) {
    throw new Error(`Illegal history transition "${from}" -> "${to}"`);
  }
  const executionStates = ["submitted", "confirmed", "failed", "reconciled"];
  const realized = facts.actualRealizedProfitLossUsd;
  if (realized !== null && realized !== undefined && !executionStates.includes(to)) {
    throw new Error("Realized profit/loss can only be recorded on a submitted, confirmed, failed, or reconciled opportunity");
  }
  const at = isoOrNull(facts.at) || new Date().toISOString();
  const next = {
    ...entry,
    lifecycle: to,
    history: [...(Array.isArray(entry.history) ? entry.history : []), { state: to, at }]
  };
  if (facts.txHash !== undefined) next.txHash = stringOrNull(facts.txHash, 66);
  if (facts.confirmedBlock !== undefined) {
    next.confirmedBlock = Number.isSafeInteger(Number(facts.confirmedBlock)) ? Number(facts.confirmedBlock) : null;
  }
  if (facts.proposalStatus !== undefined) next.proposalStatus = stringOrNull(facts.proposalStatus, 64);
  if (facts.executionStatus !== undefined) next.executionStatus = stringOrNull(facts.executionStatus, 64);
  if (facts.simulationResult !== undefined) next.simulationResult = stringOrNull(facts.simulationResult, 32) || next.simulationResult;
  if (facts.failureReason !== undefined) next.failureReason = stringOrNull(facts.failureReason, 500);
  if (facts.actualGasPaid !== undefined || facts.actualFeesPaidEth !== undefined) {
    const gas = facts.actualGasPaid && typeof facts.actualGasPaid === "object" ? facts.actualGasPaid : {};
    const units = gas.units !== undefined ? gas.units : (facts.gasUsed !== undefined ? facts.gasUsed : next.actualGasPaid?.units ?? null);
    const eth = gas.eth !== undefined ? gas.eth : (facts.actualFeesPaidEth !== undefined ? facts.actualFeesPaidEth : next.actualGasPaid?.eth ?? null);
    next.actualGasPaid = {
      units: units === null || units === undefined ? null : String(units),
      eth: finiteOrNull(eth)
    };
    next.actualFeesPaidEth = next.actualGasPaid.eth;
  }
  if (realized !== undefined) next.actualRealizedProfitLossUsd = finiteOrNull(realized);
  if (facts.realizedProfitDebtUnits !== undefined) {
    next.realizedProfitDebtUnits = facts.realizedProfitDebtUnits === null ? null : String(facts.realizedProfitDebtUnits);
  }
  return next;
}

export function lifecyclePath(from, to) {
  if (from === to) return [from];
  if (!HISTORY_LIFECYCLE.includes(from) || !HISTORY_LIFECYCLE.includes(to)) return null;
  const queue = [[from]];
  const seen = new Set([from]);
  while (queue.length > 0) {
    const path = queue.shift();
    const last = path[path.length - 1];
    for (const next of HISTORY_TRANSITIONS[last] || []) {
      if (seen.has(next)) continue;
      const candidate = [...path, next];
      if (next === to) return candidate;
      seen.add(next);
      queue.push(candidate);
    }
  }
  return null;
}

export function upsertOpportunity(list, record, cap = HISTORY_MAX_ENTRIES) {
  const entries = Array.isArray(list) ? list : [];
  const duplicate = entries.some(
    (item) => item?.id === record?.id && (item?.cycleId || null) === (record?.cycleId || null)
  );
  if (duplicate) return { list: entries, duplicate: true };
  return { list: [record, ...entries].slice(0, cap), duplicate: false };
}

export function parsePeriod(period, nowMs = Date.now()) {
  if (period === null || period === undefined || period === "all") return { fromMs: null, toMs: null };
  if (typeof period === "object") {
    const fromMs = period.from ? Date.parse(String(period.from)) : null;
    const toMs = period.to ? Date.parse(String(period.to)) : null;
    if ((period.from && !Number.isFinite(fromMs)) || (period.to && !Number.isFinite(toMs))) {
      throw new Error("Invalid period range: from/to must be ISO dates");
    }
    if (fromMs !== null && toMs !== null && fromMs > toMs) throw new Error("Invalid period range: from is after to");
    return { fromMs, toMs };
  }
  const match = /^(\d+)(h|d)$/.exec(String(period));
  if (!match) throw new Error(`Unknown period "${String(period)}" (expected 24h, 7d, 30d, 90d, or all)`);
  const amount = Number(match[1]);
  const windowMs = match[2] === "h" ? amount * 3600_000 : amount * 86400_000;
  return { fromMs: nowMs - windowMs, toMs: nowMs };
}

function inWindow(entry, fromMs, toMs) {
  const at = Date.parse(String(entry?.discoveredAt || ""));
  if (!Number.isFinite(at)) return fromMs === null && toMs === null;
  if (fromMs !== null && at < fromMs) return false;
  if (toMs !== null && at > toMs) return false;
  return true;
}

function reached(entry, state) {
  return Array.isArray(entry?.history) && entry.history.some((step) => step?.state === state);
}

export function summarizePerformance(entries, { strategyId = null, fromMs = null, toMs = null } = {}) {
  const scoped = (Array.isArray(entries) ? entries : []).filter((entry) => {
    if (strategyId && String(entry?.strategyId || "") !== String(strategyId)) return false;
    return inWindow(entry, fromMs, toMs);
  });
  let discovered = scoped.length;
  let rejected = 0;
  let prepared = 0;
  let confirmed = 0;
  let failed = 0;
  let realizedSum = 0;
  let realizedCount = 0;
  let realizedUnknown = 0;
  let gasSum = 0;
  let gasCount = 0;
  let estimatedNetSum = 0;
  let estimatedNetCount = 0;
  for (const entry of scoped) {
    if (reached(entry, "prepared") || reached(entry, "approved") || reached(entry, "submitted") || reached(entry, "confirmed")) prepared += 1;
    const terminal = String(entry?.lifecycle || "");
    if (terminal === "failed" || terminal === "rejected") rejected += 1;
    if (reached(entry, "confirmed")) {
      confirmed += 1;
      if (entry.actualRealizedProfitLossUsd === null || entry.actualRealizedProfitLossUsd === undefined) {
        realizedUnknown += 1;
      } else {
        realizedSum += Number(entry.actualRealizedProfitLossUsd);
        realizedCount += 1;
      }
      const gasEth = entry.actualGasPaid?.eth;
      if (gasEth !== null && gasEth !== undefined && Number.isFinite(Number(gasEth))) {
        gasSum += Number(gasEth);
        gasCount += 1;
      }
    }
    if (reached(entry, "failed") && !reached(entry, "confirmed")) failed += 1;
    // NB: Number(null) is 0 — null figures must be tested explicitly
    // before Number(), or an unknown value would count as $0.00.
    if (entry?.estimatedNetReturnUsd !== null && entry?.estimatedNetReturnUsd !== undefined && Number.isFinite(Number(entry.estimatedNetReturnUsd))) {
      estimatedNetSum += Number(entry.estimatedNetReturnUsd);
      estimatedNetCount += 1;
    }
  }
  const decided = confirmed + failed;
  return {
    strategyId: strategyId || "all",
    period: { fromMs, toMs },
    opportunitiesDiscovered: discovered,
    opportunitiesRejected: rejected,
    proposalsPrepared: prepared,
    transactionsConfirmed: confirmed,
    transactionsFailed: failed,
    realizedNetPlUsd: realizedCount > 0 ? realizedSum : null,
    realizedTradesWithUsdValue: realizedCount,
    realizedUnknownCount: realizedUnknown,
    gasPaidEth: gasCount > 0 ? gasSum : null,
    gasTradesWithValue: gasCount,
    winRate: decided > 0 ? confirmed / decided : null,
    averageRealizedReturnUsd: realizedCount > 0 ? realizedSum / realizedCount : null,
    estimatedNetReturnUsdTotal: estimatedNetCount > 0 ? estimatedNetSum : null,
    estimatedOpportunitiesCount: estimatedNetCount
  };
}

export function gasEthCost(gasUsed, effectiveGasPrice) {
  try {
    const toBig = (value) => {
      if (typeof value === "bigint") return value;
      if (typeof value === "number") {
        if (!Number.isSafeInteger(value) || value < 0) throw new Error("invalid");
        return BigInt(value);
      }
      const text = String(value ?? "").trim();
      if (!text) throw new Error("invalid");
      return BigInt(text);
    };
    const gas = toBig(gasUsed);
    const price = toBig(effectiveGasPrice);
    if (gas <= 0n || price <= 0n) return null;
    const wei = gas * price;
    const whole = wei / 10n ** 18n;
    const frac = (wei % 10n ** 18n).toString().padStart(18, "0").replace(/0+$/, "");
    return frac ? `${whole}.${frac}` : String(whole);
  } catch {
    return null;
  }
}

/**
 * Record one finished cycle's opportunities into a history list and
 * produce the JSONL lines for the scanner's durable history file
 * (written by the caller via logDashboardEvent). Pure: no I/O here.
 * Candidates with simulationStatus "passed" are recorded as
 * evaluated; anything else stays at "discovered" (it was seen, not
 * evaluated as passing). Un-normalizable candidates are skipped,
 * never fatal. Returns { list, recorded, lines }.
 */
export function recordCycleHistory(list, candidates, snapshot = {}) {
  let next = Array.isArray(list) ? [...list] : [];
  const lines = [];
  let recorded = 0;
  for (const candidate of Array.isArray(candidates) ? candidates : []) {
    try {
      const record = normalizeOpportunity(candidate, snapshot);
      const evaluated = record.simulationResult === "passed"
        ? transitionOpportunity(record, "evaluated")
        : record;
      const result = upsertOpportunity(next, evaluated, HISTORY_MAX_ENTRIES);
      if (!result.duplicate) {
        next = result.list;
        recorded += 1;
        lines.push({
          type: "strategy_history",
          opportunityId: evaluated.id,
          strategyId: evaluated.strategyId,
          lifecycle: evaluated.lifecycle,
          cycleId: evaluated.cycleId,
          estimatedNetReturnUsd: evaluated.estimatedNetReturnUsd,
          estimatedNetYieldApy: evaluated.estimatedNetYieldApy,
          simulationResult: evaluated.simulationResult
        });
      }
    } catch {
      // Skip un-normalizable candidates; the cycle still completes.
    }
  }
  return { list: next, recorded, lines };
}
