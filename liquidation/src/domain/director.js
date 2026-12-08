// AI Strategy Director — pure decision logic (Phase 4).
//
// The ManagerAgent (src/agents.js) is the Director's host: it feeds
// this module the Monitor's per-strategy snapshots plus recent
// realized performance, optionally asks Workers AI for a
// recommendation, and records the decision. This module itself never
// touches the network, never executes anything, and never invents
// data: every number in a recommendation traces to a snapshot or a
// performance entry passed in.
//
// Decision rules (deterministic core — the AI output is validated
// against the same rules, and any invalid AI output falls back here):
//   * Estimated net returns are compared in consistent units (USD).
//     Aave / dex use the best opportunity's net profit USD. Morpho
//     has no single-trade profit: its net USD is the estimated
//     realized yield APY applied to the max-supply reference
//     principal ($10,000) over the 30-day reference holding period —
//     an estimate over a holding period, labelled as such wherever it
//     surfaces, never presented as immediate profit.
//   * A strategy only wins if it clears its floors. Owner direction
//     2026-12-01 (revised from any-positive-net): Aave / dex net
//     must be at least $0.50 after fees, with no gross minimum;
//     Morpho needs an estimated realized yield of at least 0.07%
//     APY (7 bps — the smallest whole-bps yield that earns $0.50
//     on the $10,000 / 30-day reference position, $0.58). Data must
//     be fresh (snapshot age <= 5 minutes) and the strategy's
//     discovery status must be connected/active.
//   * Score (0-100) = value (net USD scaled to $25 = 55) +
//     confidence (20) + freshness (15) + recent realized performance
//     (10). The score ranks strategies that clear their floors; it
//     never overrides the floors.
//   * Optimizing for realized net profit after all costs: the net
//     figures used are already net of fees/premium/slippage (scanner
//     accounting), and recent realized performance (verified
//     executions, proposal-time net where realized USD is unavailable)
//     moves the score up or down. A strategy with no qualifying
//     opportunity is temporarily unproductive and can never win.
//   * A recommendation is NEVER an execution authorization. The
//     Executor's deterministic gates still decide every transaction.
import { extractNumbers } from "./discussion-ai.js";

export const DIRECTOR_RECOMMENDATIONS = Object.freeze([
  "aave_liquidation",
  "dex_arbitrage",
  "morpho_lending",
  "no_action"
]);

export const DIRECTOR_STRATEGY_IDS = Object.freeze([
  "aave_liquidation",
  "dex_arbitrage",
  "morpho_lending"
]);

// Morpho net-USD reference: the estimated realized yield APY applied
// to the max-supply reference principal over the reference holding
// period (docs/MORPHO.md section 5/6 defaults: $10,000, 30 days).
export const MORPHO_REFERENCE_SUPPLY_USD = 10000;
export const MORPHO_REFERENCE_HOLDING_DAYS = 30;

// Freshness bounds for Director decisions (snapshot age).
export const DIRECTOR_FRESH_MS = 120000; // fully fresh
export const DIRECTOR_STALE_MS = 300000; // older than this is stale

export const DIRECTOR_FLOORS = Object.freeze({
  aave_liquidation: Object.freeze({ minNetProfitUsd: 0.5, minGrossProfitUsd: 0 }),
  dex_arbitrage: Object.freeze({ minNetProfitUsd: 0.5, minGrossProfitUsd: 0 }),
  // 0.0007 APY (7 bps): the $0.50 owner minimum evaluated on the
  // $10,000 / 30-day reference position (see the header comment).
  morpho_lending: Object.freeze({ minNetYieldApy: 0.0007 })
});

const isoNow = () => new Date().toISOString();
const clamp01 = (value) => {
  if (!Number.isFinite(value)) return 0;
  return Math.min(Math.max(value, 0), 1);
};
const fmtUsd = (value) => `$${Number(value).toFixed(2)}`;
const fmtPct = (value) => `${(Number(value) * 100).toFixed(2)}%`;

/**
 * Normalize one per-strategy snapshot (Monitor strategySnapshots
 * shape) into the Director's working shape. Returns null for an
 * unknown strategy id or a non-object — an unknown strategy can
 * never be recommended.
 */
export function normalizeDirectorSnapshot(raw) {
  if (!raw || typeof raw !== "object") return null;
  const strategyId = String(raw.strategyId || "");
  if (!DIRECTOR_STRATEGY_IDS.includes(strategyId)) return null;
  const topNet = Number(raw.topNetProfitUsd);
  const topGross = Number(raw.topGrossProfitUsd);
  return {
    strategyId,
    status: String(raw.status || ""),
    cycleId: raw.cycleId == null ? null : String(raw.cycleId),
    candidateCount: Number.isSafeInteger(Number(raw.candidateCount)) ? Number(raw.candidateCount) : 0,
    qualifyingCount: Number.isSafeInteger(Number(raw.qualifyingCount)) ? Number(raw.qualifyingCount) : 0,
    topNetProfitUsd: Number.isFinite(topNet) ? topNet : null,
    topGrossProfitUsd: Number.isFinite(topGross) ? topGross : null,
    bestCandidateId: raw.bestCandidateId == null ? null : String(raw.bestCandidateId),
    estimatedNetYieldApy: Number.isFinite(Number(raw.estimatedNetYieldApy)) ? Number(raw.estimatedNetYieldApy) : null,
    confidence: Number.isFinite(Number(raw.confidence)) ? clamp01(Number(raw.confidence)) : 0.5,
    freshnessMs: Number.isFinite(Number(raw.freshnessMs)) ? Math.max(0, Number(raw.freshnessMs)) : null,
    lastError: raw.lastError == null ? null : String(raw.lastError).slice(0, 200),
    riskWarnings: Array.isArray(raw.riskWarnings) ? raw.riskWarnings.map((w) => String(w).slice(0, 200)) : [],
    updatedAt: raw.updatedAt == null ? null : String(raw.updatedAt)
  };
}

/**
 * Estimated net return in USD for one normalized snapshot. Aave/dex:
 * the best opportunity's net profit USD. Morpho: the estimated
 * realized yield APY applied to the reference principal over the
 * reference holding period (null when no yield is reported — the
 * snapshot's topNetProfitUsd reference estimate is used as a
 * fallback when present, so a Morpho row that already carries a USD
 * figure is not discarded).
 */
export function estimatedNetUsd(snapshot) {
  if (!snapshot) return null;
  if (snapshot.strategyId === "morpho_lending") {
    if (Number.isFinite(snapshot.estimatedNetYieldApy)) {
      return snapshot.estimatedNetYieldApy * MORPHO_REFERENCE_SUPPLY_USD * (MORPHO_REFERENCE_HOLDING_DAYS / 365);
    }
    return Number.isFinite(snapshot.topNetProfitUsd) ? snapshot.topNetProfitUsd : null;
  }
  return Number.isFinite(snapshot.topNetProfitUsd) ? snapshot.topNetProfitUsd : null;
}

function performanceFactor(strategyId, performance = []) {
  const entries = (Array.isArray(performance) ? performance : []).filter(
    (entry) => entry && String(entry.strategyId || "") === strategyId
  );
  if (entries.length === 0) return 0.5; // no history: neutral
  const nets = entries
    .map((entry) => Number(entry.realizedNetUsd ?? entry.netProfitUsd))
    .filter(Number.isFinite);
  const avg = nets.length > 0 ? nets.reduce((a, b) => a + b, 0) / nets.length : 0;
  const successes = entries.filter((entry) => entry.outcome === "verified_success" || entry.success === true).length;
  const successRate = entries.length > 0 ? successes / entries.length : 0;
  // Avg realized net in [-$25, +$25] maps to [0, 1]; blended 50/50
  // with the verified-success rate. A strategy that realized losses
  // scores below neutral; one that realized profits scores above.
  return clamp01(((clamp01((avg + 25) / 50)) * 0.5) + (successRate * 0.5));
}

function freshnessFactor(freshnessMs) {
  if (freshnessMs === null || freshnessMs === undefined) return 0.5; // age unknown: neutral, never assumed fresh
  if (freshnessMs <= DIRECTOR_FRESH_MS) return 1;
  if (freshnessMs <= DIRECTOR_STALE_MS) return 0.5;
  return 0;
}

/**
 * Score one normalized snapshot against its floors, confidence,
 * freshness and recent realized performance. Returns the score
 * (0-100), the estimated net USD, whether the floors clear, and the
 * floor reasons when they do not.
 */
export function scoreStrategy(snapshot, performance = []) {
  const strategyId = snapshot.strategyId;
  const netUsd = estimatedNetUsd(snapshot);
  const reasons = [];
  if (snapshot.status !== "connected" && snapshot.status !== "active") {
    reasons.push(`discovery status is ${snapshot.status || "unknown"}`);
  }
  if (snapshot.freshnessMs !== null && snapshot.freshnessMs > DIRECTOR_STALE_MS) {
    reasons.push(`data is stale (${Math.round(snapshot.freshnessMs / 1000)}s old)`);
  }
  if (snapshot.qualifyingCount <= 0) reasons.push("no qualifying opportunity");
  if (netUsd === null || !Number.isFinite(netUsd)) reasons.push("no estimated net return");
  if (strategyId === "aave_liquidation") {
    // The net floor is inclusive: net of exactly $0.50 qualifies.
    if (Number.isFinite(snapshot.topNetProfitUsd) && snapshot.topNetProfitUsd < DIRECTOR_FLOORS.aave_liquidation.minNetProfitUsd) reasons.push(`top net ${fmtUsd(snapshot.topNetProfitUsd)} is below the $0.50 minimum (net must be at least $0.50 after fees)`);
    if (Number.isFinite(snapshot.topGrossProfitUsd) && snapshot.topGrossProfitUsd < DIRECTOR_FLOORS.aave_liquidation.minGrossProfitUsd) reasons.push(`top gross ${fmtUsd(snapshot.topGrossProfitUsd)} is below the $0.00 floor`);
  }
  if (strategyId === "dex_arbitrage") {
    if (Number.isFinite(snapshot.topNetProfitUsd) && snapshot.topNetProfitUsd < DIRECTOR_FLOORS.dex_arbitrage.minNetProfitUsd) reasons.push(`top net ${fmtUsd(snapshot.topNetProfitUsd)} is below the $0.50 minimum (net must be at least $0.50 after fees)`);
    if (Number.isFinite(snapshot.topGrossProfitUsd) && snapshot.topGrossProfitUsd < DIRECTOR_FLOORS.dex_arbitrage.minGrossProfitUsd) reasons.push(`top gross ${fmtUsd(snapshot.topGrossProfitUsd)} is below the $0.00 floor`);
  }
  if (strategyId === "morpho_lending") {
    if (snapshot.estimatedNetYieldApy === null) reasons.push("no estimated realized yield");
    else if (snapshot.estimatedNetYieldApy < DIRECTOR_FLOORS.morpho_lending.minNetYieldApy) reasons.push(`estimated realized yield ${fmtPct(snapshot.estimatedNetYieldApy)} is below the 0.07% minimum (must yield at least $0.50 on the $10,000 / 30-day reference)`);
  }
  const clearsFloors = reasons.length === 0;
  const valueScore = clamp01((netUsd ?? 0) / 25) * 55;
  const confidenceScore = snapshot.confidence * 20;
  const freshScore = freshnessFactor(snapshot.freshnessMs) * 15;
  const perfScore = performanceFactor(strategyId, performance) * 10;
  const score = Math.round((valueScore + confidenceScore + freshScore + perfScore) * 100) / 100;
  return {
    strategyId,
    score,
    estimatedNetUsd: netUsd,
    clearsFloors,
    floorReasons: reasons,
    confidence: snapshot.confidence,
    freshnessFactor: freshnessFactor(snapshot.freshnessMs),
    performanceFactor: performanceFactor(strategyId, performance),
    candidateCount: snapshot.candidateCount,
    qualifyingCount: snapshot.qualifyingCount,
    topNetProfitUsd: snapshot.topNetProfitUsd,
    topGrossProfitUsd: snapshot.topGrossProfitUsd,
    estimatedNetYieldApy: snapshot.estimatedNetYieldApy,
    status: snapshot.status
  };
}

/** Score every supplied snapshot (unknown strategies dropped). Sorted by score desc, then net USD desc, then strategy id asc — deterministic. */
export function rankStrategies(snapshots = {}, performance = []) {
  const list = Object.values(snapshots || {})
    .map((raw) => normalizeDirectorSnapshot(raw))
    .filter(Boolean)
    .map((snapshot) => scoreStrategy(snapshot, performance));
  list.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    const aNet = a.estimatedNetUsd ?? -Infinity;
    const bNet = b.estimatedNetUsd ?? -Infinity;
    if (bNet !== aNet) return bNet - aNet;
    return a.strategyId < b.strategyId ? -1 : 1;
  });
  return list;
}

function snapshotEvidenceLine(scored) {
  const net = scored.estimatedNetUsd === null ? "no net figure" : fmtUsd(scored.estimatedNetUsd);
  const base = `${scored.strategyId}: top net ${net}, ${scored.qualifyingCount} of ${scored.candidateCount} qualifying, score ${scored.score.toFixed(2)}, status ${scored.status}`;
  if (scored.strategyId === "morpho_lending" && scored.estimatedNetYieldApy !== null) {
    return `${base}, estimated realized yield ${fmtPct(scored.estimatedNetYieldApy)} (reference $${MORPHO_REFERENCE_SUPPLY_USD} over ${MORPHO_REFERENCE_HOLDING_DAYS} days)`;
  }
  return base;
}

/**
 * The deterministic decision: the highest-scoring strategy that
 * clears its floors wins; when none clears, the recommendation is
 * no_action (wait). The reason cites the actual snapshot numbers.
 * `adjustedScores` (optional) replaces the raw deterministic scores
 * with ledger-adjusted ones (see applyLedgerFactors in
 * performance-ledger.js): the factor only reorders strategies that
 * already clear their floors — it never changes a floor, so a
 * below-floor strategy can never win on a factor's say-so.
 */
export function deterministicDirectorDecision(snapshots = {}, performance = [], { cycleId = null, adjustedScores = null } = {}) {
  const ranked = rankStrategies(snapshots, performance);
  if (adjustedScores && typeof adjustedScores === "object") {
    for (const entry of ranked) {
      const adjusted = Number(adjustedScores[entry.strategyId]);
      if (Number.isFinite(adjusted)) entry.score = Math.round(adjusted * 100) / 100;
    }
    ranked.sort((a, b) => {
      if (b.score !== a.score) return b.score - a.score;
      const aNet = a.estimatedNetUsd ?? -Infinity;
      const bNet = b.estimatedNetUsd ?? -Infinity;
      if (bNet !== aNet) return bNet - aNet;
      return a.strategyId < b.strategyId ? -1 : 1;
    });
  }
  const scores = Object.fromEntries(ranked.map((entry) => [entry.strategyId, entry.score]));
  const evidence = ranked.map((entry) => snapshotEvidenceLine(entry));
  const winner = ranked.find((entry) => entry.clearsFloors) || null;
  if (!winner) {
    const parts = ranked.map((entry) => {
      const net = entry.estimatedNetUsd === null ? "no net figure" : fmtUsd(entry.estimatedNetUsd);
      const why = entry.floorReasons.length > 0 ? entry.floorReasons.join("; ") : "no qualifying opportunity";
      return `${entry.strategyId} top net ${net} (${why})`;
    });
    const reason = parts.length > 0
      ? `No strategy clears its floors, so waiting: ${parts.join("; ")}.`
      : "No strategy snapshots are available, so waiting.";
    return {
      recommendation: "no_action",
      reason: reason.slice(0, 500),
      source: "deterministic_fallback",
      scores,
      evidence,
      cycleId,
      at: isoNow()
    };
  }
  const others = ranked.filter((entry) => entry.strategyId !== winner.strategyId);
  const otherText = others.map((entry) => {
    const net = entry.estimatedNetUsd === null ? "no net figure" : fmtUsd(entry.estimatedNetUsd);
    return `${entry.strategyId} top net ${net} (score ${entry.score.toFixed(2)}${entry.clearsFloors ? "" : ", does not clear floors"})`;
  }).join("; ");
  const winnerNet = winner.estimatedNetUsd === null ? "no net figure" : fmtUsd(winner.estimatedNetUsd);
  const reason = `${winner.strategyId} is the priority: top net ${winnerNet} (score ${winner.score.toFixed(2)}, ${winner.qualifyingCount} of ${winner.candidateCount} qualifying)${otherText ? ` vs ${otherText}` : ""}.`;
  return {
    recommendation: winner.strategyId,
    reason: reason.slice(0, 500),
    source: "deterministic_fallback",
    scores,
    evidence,
    cycleId,
    at: isoNow()
  };
}

/**
 * Parse the Director AI's JSON-only output. Returns the parsed object
 * or null when the output is unusable — the caller then uses the
 * deterministic fallback and changes nothing on the AI's say-so.
 */
export function parseDirectorOutput(raw) {
  const text = String(raw || "").trim();
  if (!text) return null;
  const match = text.match(/\{[\s\S]*\}/);
  if (!match) return null;
  try {
    const parsed = JSON.parse(match[0]);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    return parsed;
  } catch {
    return null;
  }
}

/**
 * Schema-validate a parsed Director AI output. Valid output is:
 *   { recommendation: one of DIRECTOR_RECOMMENDATIONS,
 *     reason: non-empty string, at most 500 chars,
 *     evidence?: string[] (each at most 200 chars),
 *     scores?: { <strategyId>: finite number } }
 * When `allowedNumbers` is supplied, every number token in the
 * reason must be in the allow-list — the AI may only cite numbers
 * from the snapshot facts it was given. Returns { valid, errors }.
 */
export function validateDirectorOutput(output, allowedNumbers = null) {
  const errors = [];
  if (!output || typeof output !== "object" || Array.isArray(output)) return { valid: false, errors: ["director_output_missing"] };
  if (!DIRECTOR_RECOMMENDATIONS.includes(output.recommendation)) errors.push(`invalid_recommendation: ${String(output.recommendation || "").slice(0, 100)}`);
  const reason = String(output.reason || "");
  if (!reason.trim()) errors.push("reason_missing");
  else if (reason.length > 500) errors.push("reason_too_long");
  if (output.evidence !== undefined) {
    if (!Array.isArray(output.evidence) || output.evidence.some((item) => typeof item !== "string" || item.length > 200)) {
      errors.push("evidence_invalid");
    }
  }
  if (output.scores !== undefined) {
    if (!output.scores || typeof output.scores !== "object" || Array.isArray(output.scores)) {
      errors.push("scores_invalid");
    } else {
      for (const [key, value] of Object.entries(output.scores)) {
        if (!DIRECTOR_STRATEGY_IDS.includes(key) || !Number.isFinite(Number(value))) errors.push(`scores_invalid: ${key}`);
      }
    }
  }
  if (allowedNumbers !== null && reason.trim()) {
    const allowed = new Set((allowedNumbers || []).map((n) => String(n)));
    for (const number of extractNumbers(reason)) {
      if (!allowed.has(number)) errors.push(`ungrounded_number: ${number}`);
    }
  }
  return { valid: errors.length === 0, errors };
}

/**
 * Build the Director decision from snapshots + performance, with an
 * optional AI output. The AI output is used only when it parses,
 * schema-validates, grounds every number it cites, AND recommends a
 * strategy that clears its floors (or no_action, which is always
 * safe). Anything else falls back to the deterministic ranking from
 * the same snapshot numbers — no AI, no invention.
 */
export function buildDirectorDecision({ snapshots = {}, performance = [], aiOutput = null, cycleId = null, allowedNumbers = null, adjustedScores = null } = {}) {
  const fallback = deterministicDirectorDecision(snapshots, performance, { cycleId, adjustedScores });
  if (aiOutput === null || aiOutput === undefined) return fallback;
  const parsed = typeof aiOutput === "string" ? parseDirectorOutput(aiOutput) : aiOutput;
  if (!parsed) return { ...fallback, aiRejected: "unparseable_output" };
  const validation = validateDirectorOutput(parsed, allowedNumbers);
  if (!validation.valid) return { ...fallback, aiRejected: validation.errors.join("; ") };
  if (parsed.recommendation !== "no_action") {
    const ranked = rankStrategies(snapshots, performance);
    const chosen = ranked.find((entry) => entry.strategyId === parsed.recommendation);
    if (!chosen || !chosen.clearsFloors) {
      return { ...fallback, aiRejected: `recommendation ${parsed.recommendation} does not clear its floors` };
    }
  }
  const aiEvidence = Array.isArray(parsed.evidence) ? parsed.evidence : [];
  // AI evidence lines are only kept when every number they cite is
  // in the allow-list (same grounding rule as the reason); an
  // ungrounded line is dropped, never shown.
  const groundedEvidence = allowedNumbers === null
    ? aiEvidence
    : aiEvidence.filter((line) => {
      const allowed = new Set((allowedNumbers || []).map((n) => String(n)));
      return extractNumbers(String(line)).every((number) => allowed.has(number));
    });
  return {
    recommendation: parsed.recommendation,
    reason: String(parsed.reason).slice(0, 500),
    source: "ai",
    scores: fallback.scores,
    evidence: [...groundedEvidence, ...fallback.evidence].slice(0, 10),
    cycleId,
    at: isoNow()
  };
}
