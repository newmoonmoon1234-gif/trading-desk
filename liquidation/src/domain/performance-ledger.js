// Performance ledger — pure module (no network, no execution, no
// Durable Object access).
//
// The ledger turns confirmed history into a bounded ranking signal
// for the Director / scanner ranking. It is the ONLY place where
// past performance may move a ranking, and the movement is small
// and strictly bounded:
//
//   * BOUND: every ledger factor is clamped to [0.85, 1.15].
//     A factor is a ranking multiplier only: it multiplies a
//     deterministic score (Director) or an estimated net profit
//     (scanner ranking). It NEVER changes a min-profit floor, a
//     cap, a gate, an allowlist, or an address, and it can NEVER
//     disable a safeguard or enable execution — the Executor's
//     deterministic validation (validateProposalForExecution) does
//     not take a ledger factor as an input at all.
//   * MIN SIGNAL: a dimension with fewer than 3 realized trades
//     gets factor 1.0 ("no signal yet").
//   * REALIZED ONLY: a trade counts only when its history entry
//     reached "confirmed" with a non-null realized USD value
//     (the same rule as summarizePerformance in history.js).
//     Estimated figures are summed separately, over those same
//     realized trades, and are never mixed into realized totals.
//     A null realized value is unknown, never $0.00.
//   * VALIDATED LESSONS: a validated lesson strengthens its
//     dimension by at most +0.05 and a refuted one weakens it by
//     at most -0.05 (see validatedLessonAdjustments in
//     thread-memory.js); the lesson delta is added to the ledger
//     factor and the result is clamped back inside [0.85, 1.15].
//
// Dimensions: venue, token pair, route (routerKind + pair), Morpho
// market. History entries carry pair / marketId natively; venue and
// route activate when an entry carries venue / routerKind / route
// fields (the scanner attaches them to dex entries). An entry
// without a field simply does not contribute to that dimension.

export const LEDGER_FACTOR_MIN = 0.85;
export const LEDGER_FACTOR_MAX = 1.15;
export const LEDGER_MIN_REALIZED_TRADES = 3;
export const LEDGER_LESSON_DELTA_MAX = 0.05;

const clampFactor = (value) => {
  if (!Number.isFinite(value)) return 1.0;
  return Math.min(LEDGER_FACTOR_MAX, Math.max(LEDGER_FACTOR_MIN, value));
};

const clamp01 = (value) => {
  if (!Number.isFinite(value)) return 0;
  return Math.min(Math.max(value, 0), 1);
};

function stringOrNull(value, maxLength = 200) {
  if (value === null || value === undefined) return null;
  const text = String(value).trim();
  if (!text) return null;
  return text.slice(0, maxLength);
}

function reached(entry, state) {
  return Array.isArray(entry?.history) && entry.history.some((step) => step?.state === state);
}

/** True when the entry is a realized trade: it reached "confirmed" and its realized USD value is known. */
export function isRealizedTrade(entry) {
  if (!entry || typeof entry !== "object") return false;
  if (!reached(entry, "confirmed")) return false;
  const realized = entry.actualRealizedProfitLossUsd;
  return realized !== null && realized !== undefined && Number.isFinite(Number(realized));
}

/** True when the entry reached "failed" (a submitted trade that did not verify, or a failed evaluation). */
export function isFailedEntry(entry) {
  if (!entry || typeof entry !== "object") return false;
  return reached(entry, "failed") || String(entry?.lifecycle || "") === "failed";
}

/**
 * Dimension keys for one history entry. Venue / route come from
 * optional fields the scanner attaches to dex entries; pair and
 * market come from the normalized history shape. Missing fields
 * simply yield no key for that dimension.
 */
export function entryDimensionKeys(entry) {
  const keys = [];
  const venue = stringOrNull(entry?.venue || entry?.buyVenue || entry?.sellVenue || entry?.venueId);
  if (venue) keys.push(`venue:${venue}`);
  const pair = stringOrNull(entry?.pair);
  if (pair) keys.push(`pair:${pair}`);
  const route = stringOrNull(entry?.route)
    || (entry?.routerKind && pair ? `${String(entry.routerKind)}:${pair}` : null)
    || (entry?.leg1Venue && entry?.leg2Venue ? `${String(entry.leg1Venue)}>${String(entry.leg2Venue)}:${pair || ""}` : null);
  if (route) keys.push(`route:${route}`);
  const market = stringOrNull(entry?.marketId);
  if (market) keys.push(`market:${market}`);
  return keys;
}

function newDimensionStat(dimension, key) {
  return {
    dimension,
    key,
    strategyIds: [],
    tradeCount: 0,
    wins: 0,
    losses: 0,
    realizedNetUsd: 0,
    estimatedNetUsd: 0,
    estimatedCount: 0,
    winRate: null,
    averageRealizedUsd: null,
    failedCount: 0,
    revertReasons: {}
  };
}

function noteStrategy(stat, strategyId) {
  const id = String(strategyId || "");
  if (id && !stat.strategyIds.includes(id)) stat.strategyIds.push(id);
}

/**
 * Per-dimension performance over history entries. Each stat holds:
 * trade count (realized trades only), wins / losses, realizedNetUsd
 * (sum over realized trades only), estimatedNetUsd (sum of the
 * estimates for those same realized trades, kept separate),
 * win rate (null with no realized trades), failed count and
 * revert-reason counts (from failed entries, per dimension).
 */
export function summarizeLedger(entries) {
  const dimensions = {};
  const ensure = (key) => {
    if (!dimensions[key]) {
      const [dimension] = key.split(":");
      dimensions[key] = newDimensionStat(dimension, key);
    }
    return dimensions[key];
  };
  let realizedTrades = 0;
  let failedEntries = 0;
  // Per-strategy totals, counted once per trade (a trade contributes
  // to several dimensions, so dimension stats must never be summed
  // across dimensions for a strategy total).
  const byStrategy = {};
  const strategyBucket = (strategyId) => {
    if (!byStrategy[strategyId]) byStrategy[strategyId] = { strategyId, tradeCount: 0, wins: 0, realizedNetUsd: 0, dimensions: [] };
    return byStrategy[strategyId];
  };
  for (const entry of Array.isArray(entries) ? entries : []) {
    const keys = entryDimensionKeys(entry);
    if (keys.length === 0) continue;
    const strategyId = String(entry?.strategyId || "");
    if (isRealizedTrade(entry)) {
      realizedTrades += 1;
      const realized = Number(entry.actualRealizedProfitLossUsd);
      const estimated = Number(entry?.estimatedNetReturnUsd);
      const bucket = strategyBucket(strategyId);
      bucket.tradeCount += 1;
      if (realized > 0) bucket.wins += 1;
      bucket.realizedNetUsd += realized;
      for (const key of keys) {
        const stat = ensure(key);
        noteStrategy(stat, strategyId);
        if (!bucket.dimensions.includes(key)) bucket.dimensions.push(key);
        stat.tradeCount += 1;
        if (realized > 0) stat.wins += 1;
        else stat.losses += 1;
        stat.realizedNetUsd += realized;
        if (Number.isFinite(estimated)) {
          stat.estimatedNetUsd += estimated;
          stat.estimatedCount += 1;
        }
      }
    }
    if (isFailedEntry(entry)) {
      failedEntries += 1;
      const reason = stringOrNull(entry?.failureReason, 200) || "unknown";
      for (const key of keys) {
        const stat = ensure(key);
        noteStrategy(stat, strategyId);
        stat.failedCount += 1;
        stat.revertReasons[reason] = (stat.revertReasons[reason] || 0) + 1;
      }
    }
  }
  for (const stat of Object.values(dimensions)) {
    stat.winRate = stat.tradeCount > 0 ? stat.wins / stat.tradeCount : null;
    stat.averageRealizedUsd = stat.tradeCount > 0 ? stat.realizedNetUsd / stat.tradeCount : null;
    stat.realizedNetUsd = Math.round(stat.realizedNetUsd * 100) / 100;
    stat.estimatedNetUsd = Math.round(stat.estimatedNetUsd * 100) / 100;
    if (stat.averageRealizedUsd !== null) stat.averageRealizedUsd = Math.round(stat.averageRealizedUsd * 100) / 100;
  }
  for (const bucket of Object.values(byStrategy)) {
    bucket.realizedNetUsd = Math.round(bucket.realizedNetUsd * 100) / 100;
  }
  return { dimensions, byStrategy, totals: { realizedTrades, failedEntries } };
}

/**
 * The factor for one dimension stat. Fewer than 3 realized trades:
 * 1.0 (no signal yet). Otherwise 1 + a win-rate component in
 * [-0.10, +0.10] plus an average-realized component in [-0.05,
 * +0.05], so the raw value already lies inside [0.85, 1.15]; the
 * result is clamped again as defense in depth. The bound is
 * enforced here, in combineLedgerFactors(), and in
 * applyLedgerFactors() — no path can produce a factor outside it.
 */
export function dimensionFactor(stat) {
  const tradeCount = Number(stat?.tradeCount || 0);
  if (tradeCount < LEDGER_MIN_REALIZED_TRADES) {
    return {
      factor: 1.0,
      reason: `fewer than ${LEDGER_MIN_REALIZED_TRADES} realized trades (${tradeCount}) — no signal yet`
    };
  }
  const winRate = clamp01(Number(stat?.winRate ?? 0.5));
  const avgRealized = Number(stat?.averageRealizedUsd ?? 0);
  const winComponent = (winRate - 0.5) * 0.2;
  const profitComponent = Math.max(-1, Math.min(1, (Number.isFinite(avgRealized) ? avgRealized : 0) / 50)) * 0.05;
  const factor = clampFactor(1 + winComponent + profitComponent);
  return {
    factor,
    reason: `win rate ${(winRate * 100).toFixed(0)}% over ${tradeCount} realized trades, avg realized $${avgRealized.toFixed(2)}`
  };
}

/**
 * Factors for every dimension in a ledger summary, plus one
 * per-strategy factor: the mean of the dimension factors belonging
 * to that strategy (default 1.0 when the strategy has no dimension
 * with a signal). `lessonDeltas` is the per-dimension map from
 * validatedLessonAdjustments() (each delta already capped at
 * ±0.05); a strategy's lesson delta is the mean of its dimensions'
 * deltas, capped at ±0.05, added to the strategy factor and clamped
 * back inside [0.85, 1.15]. Returns { dimensions, strategies }.
 */
export function ledgerFactors(summary, lessonDeltas = {}) {
  const dims = {};
  for (const [key, stat] of Object.entries(summary?.dimensions || {})) {
    const { factor, reason } = dimensionFactor(stat);
    dims[key] = {
      factor,
      reason,
      tradeCount: stat.tradeCount,
      winRate: stat.winRate,
      realizedNetUsd: stat.realizedNetUsd,
      strategyIds: [...stat.strategyIds]
    };
  }
  const strategies = {};
  const byStrategy = {};
  for (const [key, dim] of Object.entries(dims)) {
    for (const strategyId of dim.strategyIds) {
      (byStrategy[strategyId] ||= []).push({ key, ...dim });
    }
  }
  for (const [strategyId, list] of Object.entries(byStrategy)) {
    const withSignal = list.filter((dim) => dim.tradeCount >= LEDGER_MIN_REALIZED_TRADES);
    const base = withSignal.length > 0
      ? withSignal.reduce((sum, dim) => sum + dim.factor, 0) / withSignal.length
      : 1.0;
    const deltas = list
      .map((dim) => Number(lessonDeltas[dim.key]))
      .filter(Number.isFinite);
    const lessonDelta = deltas.length > 0
      ? Math.max(-LEDGER_LESSON_DELTA_MAX, Math.min(LEDGER_LESSON_DELTA_MAX, deltas.reduce((a, b) => a + b, 0) / deltas.length))
      : 0;
    const factor = clampFactor(base + lessonDelta);
    strategies[strategyId] = {
      factor,
      reason: withSignal.length > 0
        ? `mean of ${withSignal.length} dimension factor${withSignal.length === 1 ? "" : "s"} (${withSignal.map((d) => `${d.key} x${d.factor.toFixed(2)}`).join(", ")})${lessonDelta !== 0 ? `, lesson delta ${lessonDelta >= 0 ? "+" : ""}${lessonDelta.toFixed(2)}` : ""}`
        : "no dimension with 3+ realized trades — no signal yet",
      baseFactor: Math.round(base * 10000) / 10000,
      lessonDelta
    };
  }
  return { dimensions: dims, strategies };
}

/**
 * Multiply the Director's deterministic ranked scores by the
 * per-strategy ledger factors. `ranked` is the rankStrategies()
 * output (entries with strategyId + score); `factors` is the
 * ledgerFactors() output. Returns the adjusted entries sorted by
 * adjusted score desc (same tie-breaks as rankStrategies), each
 * carrying baseScore, adjustedScore, ledgerFactor and
 * ledgerFactorReason — so every adjustment is logged. Floors are
 * never re-evaluated here: clearsFloors passes through unchanged,
 * and a factor can never make a below-floor strategy win.
 */
export function applyLedgerFactors(ranked, factors = {}) {
  const list = (Array.isArray(ranked) ? ranked : []).map((entry) => {
    const strategyFactor = factors?.strategies?.[String(entry?.strategyId)];
    const factor = clampFactor(Number(strategyFactor?.factor ?? 1.0));
    const baseScore = Number(entry?.score ?? 0);
    const adjustedScore = Math.round(baseScore * factor * 100) / 100;
    return {
      ...entry,
      baseScore,
      adjustedScore,
      ledgerFactor: factor,
      ledgerFactorReason: strategyFactor?.reason || "no ledger signal — factor 1.00"
    };
  });
  list.sort((a, b) => {
    if (b.adjustedScore !== a.adjustedScore) return b.adjustedScore - a.adjustedScore;
    const aNet = a.estimatedNetUsd ?? -Infinity;
    const bNet = b.estimatedNetUsd ?? -Infinity;
    if (bNet !== aNet) return bNet - aNet;
    return a.strategyId < b.strategyId ? -1 : 1;
  });
  return list;
}

/**
 * Compact per-strategy ledger summary for the Manager's tuning
 * context (operational tuning only): realized trade counts, win
 * rates, realized USD, and the applied factor. No floors, caps,
 * gates, or addresses appear here.
 */
export function summarizeLedgerForTuning(summary, factors = {}) {
  const out = {};
  for (const [strategyId, bucket] of Object.entries(summary?.byStrategy || {})) {
    out[strategyId] = {
      realizedTrades: bucket.tradeCount,
      wins: bucket.wins,
      winRate: bucket.tradeCount > 0 ? Math.round((bucket.wins / bucket.tradeCount) * 100) / 100 : null,
      realizedNetUsd: bucket.realizedNetUsd,
      ledgerFactor: factors?.strategies?.[strategyId]?.factor ?? 1.0,
      dimensions: [...bucket.dimensions]
    };
  }
  return out;
}
