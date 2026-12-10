// UI tests for the Autonomous Strategy Desk (public/ only — no browser needed).
// Covers: public/strategies.js pure helpers (cards, Director panel,
// history, honest empty states, estimated-vs-realized labelling) and
// the desk section in public/index.html. Every number asserted here
// comes from a fabricated backend payload passed in — the helpers
// themselves never invent data; the tests pin that missing values
// stay missing and estimates stay labelled.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";
import {
  STRATEGY_IDS,
  strategyMeta,
  fmtApy,
  fmtUsd,
  formatFreshness,
  formatQuoteAge,
  strategyStatusLabel,
  countProposalsByStrategy,
  bestCandidateFor,
  strategyCardModel,
  strategyReportLine,
  renderStrategyCard,
  renderStrategyDesk,
  directorModel,
  directorRecommendationLabel,
  renderDirectorPanel,
  strategyComparisonModel,
  renderStrategyComparison,
  strategyHistoryModel,
  strategyHistorySummaryText,
  renderStrategyHistoryRow,
  renderStrategyHistory,
} from "../public/strategies.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (rel) => readFileSync(path.join(root, rel), "utf8");
const html = read("public/index.html");
const css = read("public/styles.css");
const appJs = read("public/app.js");
const srcIndex = read("src/index.js");

// ---------------------------------------------------------------- meta / formatting
test("strategy meta labels the three strategies and no_action", () => {
  assert.equal(strategyMeta("aave_liquidation").label, "AAVE LIQUIDATIONS");
  assert.equal(strategyMeta("dex_arbitrage").label, "DEX ARBITRAGE");
  assert.equal(strategyMeta("morpho_lending").label, "MORPHO LENDING");
  assert.equal(strategyMeta("no_action").label, "NO ACTION (WAIT)");
  assert.equal(strategyMeta("mystery").label, "MYSTERY");
  assert.deepEqual([...STRATEGY_IDS], ["aave_liquidation", "dex_arbitrage", "morpho_lending"]);
});

test("fmtApy renders fractions as percent, missing as a dash", () => {
  assert.equal(fmtApy(0.0425), "4.25%");
  assert.equal(fmtApy(null), "—");
  assert.equal(fmtApy(undefined), "—");
  assert.equal(fmtApy("not-a-number"), "—");
});

test("freshness flags data older than 5 minutes as stale, unknown as unknown", () => {
  assert.deepEqual(formatFreshness(42000), { text: "42s ago", stale: false });
  assert.equal(formatFreshness(360000).stale, true);
  assert.match(formatFreshness(360000).text, /stale/);
  assert.equal(formatFreshness(null).text, "Age unknown");
  assert.equal(formatFreshness(undefined).stale, false);
});

test("quote age reports no quotes yet when there is no timestamp", () => {
  assert.equal(formatQuoteAge(null).text, "No quotes yet");
  assert.equal(formatQuoteAge(null).ageMs, null);
  const recent = formatQuoteAge(new Date(Date.now() - 30000).toISOString());
  assert.equal(recent.stale, false);
  assert.match(recent.text, /30s ago/);
  assert.equal(formatQuoteAge(new Date(Date.now() - 600000).toISOString()).stale, true);
});

test("strategy status labels never invent a connected state", () => {
  assert.equal(strategyStatusLabel("connected"), "CONNECTED");
  assert.equal(strategyStatusLabel("not_implemented"), "NOT IMPLEMENTED");
  assert.equal(strategyStatusLabel("disabled"), "DISABLED");
  assert.equal(strategyStatusLabel(undefined), "UNKNOWN");
});

// ---------------------------------------------------------------- card models
function aaveEntry(overrides = {}) {
  return {
    strategyId: "aave_liquidation",
    description: "Aave V3 liquidation on Base.",
    status: "active",
    implemented: true,
    enabled: true,
    prepareEnabled: false,
    executionEnabled: true,
    hasProposal: true,
    snapshot: {
      strategyId: "aave_liquidation",
      status: "connected",
      cycleId: "c9",
      candidateCount: 3,
      qualifyingCount: 1,
      topNetProfitUsd: 12.34,
      topGrossProfitUsd: 40.5,
      bestCandidateId: "cand-1",
      estimatedNetYieldApy: null,
      confidence: 1 / 3,
      averageConfidence: null,
      freshnessMs: 42000,
      lastError: null,
      riskWarnings: [],
      updatedAt: "2026-11-29T03:00:00Z",
    },
    ...overrides,
  };
}

test("aave card consumes the per-strategy snapshot and proposal counts", () => {
  const model = strategyCardModel(aaveEntry(), {
    counters: {},
    candidates: [],
    proposalCounts: countProposalsByStrategy([
      { strategyId: "aave_liquidation", status: "AWAITING_HUMAN_APPROVAL" },
      { strategyId: "aave_liquidation", status: "VERIFIED_SUCCESS", realizedProfitUsd: null },
      { strategyId: "dex_arbitrage", status: "VERIFIED_SUCCESS" },
    ]),
    lastExecution: null,
  });
  const byLabel = Object.fromEntries(model.rows.map((r) => [r.label, r]));
  assert.equal(byLabel["Candidates discovered"].value, 3);
  assert.equal(byLabel["Passing screening"].value, 1);
  assert.equal(byLabel["Best estimated net opportunity"].value, 12.34);
  assert.equal(byLabel["Best estimated net opportunity"].kind, "usd-est");
  assert.equal(byLabel["Prepared proposals"].value, 1);
  assert.equal(byLabel["Confirmed executions"].value, 1);
  assert.equal(model.statusLabel, "CONNECTED");
  assert.equal(model.executionEnabled, true);
});

test("dex card marks venues/routes as not reported — never invented", () => {
  const entry = {
    strategyId: "dex_arbitrage",
    description: "DEX arbitrage.",
    status: "active",
    implemented: true,
    enabled: true,
    prepareEnabled: false,
    executionEnabled: false,
    hasProposal: false,
    snapshot: {
      strategyId: "dex_arbitrage", status: "connected", cycleId: "c9",
      candidateCount: 2, qualifyingCount: 1, topNetProfitUsd: 5.5, topGrossProfitUsd: 12,
      bestCandidateId: "arb-1", estimatedNetYieldApy: null, confidence: 0.5,
      averageConfidence: null, freshnessMs: 30000, lastError: null,
      riskWarnings: [], updatedAt: "2026-11-29T03:00:00Z",
    },
  };
  const model = strategyCardModel(entry, {
    counters: { arbEvaluated: 4, arbRejected: 3 },
    candidates: [{
      strategyId: "dex_arbitrage", netProfitUsd: 5.5, buyVenue: "Uniswap V3",
      sellVenue: "Aerodrome", pair: "WETH/USDC", simulationStatus: "passed",
      observedAt: new Date(Date.now() - 30000).toISOString(),
    }],
    proposalCounts: countProposalsByStrategy([]),
    lastExecution: null,
  });
  const byLabel = Object.fromEntries(model.rows.map((r) => [r.label, r]));
  assert.equal(byLabel["Venues checked"].kind, "empty");
  assert.equal(byLabel["Venues checked"].value, null);
  assert.match(byLabel["Venues checked"].note, /no per-cycle venue count/i);
  assert.equal(byLabel["Routes checked"].kind, "empty");
  assert.equal(byLabel["Opportunities discovered"].value, 2);
  assert.equal(byLabel["Best estimated net spread"].kind, "usd-est");
  assert.match(byLabel["Simulation status"].note, /not exact simulation/i);
  assert.equal(byLabel["Confirmed executions"].value, 0);
  assert.match(byLabel["Confirmed executions"].note, /No arb executions yet/i);
  assert.equal(model.executionEnabled, false);
});

test("morpho card is honest about positions, liquidity, exit and history APY", () => {
  const entry = {
    strategyId: "morpho_lending",
    description: "Morpho Blue lending.",
    status: "active",
    implemented: true,
    enabled: true,
    prepareEnabled: false,
    executionEnabled: false,
    hasProposal: false,
    snapshot: {
      strategyId: "morpho_lending", status: "connected", cycleId: "c9",
      candidateCount: 5, qualifyingCount: 2, topNetProfitUsd: 4.11, topGrossProfitUsd: 4.11,
      bestCandidateId: "m-1", estimatedNetYieldApy: 0.05, confidence: 0.4,
      averageConfidence: 0.8, freshnessMs: 60000, lastError: null,
      riskWarnings: [], updatedAt: "2026-11-29T03:00:00Z",
    },
  };
  const model = strategyCardModel(entry, {
    counters: { morphoMarketsMonitored: 12 },
    candidates: [{
      strategyId: "morpho_lending", netProfitUsd: 4.11, marketId: "0xabc",
      publishedSupplyApy: 0.0425, sustainableSupplyApy: 0.038,
      estimatedRealizedYieldApy: 0.05, qualifies: true,
    }],
    proposalCounts: countProposalsByStrategy([]),
    lastExecution: null,
  });
  const byLabel = Object.fromEntries(model.rows.map((r) => [r.label, r]));
  assert.equal(byLabel["Markets monitored"].value, 12);
  assert.equal(byLabel["Best qualifying markets"].value, 2);
  assert.equal(byLabel["Best published supply APY (spot)"].kind, "apy-est");
  assert.equal(byLabel["Best published supply APY (spot)"].value, 0.0425);
  assert.equal(byLabel["Estimated net yield"].kind, "apy-est");
  assert.equal(byLabel["Historical supply APY (30d / 7d avg)"].kind, "empty");
  assert.equal(byLabel["Liquidity status"].kind, "empty");
  assert.equal(byLabel["Current positions"].kind, "empty");
  assert.match(byLabel["Current positions"].note, /No positions yet/i);
  assert.equal(byLabel["Exit readiness"].kind, "empty");
  assert.equal(byLabel["Realized performance"].kind, "empty");
  assert.match(byLabel["Realized performance"].note, /No executions yet/i);
});

test("card rendering escapes HTML, tags estimates, and never shows a zero for missing data", () => {
  const model = strategyCardModel(aaveEntry({
    snapshot: { ...aaveEntry().snapshot, topNetProfitUsd: null, candidateCount: 0, qualifyingCount: 0 },
  }), { counters: {}, candidates: [], proposalCounts: countProposalsByStrategy([]), lastExecution: null });
  const out = renderStrategyCard(model);
  assert.doesNotMatch(out, /\$0\.00/);
  assert.match(out, /ESTIMATED/);
  assert.match(out, /Not reported|—/);
  assert.match(out, /EXECUTION ENABLED/);
  const evil = renderStrategyCard(strategyCardModel(
    { ...aaveEntry(), description: "<script>alert(1)</script>" },
    { counters: {}, candidates: [], proposalCounts: countProposalsByStrategy([]), lastExecution: null },
  ));
  assert.doesNotMatch(evil, /<script>/);
  assert.match(evil, /&lt;script&gt;/);
});

test("desk empty state is honest when the backend has not answered", () => {
  const out = renderStrategyDesk([], { strategiesAvailable: false, directorAvailable: false });
  assert.match(out, /not available yet/i);
  assert.doesNotMatch(out, /\$[\d,]+\.\d{2}/);
  const loaded = renderStrategyDesk([strategyCardModel(aaveEntry(), {
    counters: {}, candidates: [], proposalCounts: countProposalsByStrategy([]), lastExecution: null,
  })], {});
  assert.match(loaded, /AAVE LIQUIDATIONS/);
  assert.match(loaded, /data-strategy="aave_liquidation"/);
});

test("strategy report lines are factual and carry no agent speaker label", () => {
  const model = strategyCardModel(aaveEntry(), {
    counters: {}, candidates: [], proposalCounts: countProposalsByStrategy([]), lastExecution: null,
  });
  const line = strategyReportLine(model);
  assert.match(line, /3 candidates discovered/);
  assert.match(line, /best estimated net \$12\.34/);
  assert.doesNotMatch(line, /MONITOR|EXECUTOR|MANAGER|YOU/i);
});

// ---------------------------------------------------------------- proposal counts
test("proposal counts split per strategy and ignore unknown statuses", () => {
  const counts = countProposalsByStrategy([
    { strategyId: "aave_liquidation", status: "AWAITING_HUMAN_APPROVAL" },
    { strategyId: "aave_liquidation", status: "VERIFIED_SUCCESS" },
    { strategyId: "aave_liquidation", status: "VERIFIED_FAILED" },
    { strategyId: "aave_liquidation", status: "SOMETHING_NEW" },
    { strategyId: "dex_arbitrage", status: "REJECTED" },
    { strategyId: "morpho_lending", status: "TX_SUBMITTED" },
  ]);
  assert.equal(counts.aave_liquidation.prepared, 1);
  assert.equal(counts.aave_liquidation.confirmed, 1);
  assert.equal(counts.aave_liquidation.failed, 1);
  assert.equal(counts.aave_liquidation.total, 4);
  assert.equal(counts.dex_arbitrage.rejected, 1);
  assert.equal(counts.morpho_lending.submitted, 1);
  assert.equal(counts.morpho_lending.confirmed, 0);
});

test("best candidate ignores entries with no net figure", () => {
  const best = bestCandidateFor([
    { strategyId: "dex_arbitrage", netProfitUsd: null },
    { strategyId: "dex_arbitrage", netProfitUsd: 2.5 },
  ], "dex_arbitrage");
  assert.equal(best.netProfitUsd, 2.5);
  assert.equal(bestCandidateFor([{ strategyId: "dex_arbitrage", netProfitUsd: null }], "dex_arbitrage"), null);
});

// ---------------------------------------------------------------- Director panel
test("director panel labels the recommendation, never an execution", () => {
  const model = directorModel({
    decision: {
      recommendation: "dex_arbitrage",
      reason: "dex_arbitrage is the priority: top net $5.50 (score 55.00, 1 of 2 qualifying).",
      source: "ai",
      scores: { aave_liquidation: 10.5, dex_arbitrage: 55.25, morpho_lending: 20 },
      evidence: ["dex_arbitrage: top net $5.50, 1 of 2 qualifying"],
      cycleId: "c9",
      at: "2026-11-29T03:00:00Z",
    },
    history: [{
      recommendation: "no_action",
      reason: "No strategy clears its floors, so waiting.",
      source: "deterministic_fallback",
      cycleId: "c8",
      at: "2026-11-29T02:59:00Z",
    }],
  });
  assert.equal(model.recommendationLabel, "DEX ARBITRAGE");
  const out = renderDirectorPanel(model);
  assert.match(out, /RECOMMENDATION — NOT AN EXECUTION/);
  assert.match(out, /DEX ARBITRAGE/);
  assert.match(out, /top net \$5\.50/);
  assert.match(out, /Source: ai/);
  assert.match(out, /55\.25/);
  assert.match(out, /Previous decisions/);
  assert.match(out, /NO ACTION \(WAIT\)/);
  assert.doesNotMatch(out, /executed|signed|broadcast/i);
  assert.equal(directorRecommendationLabel("no_action"), "NO ACTION (WAIT)");
  assert.equal(directorRecommendationLabel(null), "NO DECISION YET");
});

test("director empty state waits for the first cycle, without inventing a pick", () => {
  const out = renderDirectorPanel(directorModel({ decision: null, history: [] }));
  assert.match(out, /No Director decision yet/i);
  assert.match(out, /never authorizes a transaction/i);
  assert.doesNotMatch(out, /AAVE LIQUIDATIONS|DEX ARBITRAGE|MORPHO LENDING/);
});

// ---------------------------------------------------------------- Strategy comparison (Phase 5)
test("strategy comparison ranks by score and never shows a missing snapshot as zero", () => {
  const entries = [
    { strategyId: "aave_liquidation", snapshot: { status: "connected", topNetProfitUsd: 12, qualifyingCount: 1, candidateCount: 2 } },
    { strategyId: "dex_arbitrage", snapshot: { status: "connected", topNetProfitUsd: 5, qualifyingCount: 1, candidateCount: 1 } },
    { strategyId: "morpho_lending", snapshot: null }
  ];
  const model = strategyComparisonModel(entries, { aave_liquidation: 51.4, dex_arbitrage: 36, morpho_lending: 80 });
  // Morpho has a score but no snapshot: it still ranks first by
  // score, with dashes — never a fabricated $0.00.
  assert.equal(model.rows.length, 3);
  assert.equal(model.rows[0].strategyId, "morpho_lending");
  assert.equal(model.rows[0].topNetUsd, null);
  assert.equal(model.rows[1].strategyId, "aave_liquidation");
  assert.equal(model.rows[1].topNetUsd, 12);
  const out = renderStrategyComparison(model);
  assert.match(out, /MORPHO LENDING/);
  assert.match(out, /80/);
  assert.match(out, /\$12\.00/);
  assert.match(out, /1 of 2/);
  assert.doesNotMatch(out, /\$0\.00/);
  // No data at all: an honest empty state, not an empty table.
  assert.deepEqual(strategyComparisonModel([], {}).rows, []);
  assert.match(renderStrategyComparison({ rows: [] }), /No strategy snapshots to compare yet/);
});

test("director panel includes the comparison table when snapshots exist", () => {
  const model = directorModel({
    decision: {
      recommendation: "aave_liquidation",
      reason: "aave_liquidation is the priority: top net $12.00.",
      source: "deterministic_fallback",
      scores: { aave_liquidation: 51.4, dex_arbitrage: 36, morpho_lending: 80 },
      evidence: ["aave_liquidation: top net $12.00, 1 of 2 qualifying"],
      cycleId: "c9",
      at: "2026-11-29T03:00:00Z"
    },
    history: []
  });
  const comparison = strategyComparisonModel(
    [{ strategyId: "aave_liquidation", snapshot: { status: "connected", topNetProfitUsd: 12, qualifyingCount: 1, candidateCount: 2 } }],
    { aave_liquidation: 51.4 }
  );
  const out = renderDirectorPanel(model, comparison);
  assert.match(out, /Strategy comparison/);
  assert.match(out, /AAVE LIQUIDATIONS/);
  assert.match(out, /\$12\.00/);
});

// ---------------------------------------------------------------- Tasks panel (Phase 5)
test("overview carries the tasks panel and per-agent assignment lines", () => {
  assert.ok(html.includes('id="tasksPanel"'), "tasks panel present");
  assert.ok(html.includes('id="tasksBody"'), "tasks body present");
  assert.ok(html.includes('id="managerAssignment"'), "manager assignment line present");
  assert.ok(html.includes('id="monitorAssignment"'), "monitor assignment line present");
  assert.ok(html.includes('id="executorAssignment"'), "executor assignment line present");
  assert.ok(css.includes(".comparison-table"), "comparison table styles present");
  assert.ok(css.includes(".task-row"), "task row styles present");
  assert.ok(appJs.includes("/api/manager/tasks"), "app loads the task store");
  assert.ok(appJs.includes("loadTasks()"), "app refreshes tasks with the desk");
  assert.ok(appJs.includes("/api/manager/tasks/${encodeURIComponent(taskId)}/cancel"), "operator cancel is wired");
});

// ---------------------------------------------------------------- strategy history
test("history never turns a null realized profit into $0.00", () => {
  // Regression test: the Aave receipt reports profit in debt-token
  // units, so realizedProfitUsd is null — it must stay "not available",
  // never sum to $0.00.
  const model = strategyHistoryModel([
    { id: "p1", strategyId: "aave_liquidation", status: "VERIFIED_SUCCESS", txHash: `0x${"ab".repeat(32)}`, netProfitUsd: 30, realizedProfitUsd: null, receipt: { gasUsed: 210000 } },
    { id: "p2", strategyId: "aave_liquidation", status: "VERIFIED_FAILED", txHash: `0x${"cd".repeat(32)}`, netProfitUsd: 28, realizedProfitUsd: null },
  ], null);
  assert.equal(model.byStrategy.aave_liquidation.verified, 1);
  assert.equal(model.byStrategy.aave_liquidation.failed, 1);
  assert.equal(model.byStrategy.aave_liquidation.realizedUsd, null);
  assert.equal(model.byStrategy.aave_liquidation.realizedCount, 0);
  assert.equal(model.byStrategy.aave_liquidation.gasUsed, 210000);
  assert.equal(model.byStrategy.aave_liquidation.gasReported, 1);
  const out = renderStrategyHistory(model);
  assert.doesNotMatch(out, /\$0\.00 realized/);
  assert.match(out, /not available in USD/i);
  assert.match(out, /210,000 gas used/);
  assert.match(strategyHistorySummaryText(model), /not available in USD/);
});

test("history sums only reported USD profits and dedupes lastExecution by tx hash", () => {
  const tx = `0x${"11".repeat(32)}`;
  const model = strategyHistoryModel([
    { id: "p1", strategyId: "dex_arbitrage", status: "VERIFIED_SUCCESS", txHash: tx, netProfitUsd: 5, realizedProfitUsd: 4.5, receipt: { gasUsed: 150000 } },
  ], { strategyId: "dex_arbitrage", status: "VERIFIED_SUCCESS", transactionHash: tx, realizedProfitUsd: 4.5, completedAt: "2026-11-29T03:00:00Z" });
  assert.equal(model.rows.length, 1, "lastExecution with the same tx hash must not double-count");
  assert.equal(model.byStrategy.dex_arbitrage.realizedUsd, 4.5);
  assert.equal(model.byStrategy.dex_arbitrage.realizedCount, 1);
  const fresh = strategyHistoryModel([], {
    strategyId: "aave_liquidation", status: "VERIFIED_SUCCESS",
    transactionHash: `0x${"22".repeat(32)}`, realizedProfitUsd: null, completedAt: "2026-11-29T03:00:00Z",
  });
  assert.equal(fresh.rows.length, 1, "a lastExecution not in the proposal list is still shown once");
  assert.equal(fresh.byStrategy.aave_liquidation.realizedUsd, null);
});

test("history rows link to Basescan only from a real tx hash", () => {
  const withHash = renderStrategyHistoryRow({
    proposalId: "p1", strategyId: "aave_liquidation", status: "VERIFIED_SUCCESS",
    txHash: `0x${"ab".repeat(32)}`, borrower: `0x${"12".repeat(20)}`,
    netProfitUsd: 30, realizedProfitUsd: null, gasUsed: 210000, at: "2026-11-29T03:00:00Z", mode: "manual",
  });
  assert.match(withHash, new RegExp(`basescan\\.org/tx/0x${"ab".repeat(32)}`));
  assert.match(withHash, /VERIFIED ✓/);
  assert.match(withHash, /USD not reported/);
  const noHash = renderStrategyHistoryRow({
    proposalId: "p2", strategyId: "dex_arbitrage", status: "AWAITING_HUMAN_APPROVAL",
    txHash: null, pair: "WETH/USDC", netProfitUsd: 5, realizedProfitUsd: null,
    gasUsed: null, at: null, mode: null,
  });
  assert.doesNotMatch(noHash, /basescan\.org\/tx\//);
  assert.match(noHash, /WETH\/USDC/);
  assert.match(renderStrategyHistory({ byStrategy: { aave_liquidation: { verified: 0, failed: 0, realizedUsd: null, realizedCount: 0, gasUsed: null, gasReported: 0 }, dex_arbitrage: { verified: 0, failed: 0, realizedUsd: null, realizedCount: 0, gasUsed: null, gasReported: 0 }, morpho_lending: { verified: 0, failed: 0, realizedUsd: null, realizedCount: 0, gasUsed: null, gasReported: 0 } }, rows: [] }), /No strategy trades recorded yet/);
});

// ---------------------------------------------------------------- HTML / wiring
const DESK_IDS = [
  "strategyDesk", "strategyDeskState", "deskRefreshButton",
  "directorPanel", "directorBody",
  "strategyControlsPanel", "strategyControlsBody", "deskEmergencyPause", "deskReviewProposals",
  "arbOppsPanel", "arbOppsCount", "arbOppsRows",
  "morphoMarketsPanel", "morphoMarketsCount", "morphoMarketsRows",
  "pricesPanel", "pricesUpdated", "priceComparisonRows",
  "strategyReportFeed", "strategyReportLines",
  "chatPopup", "chatPopupToggle", "chatPopupPanel", "chatPopupClose",
];

test("HTML contains the strategy desk section and every id the desk logic needs", () => {
  assert.match(html, /STRATEGY DIRECTOR/);
  assert.match(html, /Strategy Director/);
  for (const id of DESK_IDS) {
    assert.ok(html.includes(`id="${id}"`), `missing id="${id}"`);
  }
  // The desk sits below the hero/status and above the work grid — it
  // must not replace the journey, candidates, approval, or history panels.
  assert.ok(html.indexOf('id="strategyDesk"') > html.indexOf('class="hero"'));
  assert.ok(html.indexOf('id="strategyDesk"') < html.indexOf('id="app"'));
  for (const id of ["journeySteps", "candidatesPanel", "approvalPanel", "txHistoryPanel", "discussionPanel", "opsRoom"]) {
    assert.ok(html.includes(`id="${id}"`), `existing panel ${id} must survive the desk`);
  }
});

test("strategy tabs exist: nav, four pages, workflow panels live on Liquidations", () => {
  // Tab nav: one button per page, deep-linkable ids, Overview active first.
  assert.match(html, /role="tablist"/);
  for (const tab of ["overview", "liquidations", "arbitrage", "lending"]) {
    assert.ok(html.includes(`data-tab="${tab}"`), `missing tab button ${tab}`);
    assert.ok(html.includes(`id="tab-${tab}"`), `missing tab panel ${tab}`);
  }
  // The front page is slimmed: the three workflow panels moved off
  // Overview and onto the Liquidations page (video hero + live card
  // + candidates + approval + tx history).
  const overview = html.slice(html.indexOf('id="tab-overview"'), html.indexOf('id="tab-liquidations"'));
  const liquidations = html.slice(html.indexOf('id="tab-liquidations"'), html.indexOf('id="tab-arbitrage"'));
  for (const id of ["candidatesPanel", "approvalPanel", "txHistoryPanel"]) {
    assert.ok(!overview.includes(`id="${id}"`), `${id} must not stay on Overview`);
    assert.ok(liquidations.includes(`id="${id}"`), `${id} must live on the Liquidations page`);
  }
  assert.match(overview, /class="hero"/);
  assert.ok(overview.includes('id="strategyDesk"'), "Overview keeps the Strategy Director");
  // The dispersal: the journey + state strip also moved off Overview
  // onto the Liquidations page.
  for (const id of ["journeySteps", "monitorMetric", "candidateMetric"]) {
    assert.ok(!overview.includes(`id="${id}"`), `${id} must not stay on Overview`);
    assert.ok(liquidations.includes(`id="${id}"`), `${id} must live on the Liquidations page`);
  }
  // The workers' discussion is a read-only showcase. User conversation
  // is only the bottom-right Manager popup, with no presets or other chat.
  assert.ok(overview.includes('id="discussionPanel"'), "discussion showcases on Overview");
  assert.ok(!html.includes('data-discussion-prompt='), "no preset worker prompts");
  assert.ok(!html.includes('id="discussionForm"'), "no direct worker chat composer");
  assert.ok(!html.includes('id="chatAgent"'), "no agent selector");
  assert.ok(html.includes('id="chatPopup"'), "Manager chat popup exists");
  assert.ok(html.includes('id="chatPopupToggle"'), "popup has a toggle");
  assert.ok(!html.includes('class="chat-hint"'), "chat starts empty and contains only live AI messages");
  // Each strategy page has its own live data table.
  const arbitrage = html.slice(html.indexOf('id="tab-arbitrage"'), html.indexOf('id="tab-lending"'));
  assert.ok(arbitrage.includes('id="arbOppsRows"'), "Arbitrage page has its opportunities table");
  assert.ok(html.includes('id="morphoMarketsRows"'), "Lending page has its markets table");
  // Each strategy page has its own video hero and its own live card slot.
  assert.ok(liquidations.includes('src="/videos/tab-liquidations.mp4"'));
  assert.ok(html.includes('src="/videos/tab-arbitrage.mp4"'));
  assert.ok(html.includes('src="/videos/tab-lending.mp4"'));
  for (const id of ["aave_liquidation", "dex_arbitrage", "morpho_lending"]) {
    assert.ok(html.includes(`id="tabCard-${id}"`), `missing card slot for ${id}`);
  }
  assert.ok(html.includes('id="tabHistory-dex_arbitrage"'));
  assert.ok(html.includes('id="tabHistory-morpho_lending"'));
});

test("per-strategy history rows carry a known strategyId, so tabs can filter", () => {
  const model = strategyHistoryModel([
    { id: "p1", strategyId: "dex_arbitrage", status: "PREPARED", pair: "WETH/USDC", createdAt: "2026-11-30T00:00:00Z" },
    { id: "p2", strategyId: "aave_liquidation", status: "VERIFIED_SUCCESS", txHash: `0x${"ab".repeat(32)}`, borrower: `0x${"12".repeat(20)}`, realizedProfitUsd: null, completedAt: "2026-11-30T00:00:00Z" },
    { id: "p3", strategyId: "morpho_lending", status: "REJECTED", marketId: `0x${"34".repeat(20)}`, createdAt: "2026-11-30T00:00:00Z" },
  ], null);
  assert.equal(model.rows.length, 3);
  for (const row of model.rows) {
    assert.ok(STRATEGY_IDS.includes(row.strategyId), `row must carry a known strategyId, got ${row.strategyId}`);
  }
  // The exact filter app.js uses per tab.
  assert.equal(model.rows.filter((r) => r.strategyId === "dex_arbitrage").length, 1);
  assert.equal(model.rows.filter((r) => r.strategyId === "aave_liquidation").length, 1);
  assert.equal(model.rows.filter((r) => r.strategyId === "morpho_lending").length, 1);
  const arbRow = renderStrategyHistoryRow(model.rows.find((r) => r.strategyId === "dex_arbitrage"));
  assert.match(arbRow, /DEX ARBITRAGE/);
  assert.match(arbRow, /WETH\/USDC/);
});

test("app.js wires the tabs: per-strategy cards, filtered history, tab-aware navigation", () => {
  assert.match(appJs, /setTab\(/);
  assert.match(appJs, /initTabs\(\)/);
  assert.match(appJs, /goToPanel\(/);
  // Each strategy card renders into its own tab slot from the same models.
  assert.match(appJs, /tabCard-\$\{model\.strategyId\}/);
  assert.match(appJs, /renderStrategyCard\(model\)/);
  // Each tab's history filters the same model rows by strategyId.
  assert.match(appJs, /tabHistory-\$\{id\}/);
  assert.match(appJs, /rows\.filter\(\(r\) => r\.strategyId === id\)/);
  assert.match(appJs, /renderStrategyHistoryRow/);
  // Journey steps 3-5 and the proposal buttons switch to Liquidations
  // before scrolling to a panel that now lives there.
  assert.match(appJs, /goToPanel\(step\.dataset\.target, step\.dataset\.tab\)/);
  assert.match(appJs, /goToPanel\("approvalPanel", "liquidations"\)/);
  // Hidden-tab videos stay paused; only the visible tab's videos play.
  assert.match(appJs, /syncTabVideos\(\)/);
  assert.match(appJs, /video\.closest\("\.tab-panel\.hidden"\)/);
});

test("desk copy never presents an estimate as realized profit", () => {
  const desk = html.slice(html.indexOf('id="strategyDesk"'), html.indexOf('<main id="app"'));
  assert.match(desk, /RECOMMENDATION — NOT AN EXECUTION|recommendation is never an execution authorization/i);
  assert.match(html, /never realized profit/i);
  // Each tab's history says the same thing the old all-strategy
  // history panel said: only a verified receipt counts as success.
  assert.match(html, /only a verified receipt counts/i);
  // No password field or customer private-key collection.
  assert.equal([...html.matchAll(/<input[^>]*type="password"[^>]*>/gi)].length, 0);
  assert.doesNotMatch(html, /id="autoKeyInput"/);
});

test("app.js wires the dispersal: Aave-only candidates, per-strategy tables, popup chat", () => {
  // The candidates table is Aave-only; arb/morpho candidates render
  // in their own tables from the same snapshot.
  assert.match(appJs, /renderStrategyTables\(monitor\)/);
  assert.match(appJs, /=== "dex_arbitrage"/);
  assert.match(appJs, /=== "morpho_lending"/);
  assert.match(appJs, /String\(c\?\.strategyId \|\| "aave_liquidation"\) === "aave_liquidation"/);
  assert.match(appJs, /arbOppsRows/);
  assert.match(appJs, /morphoMarketsRows/);
  // The desk renders Director + controls even with no cards element.
  assert.doesNotMatch(appJs, /if \(!cardsEl\) return;/);
  // The Manager chat is a popup: toggle remembers the open state.
  assert.match(appJs, /initChatPopup\(\)/);
  assert.match(appJs, /flashloan-chat-open/);
  assert.match(appJs, /chatPopupPanel/);
  // A failed AI reply is shown as a notice and never stored in the thread.
  assert.match(appJs, /response\.aiAnswered === false/);
  // No canned per-agent greetings remain.
  assert.doesNotMatch(appJs, /CHAT_THREAD_PLACEHOLDERS/);
  assert.doesNotMatch(appJs, /I'm ready\. Ask me about strategy/);
});

test("app.js wires the live cross-DEX price comparison matrix", () => {
  // The Arbitrage tab carries one shared-token matrix with four venue columns.
  assert.match(appJs, /loadPrices\(\)/);
  assert.match(appJs, /renderPriceTables\(payload\)/);
  assert.match(appJs, /\/api\/prices/);
  assert.match(appJs, /PRICE_VENUE_IDS = \["uniswap", "pancakeswap", "aerodrome_slipstream", "aerodrome_v2"\]/);
  assert.match(appJs, /priceComparisonRows/);
  assert.match(appJs, /rowsByVenue/);
  assert.match(appJs, /Spot gap|gapText/);
  // Price board refreshes independently at its 30s cache cadence.
  assert.match(appJs, /setInterval\(\(\) => \{ loadPrices\(\)\.catch\(\(\) => \{\}\); \}, 30_000\)/);
  // The route exists and is session-gated like every other desk read.
  assert.ok(srcIndex.includes('url.pathname === "/api/prices"'), "/api/prices must be a real route");
  assert.ok(srcIndex.includes('"/api/prices",'), "/api/prices must be session-gated");
  // A missing price renders "—", never a made-up number.
  assert.match(appJs, /fmtTokenPrice/);
  assert.doesNotMatch(appJs, /priceUsd \|\| [0-9]/);
});

test("app.js fetches the strategies and director routes, which exist in src/index.js", () => {
  assert.match(appJs, /\/api\/strategies/);
  assert.match(appJs, /\/api\/director/);
  assert.ok(srcIndex.includes('"/api/strategies"'), "/api/strategies must be a real route");
  assert.ok(srcIndex.includes('"/api/director"'), "/api/director must be a real route");
  assert.match(appJs, /loadStrategies|renderStrategyDesk/);
  assert.match(appJs, /loadDirector/);
  // Emergency pause reuses the existing kill switch, no new endpoint.
  assert.match(appJs, /\/api\/executor\/auto\/disable/);
  assert.doesNotMatch(appJs, /\/api\/strateg(?:y|ies)\/(enable|disable|pause)/);
  // No new auth mechanism: no localStorage token storage anywhere new.
  assert.doesNotMatch(appJs, /localStorage\.setItem\([^)]*token/i);
  // No operator token anywhere in the UI (owner direction 2026-11-29):
  // desk calls carry the wallet session instead.
  assert.doesNotMatch(appJs, /operatorActionToken|OPERATOR_ACTION_TOKEN/);
  assert.match(appJs, /x-wallet-session/);
});

test("desk CSS exists, reuses the deck theme, and keeps the legibility floor", () => {
  for (const cls of [".strategy-desk", ".strategy-cards", ".strategy-card", ".strat-row", ".est-tag", ".director-panel", ".director-evidence", ".strategy-report-feed", ".strat-history-summary", ".desk-tabs", ".desk-tab", ".tab-hero", ".tab-card-slot", ".venue-chip"]) {
    assert.ok(css.includes(cls), `missing CSS ${cls}`);
  }
  assert.match(css, /\.strategy-cards\s*{[\s\S]*?grid-template-columns:\s*repeat\(3/);
  assert.match(css, /@media \(max-width: 1200px\)[\s\S]*?\.strategy-cards\s*{[\s\S]*?grid-template-columns:\s*1fr/);
  const sizes = [...css.matchAll(/font-size:\s*([\d.]+)px/g)].map((m) => Number(m[1]));
  assert.ok(Math.min(...sizes) >= 13, `smallest font-size is ${Math.min(...sizes)}px, must be >= 13px`);
  assert.ok(!sizes.includes(10) && !sizes.includes(11) && !sizes.includes(12), "no 10/11/12px text remains");
});

test("fmtUsd is only a formatter — it never turns a missing value into money", () => {
  assert.equal(fmtUsd(null), "—");
  assert.equal(fmtUsd(undefined), "—");
  assert.equal(fmtUsd(12.345), "$12.35");
});
