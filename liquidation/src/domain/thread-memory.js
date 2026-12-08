// Inter-agent thread memory — pure module (no network, no
// execution, no Durable Object access).
//
// The discussion thread is a first-class inter-agent channel:
// Manager, Monitor, Executor (and the Director, hosted by the
// Manager) post AND read each other's messages and carry ideas
// across cycles. A thread record is an idea, hypothesis, lesson,
// question, or observation with explicit testable criteria and
// grounding — never a bare claim.
//
// Grounding rule (same number allow-list pattern as
// discussion-ai.js): a record's text may only cite numbers the
// posting agent was given. classifyThreadText() checks every number
// token against the allow-list; any number not in the list forces a
// downgrade to hypothesis, the offending numbers are stripped, and
// a "[hypothesis — ungrounded numbers removed]" marker is added.
// An ungrounded claim is NEVER stored as fact.
//
// Rules:
//   * An idea / hypothesis REQUIRES testable criteria: proves +
//     kills + nextStep — what data would prove it, what would kill
//     it, and what happens next.
//   * A lesson REQUIRES outcome evidence.
//   * Status transitions: open -> testing -> validated | refuted;
//     any -> stale. Anything else throws.
//   * validatedLessonAdjustments(): a validated lesson strengthens
//     its dimension by +0.05, a refuted one weakens it by -0.05;
//     per-dimension deltas are capped at ±0.05 each and are consumed
//     by the performance ledger inside its [0.85, 1.15] bound.
//     A lesson with no dimension adjusts nothing.
//   * Thread memory is discussion only: it can never authorize
//     execution, change a safeguard, gate, cap, allowlist, or
//     address, or move funds.

import { extractNumbers } from "./discussion-ai.js";

export const THREAD_AGENTS = Object.freeze(["manager", "monitor", "executor", "director"]);
export const THREAD_KINDS = Object.freeze(["idea", "hypothesis", "lesson", "question", "observation"]);
export const THREAD_STATUSES = Object.freeze(["open", "testing", "validated", "refuted", "stale"]);
export const THREAD_MAX_RECORDS = 50;
export const THREAD_LESSON_DELTA = 0.05;

export const THREAD_TRANSITIONS = Object.freeze({
  open: ["testing", "stale"],
  testing: ["validated", "refuted", "stale"],
  validated: ["stale"],
  refuted: ["stale"],
  stale: []
});

const STRATEGY_IDS = ["aave_liquidation", "dex_arbitrage", "morpho_lending"];

function stringOrNull(value, maxLength = 2000) {
  if (value === null || value === undefined) return null;
  const text = String(value).trim();
  if (!text) return null;
  return text.slice(0, maxLength);
}

function shortString(value, maxLength = 500) {
  return stringOrNull(value, maxLength);
}

function randomId() {
  if (typeof globalThis.crypto !== "undefined" && typeof globalThis.crypto.randomUUID === "function") {
    return globalThis.crypto.randomUUID();
  }
  return `thread-${Date.now()}-${Math.floor(Math.random() * 1e9)}`;
}

export function threadDimensionKeys(dimension) {
  if (!dimension || typeof dimension !== "object") return [];
  const keys = [];
  if (dimension.venue) keys.push(`venue:${String(dimension.venue)}`);
  if (dimension.pair) keys.push(`pair:${String(dimension.pair)}`);
  if (dimension.marketId) keys.push(`market:${String(dimension.marketId)}`);
  return keys;
}

function normalizeDimension(dimension) {
  if (dimension === null || dimension === undefined) return null;
  if (typeof dimension !== "object" || Array.isArray(dimension)) throw new Error("Thread idea dimension must be an object or null");
  const strategyId = String(dimension.strategyId || "");
  if (!STRATEGY_IDS.includes(strategyId)) throw new Error(`Unknown strategy "${strategyId}" in thread idea dimension`);
  return {
    strategyId,
    venue: shortString(dimension.venue, 200),
    pair: shortString(dimension.pair, 200),
    marketId: shortString(dimension.marketId, 200)
  };
}

function normalizeTest(test) {
  if (!test || typeof test !== "object") return null;
  return {
    proves: shortString(test.proves),
    kills: shortString(test.kills),
    nextStep: shortString(test.nextStep)
  };
}

function normalizeOutcome(outcome) {
  if (!outcome || typeof outcome !== "object") return null;
  return {
    status: shortString(outcome.status, 64),
    evidence: shortString(outcome.evidence, 1000),
    at: shortString(outcome.at, 64)
  };
}

/**
 * Classify thread text against the number allow-list. Returns
 * { text, downgraded, ungroundedNumbers }. When every number token
 * is allow-listed the text passes through unchanged. Otherwise the
 * offending numbers are stripped, the marker is appended, and the
 * caller must store the record as a hypothesis, never as fact.
 */
export function classifyThreadText(text, allowedNumbers = []) {
  const clean = String(text || "").trim();
  const allowed = new Set((allowedNumbers || []).map((n) => String(n)));
  const ungroundedNumbers = [];
  for (const number of extractNumbers(clean)) {
    if (!allowed.has(number)) ungroundedNumbers.push(number);
  }
  if (ungroundedNumbers.length === 0) {
    return { text: clean, downgraded: false, ungroundedNumbers: [] };
  }
  const stripped = clean
    .replace(/\d+(?:\.\d+)?/g, (token) => (allowed.has(token) ? token : ""))
    .replace(/[ \t]{2,}/g, " ")
    .trim();
  return {
    text: `${stripped} [hypothesis — ungrounded numbers removed]`,
    downgraded: true,
    ungroundedNumbers: [...new Set(ungroundedNumbers)]
  };
}

/**
 * Create one thread record. Throws when the agent / kind is
 * unknown, the text is empty, an idea/hypothesis lacks testable
 * criteria (proves + kills + nextStep), or a lesson lacks outcome
 * evidence. The record starts "open" with no outcome (a lesson
 * carries its outcome evidence at creation).
 */
export function createThreadIdea(input, { now = null } = {}) {
  if (!input || typeof input !== "object") throw new Error("Thread idea must be an object");
  const agent = String(input.agent || "");
  if (!THREAD_AGENTS.includes(agent)) throw new Error(`Thread agent must be one of ${THREAD_AGENTS.join(", ")}`);
  const kind = String(input.kind || "");
  if (!THREAD_KINDS.includes(kind)) throw new Error(`Thread kind must be one of ${THREAD_KINDS.join(", ")}`);
  const text = stringOrNull(input.text);
  if (!text) throw new Error("Thread idea text is required");
  const test = normalizeTest(input.test);
  if ((kind === "idea" || kind === "hypothesis") && (!test || !test.proves || !test.kills || !test.nextStep)) {
    throw new Error("An idea or hypothesis requires testable criteria: proves, kills, and nextStep");
  }
  const outcome = normalizeOutcome(input.outcome);
  if (kind === "lesson" && (!outcome || !outcome.status || !outcome.evidence)) {
    throw new Error("A lesson requires outcome evidence (outcome.status + outcome.evidence)");
  }
  const dimension = normalizeDimension(input.dimension ?? null);
  const grounding = input.grounding && typeof input.grounding === "object"
    ? {
      numbers: Array.isArray(input.grounding.numbers) ? input.grounding.numbers.map((n) => String(n)) : [],
      sources: Array.isArray(input.grounding.sources) ? input.grounding.sources.map((s) => String(s).slice(0, 200)) : []
    }
    : { numbers: [], sources: [] };
  const at = now || new Date().toISOString();
  return {
    id: randomId(),
    agent,
    kind,
    status: "open",
    text,
    cycleId: input.cycleId == null ? null : String(input.cycleId).slice(0, 120),
    createdAt: at,
    updatedAt: at,
    grounding,
    test: test || { proves: null, kills: null, nextStep: null },
    dimension,
    outcome: outcome || null
  };
}

/**
 * Move one record to a new status. Legal: open -> testing ->
 * validated | refuted; any -> stale. Anything else throws.
 * Moving to validated / refuted requires outcome evidence
 * ({ status, evidence }); stale needs none. Returns the updated
 * record (a copy; the input is not mutated).
 */
export function transitionThreadIdea(record, to, outcome = null) {
  if (!record || typeof record !== "object") throw new Error("Thread record must be an object");
  const next = String(to || "");
  if (!THREAD_STATUSES.includes(next)) throw new Error(`Unknown thread status "${next}"`);
  const from = String(record.status || "");
  const allowed = THREAD_TRANSITIONS[from] || [];
  if (!allowed.includes(next)) {
    throw new Error(`Illegal thread transition "${from}" -> "${next}"`);
  }
  const parsedOutcome = normalizeOutcome(outcome);
  if ((next === "validated" || next === "refuted") && (!parsedOutcome || !parsedOutcome.status || !parsedOutcome.evidence)) {
    throw new Error(`Moving a thread idea to "${next}" requires outcome evidence (outcome.status + outcome.evidence)`);
  }
  return {
    ...record,
    status: next,
    updatedAt: new Date().toISOString(),
    outcome: parsedOutcome || record.outcome || null
  };
}

/**
 * Per-dimension ledger deltas from lessons: a validated lesson
 * strengthens its dimension by +0.05, a refuted one weakens it by
 * -0.05. Deltas are summed per dimension and capped at ±0.05 each.
 * Lessons with no dimension, or in any other status, adjust
 * nothing. Returns { "<dimensionKey>": delta }.
 */
export function validatedLessonAdjustments(lessons) {
  const deltas = {};
  for (const lesson of Array.isArray(lessons) ? lessons : []) {
    if (!lesson || typeof lesson !== "object") continue;
    if (String(lesson.kind || "") !== "lesson") continue;
    const status = String(lesson.status || "");
    if (status !== "validated" && status !== "refuted") continue;
    const delta = status === "validated" ? THREAD_LESSON_DELTA : -THREAD_LESSON_DELTA;
    for (const key of threadDimensionKeys(lesson.dimension)) {
      deltas[key] = (deltas[key] || 0) + delta;
    }
  }
  for (const key of Object.keys(deltas)) {
    deltas[key] = Math.max(-THREAD_LESSON_DELTA, Math.min(THREAD_LESSON_DELTA, deltas[key]));
    if (deltas[key] === 0) delete deltas[key];
  }
  return deltas;
}

/** True when a history entry's dimension matches an idea's dimension (null fields are wildcards). */
export function ideaDimensionMatches(idea, entry) {
  const dimension = idea?.dimension;
  if (!dimension) return true;
  if (String(entry?.strategyId || "") !== String(dimension.strategyId || "")) return false;
  if (dimension.venue) {
    const venues = [entry?.venue, entry?.buyVenue, entry?.sellVenue, entry?.venueId].map((v) => (v == null ? null : String(v)));
    if (!venues.includes(String(dimension.venue))) return false;
  }
  if (dimension.pair && String(entry?.pair || "") !== String(dimension.pair)) return false;
  if (dimension.marketId && String(entry?.marketId || "") !== String(dimension.marketId)) return false;
  return true;
}

function isRealized(entry) {
  if (!entry || typeof entry !== "object") return false;
  const reachedConfirmed = Array.isArray(entry.history) && entry.history.some((step) => step?.state === "confirmed");
  if (!reachedConfirmed) return false;
  const realized = entry.actualRealizedProfitLossUsd;
  return realized !== null && realized !== undefined && Number.isFinite(Number(realized));
}

/**
 * Evaluate one open/testing idea against confirmed history.
 * Only realized trades discovered AFTER the idea was posted can
 * prove or kill it (earlier trades are not evidence about the
 * idea). Returns null when there is no matching realized trade yet
 * or the idea's criteria do not name an evaluable expectation;
 * otherwise { outcome: "validated" | "refuted", evidence,
 * matchedTrades, realizedNetUsd, winRate }.
 *
 * Expectations are read from the idea's own proves/kills text:
 *   * profit expectation (proves names profit/positive/win):
 *     realized sum > 0 validates; realized sum <= 0 refutes when
 *     kills names loss/negative.
 *   * clean-run expectation (proves names no/zero failures or
 *     reverts): at least one realized trade with no matching failed
 *     entry validates; a matching failed entry refutes.
 * Anything else stays open — the loop never guesses what an idea
 * meant.
 */
export function evaluateIdeaAgainstHistory(idea, entries) {
  if (!idea || typeof idea !== "object") return null;
  const createdMs = Date.parse(String(idea.createdAt || ""));
  const matched = (Array.isArray(entries) ? entries : []).filter((entry) => {
    if (!ideaDimensionMatches(idea, entry)) return false;
    if (Number.isFinite(createdMs)) {
      const discoveredMs = Date.parse(String(entry?.discoveredAt || ""));
      if (Number.isFinite(discoveredMs) && discoveredMs < createdMs) return false;
    }
    return true;
  });
  const realized = matched.filter(isRealized);
  if (realized.length === 0) return null;
  const realizedSum = realized.reduce((sum, entry) => sum + Number(entry.actualRealizedProfitLossUsd), 0);
  const wins = realized.filter((entry) => Number(entry.actualRealizedProfitLossUsd) > 0).length;
  const winRate = realized.length > 0 ? wins / realized.length : null;
  const failedCount = matched.filter((entry) => {
    const reachedFailed = Array.isArray(entry.history) && entry.history.some((step) => step?.state === "failed");
    return reachedFailed || String(entry?.lifecycle || "") === "failed";
  }).length;
  const proves = String(idea?.test?.proves || "").toLowerCase();
  const kills = String(idea?.test?.kills || "").toLowerCase();
  const evidenceBase = `${realized.length} realized trade${realized.length === 1 ? "" : "s"} since the idea was posted, total realized $${realizedSum.toFixed(2)}, win rate ${winRate === null ? "unknown" : `${(winRate * 100).toFixed(0)}%`}`;
  const expectsProfit = /profit|positive|win/.test(proves);
  const expectsLoss = /loss|negative|revert|fail/.test(kills);
  if (expectsProfit && realizedSum > 0) {
    return { outcome: "validated", evidence: `${evidenceBase} — matches the idea's proves criterion (${String(idea.test.proves).slice(0, 200)})`, matchedTrades: realized.length, realizedNetUsd: Math.round(realizedSum * 100) / 100, winRate };
  }
  if (expectsProfit && expectsLoss && realizedSum <= 0) {
    return { outcome: "refuted", evidence: `${evidenceBase} — matches the idea's kills criterion (${String(idea.test.kills).slice(0, 200)})`, matchedTrades: realized.length, realizedNetUsd: Math.round(realizedSum * 100) / 100, winRate };
  }
  const expectsClean = /no (more )?(fail|revert)|zero (fail|revert)|no (fail|revert)/.test(proves);
  if (expectsClean) {
    if (failedCount === 0) {
      return { outcome: "validated", evidence: `${evidenceBase} with no matching failed entries — matches the idea's proves criterion (${String(idea.test.proves).slice(0, 200)})`, matchedTrades: realized.length, realizedNetUsd: Math.round(realizedSum * 100) / 100, winRate };
    }
    return { outcome: "refuted", evidence: `${evidenceBase} with ${failedCount} matching failed entr${failedCount === 1 ? "y" : "ies"} — matches the idea's kills criterion (${String(idea.test.kills).slice(0, 200)})`, matchedTrades: realized.length, realizedNetUsd: Math.round(realizedSum * 100) / 100, winRate };
  }
  return null;
}
