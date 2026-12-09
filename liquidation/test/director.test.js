// AI Strategy Director pure-logic tests (Phase 4).
// src/domain/director.js only — no Durable Object / agents SDK needed.
// Snapshots are mocked Monitor strategySnapshots; mocked results prove
// the ranking + validation math, never live opportunities.
import test from "node:test";
import assert from "node:assert/strict";
import {
  DIRECTOR_RECOMMENDATIONS,
  buildDirectorDecision,
  deterministicDirectorDecision,
  estimatedNetUsd,
  parseDirectorOutput,
  rankStrategies,
  scoreStrategy,
  normalizeDirectorSnapshot,
  validateDirectorOutput
} from "../src/domain/director.js";

function snapshot(strategyId, overrides = {}) {
  return {
    strategyId,
    status: "connected",
    cycleId: "cycle-3000",
    candidateCount: 2,
    qualifyingCount: 1,
    topNetProfitUsd: 8,
    topGrossProfitUsd: 40,
    bestCandidateId: `${strategyId}-best`,
    estimatedNetYieldApy: null,
    confidence: 1,
    freshnessMs: 10000,
    lastError: null,
    riskWarnings: [],
    updatedAt: new Date().toISOString(),
    ...overrides
  };
}

function allSnapshots(overrides = {}) {
  return {
    aave_liquidation: snapshot("aave_liquidation", overrides.aave_liquidation || {}),
    dex_arbitrage: snapshot("dex_arbitrage", overrides.dex_arbitrage || {}),
    morpho_lending: snapshot("morpho_lending", {
      topNetProfitUsd: 31.23,
      topGrossProfitUsd: 32.88,
      estimatedNetYieldApy: 0.038,
      ...(overrides.morpho_lending || {})
    })
  };
}

test("each strategy wins on its merits when it has the best net return", () => {
  // Aave wins: highest net, all clear floors.
  const aaveWins = deterministicDirectorDecision(allSnapshots({
    aave_liquidation: { topNetProfitUsd: 50, topGrossProfitUsd: 90 },
    dex_arbitrage: { topNetProfitUsd: 5, topGrossProfitUsd: 15 },
    morpho_lending: { estimatedNetYieldApy: 0.01, topNetProfitUsd: 8.22, topGrossProfitUsd: 8.22 }
  }));
  assert.equal(aaveWins.recommendation, "aave_liquidation");
  assert.equal(aaveWins.source, "deterministic_fallback");
  assert.match(aaveWins.reason, /aave_liquidation is the priority/);
  assert.match(aaveWins.reason, /\$50\.00/);

  // Dex wins when its net is the highest.
  const dexWins = deterministicDirectorDecision(allSnapshots({
    aave_liquidation: { topNetProfitUsd: 3, topGrossProfitUsd: 30 },
    dex_arbitrage: { topNetProfitUsd: 40, topGrossProfitUsd: 80 }
  }));
  assert.equal(dexWins.recommendation, "dex_arbitrage");
  assert.match(dexWins.reason, /\$40\.00/);

  // Morpho wins on yield: 20% APY on the $10,000 / 30-day reference
  // is $164.38 net — far above the single-trade nets.
  const morphoWins = deterministicDirectorDecision(allSnapshots({
    aave_liquidation: { topNetProfitUsd: 8, topGrossProfitUsd: 40 },
    dex_arbitrage: { topNetProfitUsd: 5, topGrossProfitUsd: 15 },
    morpho_lending: { estimatedNetYieldApy: 0.20, topNetProfitUsd: 164.38, topGrossProfitUsd: 164.38 }
  }));
  assert.equal(morphoWins.recommendation, "morpho_lending");
  assert.match(morphoWins.reason, /morpho_lending is the priority/);
  assert.match(morphoWins.reason, /\$164\.38/);
});

test("Morpho net USD is the yield on the reference principal over the reference holding period", () => {
  const normalized = normalizeDirectorSnapshot(snapshot("morpho_lending", { estimatedNetYieldApy: 0.038 }));
  assert.equal(estimatedNetUsd(normalized), 0.038 * 10000 * (30 / 365));
  // Aave/dex net USD is the best opportunity's net profit, unchanged.
  assert.equal(estimatedNetUsd(normalizeDirectorSnapshot(snapshot("aave_liquidation", { topNetProfitUsd: 8 }))), 8);
});

test("no_action when nothing clears its floors, with the actual numbers in the reason", () => {
  const decision = deterministicDirectorDecision(allSnapshots({
    aave_liquidation: { topNetProfitUsd: 0, topGrossProfitUsd: 10, qualifyingCount: 0 },
    dex_arbitrage: { topNetProfitUsd: 0, topGrossProfitUsd: 5, qualifyingCount: 0 },
    morpho_lending: { estimatedNetYieldApy: 0, qualifyingCount: 0, topNetProfitUsd: 0, topGrossProfitUsd: 0 }
  }));
  assert.equal(decision.recommendation, "no_action");
  assert.match(decision.reason, /No strategy clears its floors/);
  assert.match(decision.reason, /\$0\.00/);
  assert.match(decision.reason, /0\.00%/);
});

test("no_action when no snapshots are available at all", () => {
  const decision = deterministicDirectorDecision({});
  assert.equal(decision.recommendation, "no_action");
  assert.match(decision.reason, /No strategy snapshots are available/);
});

test("stale data never wins, and a temporarily unproductive strategy never wins", () => {
  // Aave has the biggest net but its snapshot is 10 minutes old.
  const stale = deterministicDirectorDecision(allSnapshots({
    aave_liquidation: { topNetProfitUsd: 50, topGrossProfitUsd: 90, freshnessMs: 600000 },
    dex_arbitrage: { topNetProfitUsd: 5, topGrossProfitUsd: 15 },
    morpho_lending: { estimatedNetYieldApy: 0.005, topNetProfitUsd: 4.11, topGrossProfitUsd: 4.11 }
  }));
  assert.equal(stale.recommendation, "dex_arbitrage");
  assert.match(stale.reason, /does not clear floors/);

  // Dex has no qualifying opportunity at all.
  const unproductive = deterministicDirectorDecision(allSnapshots({
    aave_liquidation: { topNetProfitUsd: 8, topGrossProfitUsd: 40 },
    dex_arbitrage: { topNetProfitUsd: 40, topGrossProfitUsd: 80, qualifyingCount: 0, candidateCount: 0 },
    morpho_lending: { estimatedNetYieldApy: 0.005, topNetProfitUsd: 4.11, topGrossProfitUsd: 4.11 }
  }));
  assert.equal(unproductive.recommendation, "aave_liquidation");
});

test("recent realized performance moves the score: losses penalize, profits reward", () => {
  const snapshots = {
    aave_liquidation: snapshot("aave_liquidation", { topNetProfitUsd: 10, topGrossProfitUsd: 40 }),
    dex_arbitrage: snapshot("dex_arbitrage", { topNetProfitUsd: 10, topGrossProfitUsd: 40 })
  };
  const noHistory = rankStrategies(snapshots, []);
  assert.equal(noHistory[0].score, noHistory[1].score);
  const withLosses = rankStrategies(snapshots, [
    { strategyId: "aave_liquidation", outcome: "verified_failed", realizedNetUsd: 0, netProfitUsd: 10 },
    { strategyId: "aave_liquidation", outcome: "verified_failed", realizedNetUsd: 0, netProfitUsd: 10 }
  ]);
  assert.ok(withLosses.find((s) => s.strategyId === "dex_arbitrage").score > withLosses.find((s) => s.strategyId === "aave_liquidation").score);
  const withProfits = rankStrategies(snapshots, [
    { strategyId: "dex_arbitrage", outcome: "verified_success", realizedNetUsd: 20, netProfitUsd: 20 }
  ]);
  assert.ok(withProfits.find((s) => s.strategyId === "dex_arbitrage").score > withProfits.find((s) => s.strategyId === "aave_liquidation").score);
});

test("ranking is deterministic: same inputs, same order", () => {
  const first = rankStrategies(allSnapshots(), []);
  const second = rankStrategies(allSnapshots(), []);
  assert.deepEqual(first.map((s) => s.strategyId), second.map((s) => s.strategyId));
  assert.deepEqual(first.map((s) => s.score), second.map((s) => s.score));
});

test("scoreStrategy reports floor reasons and never scores a stale snapshot as fresh", () => {
  const scored = scoreStrategy(normalizeDirectorSnapshot(snapshot("aave_liquidation", {
    topNetProfitUsd: 0, topGrossProfitUsd: 10, qualifyingCount: 0, freshnessMs: 600000
  })), []);
  assert.equal(scored.clearsFloors, false);
  assert.ok(scored.floorReasons.length >= 3);
  assert.equal(scored.freshnessFactor, 0);
});

test("validateDirectorOutput: valid output passes; invalid strategy id is rejected", () => {
  const valid = validateDirectorOutput({
    recommendation: "dex_arbitrage",
    reason: "dex_arbitrage leads with top net $5.00.",
    evidence: ["dex_arbitrage: top net $5.00"]
  });
  assert.equal(valid.valid, true);
  assert.deepEqual(valid.errors, []);

  const badId = validateDirectorOutput({ recommendation: "uniswap_only", reason: "Trust me." });
  assert.equal(badId.valid, false);
  assert.match(badId.errors.join(" "), /invalid_recommendation/);

  const noReason = validateDirectorOutput({ recommendation: "no_action", reason: "   " });
  assert.equal(noReason.valid, false);
  assert.ok(noReason.errors.includes("reason_missing"));

  const badScores = validateDirectorOutput({
    recommendation: "no_action", reason: "Waiting.",
    scores: { aave_liquidation: "lots" }
  });
  assert.equal(badScores.valid, false);

  const longReason = validateDirectorOutput({ recommendation: "no_action", reason: "x".repeat(501) });
  assert.equal(longReason.valid, false);
  assert.ok(longReason.errors.includes("reason_too_long"));
});

test("validateDirectorOutput rejects numbers the AI did not receive", () => {
  const allowed = ["5.00", "8.00", "1", "2"];
  const grounded = validateDirectorOutput(
    { recommendation: "dex_arbitrage", reason: "dex leads with top net $5.00 vs $8.00." },
    allowed
  );
  assert.equal(grounded.valid, true);
  const invented = validateDirectorOutput(
    { recommendation: "dex_arbitrage", reason: "dex leads with top net $99.00." },
    allowed
  );
  assert.equal(invented.valid, false);
  assert.match(invented.errors.join(" "), /ungrounded_number: 99/);
});

test("parseDirectorOutput extracts JSON from surrounding text and rejects garbage", () => {
  const parsed = parseDirectorOutput('Here is my decision:\n{"recommendation": "no_action", "reason": "Waiting."}\nDone.');
  assert.equal(parsed.recommendation, "no_action");
  assert.equal(parseDirectorOutput("no json here"), null);
  assert.equal(parseDirectorOutput(""), null);
  assert.equal(parseDirectorOutput("{invalid json"), null);
});

test("buildDirectorDecision uses valid AI output and falls back on invalid AI output", () => {
  const snapshots = allSnapshots({
    aave_liquidation: { topNetProfitUsd: 8, topGrossProfitUsd: 40 },
    dex_arbitrage: { topNetProfitUsd: 5, topGrossProfitUsd: 15 },
    morpho_lending: { estimatedNetYieldApy: 0.005, topNetProfitUsd: 4.11, topGrossProfitUsd: 4.11 }
  });
  const allowed = ["8.00", "5.00", "40.00", "15.00", "1", "2", "78.50", "72.00"];
  const aiOk = buildDirectorDecision({
    snapshots,
    aiOutput: JSON.stringify({
      recommendation: "aave_liquidation",
      reason: "aave_liquidation leads with top net $8.00 vs dex $5.00.",
      evidence: ["aave_liquidation: top net $8.00"]
    }),
    allowedNumbers: allowed
  });
  assert.equal(aiOk.source, "ai");
  assert.equal(aiOk.recommendation, "aave_liquidation");
  assert.match(aiOk.reason, /\$8\.00/);

  // Invalid strategy id -> deterministic fallback, same numbers.
  const aiBadId = buildDirectorDecision({
    snapshots,
    aiOutput: JSON.stringify({ recommendation: "moon", reason: "To the moon $8.00." }),
    allowedNumbers: allowed
  });
  assert.equal(aiBadId.source, "deterministic_fallback");
  assert.equal(aiBadId.recommendation, "aave_liquidation");
  assert.ok(aiBadId.aiRejected);

  // Garbage output -> fallback.
  const aiGarbage = buildDirectorDecision({ snapshots, aiOutput: "not json at all" });
  assert.equal(aiGarbage.source, "deterministic_fallback");
  assert.equal(aiGarbage.recommendation, "aave_liquidation");

  // Ungrounded number in the reason -> fallback.
  const aiInvented = buildDirectorDecision({
    snapshots,
    aiOutput: JSON.stringify({ recommendation: "aave_liquidation", reason: "aave leads with top net $999.00." }),
    allowedNumbers: allowed
  });
  assert.equal(aiInvented.source, "deterministic_fallback");
  assert.match(aiInvented.aiRejected, /ungrounded_number/);

  // AI recommending a strategy that does not clear its floors -> fallback.
  const aiLoser = buildDirectorDecision({
    snapshots: allSnapshots({
      aave_liquidation: { topNetProfitUsd: 8, topGrossProfitUsd: 40 },
      dex_arbitrage: { topNetProfitUsd: 0.5, topGrossProfitUsd: 5, qualifyingCount: 0 },
      morpho_lending: { estimatedNetYieldApy: 0.005, topNetProfitUsd: 4.11, topGrossProfitUsd: 4.11 }
    }),
    aiOutput: JSON.stringify({ recommendation: "dex_arbitrage", reason: "dex leads with top net $0.50." }),
    allowedNumbers: ["8.00", "0.50", "40.00", "5.00"]
  });
  assert.equal(aiLoser.source, "deterministic_fallback");
  assert.equal(aiLoser.recommendation, "aave_liquidation");
  assert.match(aiLoser.aiRejected, /does not clear its floors/);

  // AI recommending no_action is always safe to accept.
  const aiWait = buildDirectorDecision({
    snapshots,
    aiOutput: JSON.stringify({ recommendation: "no_action", reason: "Waiting for better opportunities." })
  });
  assert.equal(aiWait.source, "ai");
  assert.equal(aiWait.recommendation, "no_action");

  // No AI output at all -> deterministic fallback.
  const noAi = buildDirectorDecision({ snapshots });
  assert.equal(noAi.source, "deterministic_fallback");
});

test("DIRECTOR_RECOMMENDATIONS is exactly the four allowed outcomes", () => {
  assert.deepEqual([...DIRECTOR_RECOMMENDATIONS], ["aave_liquidation", "dex_arbitrage", "morpho_lending", "no_action"]);
});
