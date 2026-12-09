// Autonomous Strategy Desk — pure, DOM-free helpers (Phase 9).
// Mirrors the public/discussion.js pattern: these helpers are imported
// by public/app.js and unit-tested by test/ui-strategies.test.js.
// They never invent numbers: every figure traces to a real backend
// response (GET /api/strategies, GET /api/status, GET /api/director).
// A value the backend does not report is rendered as an honest empty
// state ("Not reported", "No positions yet", "No executions yet"),
// never as zero, never as a guess. Estimated figures are always
// labelled ESTIMATED and are never presented as realized profit.

export const STRATEGY_IDS = ["aave_liquidation", "dex_arbitrage", "morpho_lending"];

export const STRATEGY_META = {
  aave_liquidation: {
    label: "AAVE LIQUIDATIONS",
    short: "AAVE",
    color: "lime",
    description: "Aave V3 liquidation on Base — scanner discovery, Worker validation, wallet approval, receipt verification.",
  },
  dex_arbitrage: {
    label: "DEX ARBITRAGE",
    short: "ARB",
    color: "cyan",
    description: "DEX arbitrage on Base — live discovery across Uniswap V3, PancakeSwap V3, Aerodrome; flash-loan funded.",
  },
  morpho_lending: {
    label: "MORPHO LENDING",
    short: "MORPHO",
    color: "violet",
    description: "Morpho Blue lending — market discovery and ranking; supply/withdraw execution is not built yet.",
  },
  no_action: {
    label: "NO ACTION (WAIT)",
    short: "WAIT",
    color: "grey",
    description: "No strategy clears its floors right now, so the Director recommends waiting.",
  },
};

export function strategyMeta(strategyId) {
  return STRATEGY_META[String(strategyId || "").toLowerCase()] || {
    label: String(strategyId || "UNKNOWN").toUpperCase().replace(/_/g, " "),
    short: "???",
    color: "grey",
    description: "",
  };
}

export function escapeHtml(value) {
  return String(value ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}

export function fmtUsd(value) {
  // Number(null) is 0 — a missing figure must stay "—", never "$0.00".
  if (value == null || value === "") return "—";
  const n = Number(value);
  return Number.isFinite(n) ? n.toLocaleString(undefined, { style: "currency", currency: "USD", maximumFractionDigits: 2 }) : "—";
}

export function fmtInt(value) {
  if (value == null || value === "") return "—";
  const n = Number(value);
  return Number.isFinite(n) ? n.toLocaleString() : "—";
}

/** APY as a fraction (0.0425) -> "4.25%". Null/NaN -> "—". */
export function fmtApy(value) {
  if (value == null || value === "") return "—";
  const n = Number(value);
  return Number.isFinite(n) ? `${(n * 100).toFixed(2)}%` : "—";
}

export function fmtScore(value) {
  if (value == null || value === "") return "—";
  const n = Number(value);
  return Number.isFinite(n) ? n.toFixed(2) : "—";
}

export function fmtClock(ts) {
  if (!ts) return "—";
  const d = new Date(ts);
  return Number.isNaN(d.getTime()) ? "—" : d.toLocaleString(undefined, { year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit" });
}

function fmtAgeParts(ms) {
  if (!Number.isFinite(ms) || ms < 0) return null;
  const s = Math.floor(ms / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ${s % 60}s`;
  const h = Math.floor(m / 60);
  return `${h}h ${m % 60}m`;
}

/**
 * Freshness of a per-strategy snapshot (freshnessMs from the backend).
 * Older than 5 minutes is stale — the Director's own staleness bound.
 * Returns { text, stale } so callers can flag it, never hide it.
 */
export function formatFreshness(freshnessMs) {
  if (freshnessMs == null || !Number.isFinite(Number(freshnessMs))) return { text: "Age unknown", stale: false };
  const ms = Number(freshnessMs);
  const age = fmtAgeParts(ms);
  if (ms > 300000) return { text: `${age} ago · stale (>5m)`, stale: true };
  return { text: `${age} ago`, stale: false };
}

/** Age of a single timestamp (e.g. latest arb quote) relative to now. */
export function formatQuoteAge(ts, nowMs = Date.now()) {
  if (!ts) return { text: "No quotes yet", stale: false, ageMs: null };
  const ms = nowMs - new Date(ts).getTime();
  if (!Number.isFinite(ms) || ms < 0) return { text: "Quote time unknown", stale: false, ageMs: null };
  const age = fmtAgeParts(ms);
  return { text: `${age} ago`, stale: ms > 300000, ageMs: ms };
}

/** Human status label for a per-strategy snapshot status value. */
export function strategyStatusLabel(status) {
  switch (String(status || "").toLowerCase()) {
    case "connected": return "CONNECTED";
    case "active": return "ACTIVE";
    case "error": return "ERROR";
    case "disabled": return "DISABLED";
    case "not_implemented": return "NOT IMPLEMENTED";
    case "not_configured": return "NOT CONFIGURED";
    case "simulation_only": return "SIMULATION ONLY";
    default: return String(status || "UNKNOWN").toUpperCase().replace(/_/g, " ");
  }
}

const AWAITING_STATUSES = new Set([
  "AWAITING_HUMAN_APPROVAL", "awaiting_approval", "BROWSER_WALLET_APPROVAL_REQUIRED",
]);

/**
 * Split the Executor's proposal list (GET /api/status executor.proposals,
 * each tagged with strategyId) into per-strategy counts. Only statuses
 * the backend actually reports are counted; anything else is ignored
 * rather than guessed at.
 */
export function countProposalsByStrategy(proposals) {
  const out = {};
  for (const id of STRATEGY_IDS) out[id] = { prepared: 0, confirmed: 0, failed: 0, rejected: 0, submitted: 0, total: 0 };
  for (const p of Array.isArray(proposals) ? proposals : []) {
    const id = String(p?.strategyId || "aave_liquidation");
    if (!out[id]) continue;
    out[id].total += 1;
    const status = String(p?.status || "");
    if (AWAITING_STATUSES.has(status)) out[id].prepared += 1;
    else if (status === "VERIFIED_SUCCESS") out[id].confirmed += 1;
    else if (status === "VERIFIED_FAILED") out[id].failed += 1;
    else if (status === "REJECTED") out[id].rejected += 1;
    else if (status === "TX_SUBMITTED" || status === "tx_submitted") out[id].submitted += 1;
  }
  return out;
}

/** Best (highest-net) candidate for one strategy, from the monitor snapshot. */
export function bestCandidateFor(candidates, strategyId) {
  let best = null;
  for (const c of Array.isArray(candidates) ? candidates : []) {
    if (String(c?.strategyId || "aave_liquidation") !== strategyId) continue;
    if (c?.netProfitUsd == null) continue; // Number(null) is 0 — never rank a missing figure
    const net = Number(c.netProfitUsd);
    if (!Number.isFinite(net)) continue;
    if (!best || net > Number(best.netProfitUsd)) best = c;
  }
  return best;
}

/**
 * Build the view-model for one strategy card from one /api/strategies
 * entry plus monitor/executor context from /api/status.
 *
 * ctx: { counters, candidates, proposalCounts, lastExecution }
 * Every row is { label, value, kind, note } where kind is one of:
 *   "text" | "count" | "usd-est" | "apy-est" | "empty"
 * kind "empty" is an honest empty state, never a zero. "usd-est" /
 * "apy-est" are estimates and must be rendered with an ESTIMATED tag.
 * Rows the backend cannot supply carry value: null and a note naming
 * the missing field — the renderer shows "Not reported" + the note.
 */
export function strategyCardModel(entry, ctx = {}) {
  const strategyId = String(entry?.strategyId || "");
  const meta = strategyMeta(strategyId);
  const snap = entry?.snapshot || null;
  const counters = ctx.counters || {};
  const counts = (ctx.proposalCounts || {})[strategyId] || { prepared: 0, confirmed: 0, failed: 0, rejected: 0, submitted: 0, total: 0 };
  const freshness = formatFreshness(snap?.freshnessMs ?? null);
  const lastExec = ctx.lastExecution && String(ctx.lastExecution.strategyId || "aave_liquidation") === strategyId
    ? ctx.lastExecution
    : null;

  const base = {
    strategyId,
    label: meta.label,
    short: meta.short,
    color: meta.color,
    description: entry?.description || meta.description,
    status: snap?.status || entry?.status || "unknown",
    statusLabel: strategyStatusLabel(snap?.status || entry?.status),
    implemented: entry?.implemented === true,
    enabled: entry?.enabled === true,
    prepareEnabled: entry?.prepareEnabled === true,
    executionEnabled: entry?.executionEnabled === true,
    hasProposal: entry?.hasProposal === true,
    freshness,
    lastError: snap?.lastError || null,
    riskWarnings: Array.isArray(snap?.riskWarnings) ? snap.riskWarnings : [],
    updatedAt: snap?.updatedAt || null,
    rows: [],
  };

  const row = (label, value, kind, note = null) => ({ label, value, kind, note });

  if (strategyId === "aave_liquidation") {
    base.rows = [
      row("Scanner health", base.statusLabel, "text", snap ? `Snapshot cycle ${snap.cycleId || "—"}` : "No snapshot yet"),
      row("Candidates discovered", snap?.candidateCount ?? null, "count"),
      row("Passing screening", snap?.qualifyingCount ?? null, "count", "Simulation passed + net > $0 after fees"),
      row("Best estimated net opportunity", snap?.topNetProfitUsd ?? null, "usd-est", "Estimate — not realized profit"),
      row("Best estimated gross", snap?.topGrossProfitUsd ?? null, "usd-est", "Estimate — not realized profit"),
      row("Prepared proposals", counts.prepared, "count", "Awaiting operator approval"),
      row("Confirmed executions", counts.confirmed, "count", lastExec ? `Latest verified tx ${String(lastExec.transactionHash || "").slice(0, 10)}…` : "No verified executions recorded"),
    ];
  } else if (strategyId === "dex_arbitrage") {
    const best = bestCandidateFor(ctx.candidates, strategyId);
    const quoteAge = formatQuoteAge(best?.observedAt || best?.updatedAt || null);
    base.rows = [
      row("Scanner health", base.statusLabel, "text", snap?.lastError ? `Discovery error reported` : `Snapshot cycle ${snap?.cycleId || "—"}`),
      row("Venues checked", null, "empty", "Not reported — the backend reports no per-cycle venue count yet"),
      row("Routes checked", null, "empty", "Not reported — the backend reports no per-cycle route count yet"),
      row("Opportunities discovered", snap?.candidateCount ?? null, "count", counters.arbEvaluated != null ? `${fmtInt(counters.arbEvaluated)} evaluated, ${fmtInt(counters.arbRejected)} rejected` : null),
      row("Best estimated net spread", snap?.topNetProfitUsd ?? null, "usd-est", "Estimate — monitor-stage, not exact simulation"),
      row("Latest quote age", best ? quoteAge.text : null, best ? "text" : "empty", best ? `${best.buyVenue || "?"} → ${best.sellVenue || "?"} · ${best.pair || "pair not reported"}` : "No quotes yet"),
      row("Simulation status", best ? String(best.simulationStatus || "not_run") : null, best ? "text" : "empty", best ? "Monitor-stage gas estimate — not exact simulation" : "No opportunity to simulate yet"),
      row("Prepared proposals", counts.prepared, "count", "Dex proposals are rejected by the Executor until Phase 6 (no approved contract)"),
      row("Confirmed executions", counts.confirmed, "count", "No arb executions yet — execution gates are disabled"),
    ];
  } else if (strategyId === "morpho_lending") {
    const best = bestCandidateFor(ctx.candidates, strategyId);
    // The snapshot candidate carries the spot published APY and the
    // sustainable APY, but NOT the 30d/7d historical averages — those
    // live in the Morpho module and are not pushed in the snapshot.
    base.rows = [
      row("Markets monitored", counters.morphoMarketsMonitored ?? null, "count"),
      row("Best qualifying markets", snap?.qualifyingCount ?? null, "count", "Allowlist + score + minimum net yield"),
      row("Best published supply APY (spot)", best?.publishedSupplyApy ?? null, "apy-est", "Spot APY — an estimate, not a realized return"),
      row("Best sustainable supply APY", best?.sustainableSupplyApy ?? null, "apy-est", "Sustainable APY — an estimate, not a realized return"),
      row("Historical supply APY (30d / 7d avg)", null, "empty", "Not reported — discovery does not push APY averages in the snapshot yet"),
      row("Estimated net yield", snap?.estimatedNetYieldApy ?? null, "apy-est", "Estimated realized yield APY — estimate over the $10,000 / 30-day reference, not immediate profit"),
      row("Liquidity status", null, "empty", "Not reported — market liquidity is not pushed in the snapshot yet"),
      row("Current positions", null, "empty", "No positions yet — no Morpho positions exist and no positions endpoint reports any"),
      row("Exit readiness", null, "empty", "Not reported — no positions to exit"),
      row("Realized performance", null, "empty", "No executions yet — Morpho execution is not built (Phase 7)"),
    ];
  } else {
    base.rows = [row("Status", base.statusLabel, "text")];
  }
  return base;
}

/** One factual line per strategy for the transcript area. Computed from the same models — never an agent message. */
export function strategyReportLine(model) {
  const id = model.strategyId;
  if (id === "aave_liquidation") {
    const discovered = model.rows.find((r) => r.label === "Candidates discovered");
    const passing = model.rows.find((r) => r.label === "Passing screening");
    const best = model.rows.find((r) => r.label === "Best estimated net opportunity");
    return `AAVE LIQUIDATIONS — ${discovered?.value ?? "—"} candidates discovered, ${passing?.value ?? "—"} passing screening, best estimated net ${best?.value != null ? fmtUsd(best.value) : "—"} (estimate, not realized).`;
  }
  if (id === "dex_arbitrage") {
    const discovered = model.rows.find((r) => r.label === "Opportunities discovered");
    const best = model.rows.find((r) => r.label === "Best estimated net spread");
    return `DEX ARBITRAGE — ${discovered?.value ?? "—"} opportunities discovered, best estimated net spread ${best?.value != null ? fmtUsd(best.value) : "—"} (estimate, monitor-stage only).`;
  }
  if (id === "morpho_lending") {
    const markets = model.rows.find((r) => r.label === "Markets monitored");
    const qualifying = model.rows.find((r) => r.label === "Best qualifying markets");
    const yieldRow = model.rows.find((r) => r.label === "Estimated net yield");
    return `MORPHO LENDING — ${markets?.value ?? "—"} markets monitored, ${qualifying?.value ?? "—"} qualifying, estimated net yield ${yieldRow?.value != null ? fmtApy(yieldRow.value) : "—"} (estimate, not realized).`;
  }
  return `${model.label} — ${model.statusLabel}.`;
}

function renderCardRow(r) {
  const value = r.kind === "empty" || r.value == null
    ? `<span class="strat-empty">${r.kind === "empty" ? "Not reported" : "—"}</span>`
    : r.kind === "usd-est"
      ? `<span class="strat-value">${escapeHtml(fmtUsd(r.value))}</span> <span class="est-tag">ESTIMATED</span>`
      : r.kind === "apy-est"
        ? `<span class="strat-value">${escapeHtml(fmtApy(r.value))}</span> <span class="est-tag">ESTIMATED</span>`
        : r.kind === "count"
          ? `<span class="strat-value">${escapeHtml(fmtInt(r.value))}</span>`
          : `<span class="strat-value">${escapeHtml(String(r.value))}</span>`;
  return `<div class="strat-row"><span class="strat-row-label">${escapeHtml(r.label)}</span><span class="strat-row-value">${value}${r.note ? `<span class="strat-row-note">${escapeHtml(r.note)}</span>` : ""}</span></div>`;
}

/**
 * Render one strategy card as HTML. Estimates carry an ESTIMATED tag;
 * missing values render "Not reported" with the reason — never a zero.
 */
export function renderStrategyCard(model) {
  const gate = model.executionEnabled
    ? `<span class="status-chip success">EXECUTION ENABLED</span>`
    : model.prepareEnabled
      ? `<span class="status-chip warning">PREPARE ONLY</span>`
      : `<span class="status-chip neutral">EXECUTION DISABLED</span>`;
  const impl = model.implemented ? "" : `<p class="muted tiny">Discovery only — execution for this strategy is not implemented yet.</p>`;
  const warnings = model.riskWarnings.length
    ? `<ul class="strat-warnings">${model.riskWarnings.map((w) => `<li>${escapeHtml(w)}</li>`).join("")}</ul>`
    : "";
  const error = model.lastError ? `<p class="form-error">Discovery error: ${escapeHtml(model.lastError)}</p>` : "";
  return `<article class="strategy-card strat-${escapeHtml(model.color)}" data-strategy="${escapeHtml(model.strategyId)}">
    <div class="strategy-card-head">
      <div><p class="kicker">STRATEGY · ${escapeHtml(model.short)}</p><h3>${escapeHtml(model.label)}</h3></div>
      <span class="status-chip ${model.status === "connected" || model.status === "active" ? "success" : model.status === "error" ? "error" : "neutral"}">${escapeHtml(model.statusLabel)}</span>
    </div>
    <p class="muted small">${escapeHtml(model.description)}</p>
    <div class="strat-rows">${model.rows.map(renderCardRow).join("")}</div>
    ${warnings}${error}${impl}
    <div class="strat-card-foot">
      ${gate}
      <span class="muted tiny">Snapshot ${model.freshness.stale ? "stale · " : ""}${escapeHtml(model.freshness.text)}${model.updatedAt ? ` · ${escapeHtml(fmtClock(model.updatedAt))}` : ""}</span>
      ${model.hasProposal ? `<span class="status-chip warning">PROPOSAL PENDING</span>` : ""}
    </div>
  </article>`;
}

export function strategyDeskEmptyState({ strategiesAvailable, directorAvailable } = {}) {
  const lines = [];
  if (strategiesAvailable === false) lines.push("Strategy data is not available yet — GET /api/strategies did not answer. The desk fills once the backend route is reachable.");
  else lines.push("No strategy data loaded yet — the desk polls /api/strategies with the rest of the deck.");
  if (directorAvailable === false) lines.push("Director data is not available yet — GET /api/director did not answer.");
  lines.push("Nothing here is sample data: every number comes from a live backend response.");
  return lines;
}

export function renderStrategyDesk(models, ctx = {}) {
  if (!Array.isArray(models) || !models.length) {
    const lines = strategyDeskEmptyState(ctx);
    return `<div class="disc-empty">${lines.map((l) => `<p>${escapeHtml(l)}</p>`).join("")}</div>`;
  }
  return models.map((m) => renderStrategyCard(m)).join("");
}

// ---------------------------------------------------------------- Director panel

export function directorRecommendationLabel(recommendation) {
  if (!recommendation) return "NO DECISION YET";
  return strategyMeta(recommendation).label;
}

/**
 * Normalize a GET /api/director payload into a render model.
 * { decision, history } — decision may be null before the first cycle.
 */
export function directorModel(payload) {
  const decision = payload?.decision || null;
  const history = Array.isArray(payload?.history) ? payload.history : [];
  return {
    hasDecision: decision != null,
    recommendation: decision?.recommendation || null,
    recommendationLabel: directorRecommendationLabel(decision?.recommendation),
    reason: decision?.reason || null,
    source: decision?.source || null,
    scores: decision?.scores && typeof decision.scores === "object" ? decision.scores : {},
    evidence: Array.isArray(decision?.evidence) ? decision.evidence : [],
    cycleId: decision?.cycleId || null,
    at: decision?.at || null,
    aiRejected: decision?.aiRejected || null,
    history,
  };
}

export function renderDirectorPanel(model, comparison = null) {
  if (!model.hasDecision) {
    const comparisonBlock = comparison?.rows?.length
      ? `<h3 class="tuning-history-title">Strategy comparison</h3>${renderStrategyComparison(comparison)}`
      : "";
    return `<div class="disc-empty"><p>No Director decision yet — the Manager decides once per snapshot cycle, after the first monitor snapshot lands.</p><p>This panel shows a recommendation only. A recommendation never authorizes a transaction.</p></div>${comparisonBlock}`;
  }
  const scores = STRATEGY_IDS.map((id) => `<div><span>${escapeHtml(strategyMeta(id).short)}</span><strong>${escapeHtml(fmtScore(model.scores[id]))}</strong></div>`).join("");
  const evidence = model.evidence.length
    ? `<ul class="director-evidence">${model.evidence.map((e) => `<li>${escapeHtml(e)}</li>`).join("")}</ul>`
    : `<p class="muted small">No evidence lines were recorded with this decision.</p>`;
  const history = model.history.length
    ? `<ul class="director-history">${model.history.slice(0, 5).map((d) => `<li><span class="muted tiny">${escapeHtml(fmtClock(d.at))} · cycle ${escapeHtml(d.cycleId || "—")} · ${escapeHtml(d.source || "—")}</span><br><strong>${escapeHtml(directorRecommendationLabel(d.recommendation))}</strong> — ${escapeHtml(d.reason || "")}</li>`).join("")}</ul>`
    : `<p class="muted small">No previous decisions recorded yet.</p>`;
  const comparisonBlock = comparison
    ? `<h3 class="tuning-history-title">Strategy comparison</h3>${renderStrategyComparison(comparison)}`
    : "";
  return `<div class="director-recommendation">
      <p class="kicker">RECOMMENDATION — NOT AN EXECUTION</p>
      <div class="director-head"><h3>${escapeHtml(model.recommendationLabel)}</h3><span class="status-chip ${model.recommendation === "no_action" ? "neutral" : "success"}">RECOMMENDATION</span></div>
      <p>${escapeHtml(model.reason || "No reason recorded.")}</p>
      <p class="muted tiny">Source: ${escapeHtml(model.source || "—")}${model.aiRejected ? ` · AI output rejected: ${escapeHtml(model.aiRejected)} — deterministic fallback used` : ""} · Decided ${escapeHtml(fmtClock(model.at))}${model.cycleId ? ` · cycle ${escapeHtml(model.cycleId)}` : ""}</p>
    </div>
    <div class="director-cols">
      <div><p class="eyebrow">SUPPORTING EVIDENCE (SNAPSHOT NUMBERS)</p>${evidence}</div>
      <div><p class="eyebrow">STRATEGY SCORES (0–100)</p><div class="director-scores">${scores}</div>
      <p class="muted tiny">Scores rank strategies that clear their floors; they never override the floors. Aave net > $0 · Dex net > $0 · Morpho estimated yield > 0% APY · data ≤ 5 min old.</p></div>
    </div>
    ${comparisonBlock}
    <h3 class="tuning-history-title">Previous decisions</h3>
    ${history}`;
}

// ---------------------------------------------------------------- Strategy comparison
//
// Side-by-side table for the Director panel (Phase 5): one row per
// strategy from the latest monitor snapshots (top net, qualifying
// counts, status) plus the Director's score for it. Scores come from
// the decision; snapshot numbers come from GET /api/strategies. A
// strategy with no snapshot and no score is left out — never shown
// as zero.

export function strategyComparisonModel(entries, scores) {
  const rows = STRATEGY_IDS.map((id) => {
    const entry = (Array.isArray(entries) ? entries : []).find((e) => e?.strategyId === id);
    const snap = entry?.snapshot || null;
    return {
      strategyId: id,
      label: strategyMeta(id).label,
      score: scores && Number.isFinite(Number(scores[id])) ? Number(scores[id]) : null,
      topNetUsd: snap?.topNetProfitUsd ?? null,
      qualifyingCount: snap?.qualifyingCount ?? null,
      candidateCount: snap?.candidateCount ?? null,
      status: snap?.status || entry?.status || "unknown",
      estimatedNetYieldApy: snap?.estimatedNetYieldApy ?? null
    };
  }).filter((r) => r.score !== null || r.topNetUsd !== null || r.candidateCount !== null);
  rows.sort((a, b) => (b.score ?? -1) - (a.score ?? -1) || (b.topNetUsd ?? -Infinity) - (a.topNetUsd ?? -Infinity));
  return { rows };
}

export function renderStrategyComparison(model) {
  if (!model?.rows?.length) {
    return `<p class="muted small">No strategy snapshots to compare yet — the comparison appears after the first monitor snapshot lands.</p>`;
  }
  const rows = model.rows.map((r) => `<tr>
      <td><strong>${escapeHtml(r.label)}</strong></td>
      <td>${r.score === null ? "—" : escapeHtml(fmtScore(r.score))}</td>
      <td>${r.topNetUsd === null ? "—" : escapeHtml(fmtUsd(r.topNetUsd))}</td>
      <td>${r.qualifyingCount === null || r.candidateCount === null ? "—" : `${escapeHtml(String(r.qualifyingCount))} of ${escapeHtml(String(r.candidateCount))}`}</td>
      <td>${escapeHtml(strategyStatusLabel(r.status))}</td>
    </tr>`).join("");
  return `<table class="comparison-table"><thead><tr><th>Strategy</th><th>Score</th><th>Top net (est.)</th><th>Qualifying</th><th>Status</th></tr></thead><tbody>${rows}</tbody></table>
    <p class="muted tiny">Scores come from the Director decision; top net and qualifying counts come from the latest monitor snapshot. Estimates only — never realized profit.</p>`;
}

// ---------------------------------------------------------------- Strategy history

const TERMINAL_SUCCESS = new Set(["VERIFIED_SUCCESS"]);
const TERMINAL_FAILED = new Set(["VERIFIED_FAILED"]);

/**
 * Null-safe finite number: null / undefined / "" stay null. (Plain
 * Number(null) is 0 — using it here would turn "USD not reported"
 * into a fabricated "$0.00 realized".)
 */
function toFiniteNumber(value) {
  if (value == null || value === "") return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

/**
 * Build the strategy-history model from the Executor's proposal list
 * (GET /api/status executor.proposals, ≤20, strategyId-tagged) plus
 * lastExecution. Realized P&L is summed ONLY over non-null
 * realizedProfitUsd values; when no verified trade reports a USD
 * figure, realizedUsd is null and the UI must say so — the Aave
 * receipt reports profit in debt-token units, not USD, so summing
 * nulls into "$0.00" would be a fabrication. Gas used is summed only
 * over proposals that report receipt gasUsed; the ETH cost of gas is
 * not reported per proposal, so it is never shown as a total.
 */
export function strategyHistoryModel(proposals, lastExecution) {
  const list = Array.isArray(proposals) ? proposals : [];
  const byStrategy = {};
  for (const id of STRATEGY_IDS) {
    byStrategy[id] = { proposals: [], verified: 0, failed: 0, realizedUsd: null, realizedCount: 0, gasUsed: null, gasReported: 0 };
  }
  const seenTx = new Set();
  const rows = [];
  for (const p of list) {
    const id = String(p?.strategyId || "aave_liquidation");
    if (!byStrategy[id]) continue;
    const status = String(p?.status || "");
    const entry = {
      proposalId: p?.id || null,
      strategyId: id,
      status,
      txHash: p?.txHash || p?.transactionHash || null,
      borrower: p?.borrower || null,
      pair: p?.pair || null,
      marketId: p?.marketId || null,
      netProfitUsd: toFiniteNumber(p?.netProfitUsd),
      grossProfitUsd: toFiniteNumber(p?.grossProfitUsd),
      realizedProfitUsd: toFiniteNumber(p?.realizedProfitUsd),
      gasUsed: toFiniteNumber(p?.receipt?.gasUsed ?? p?.gasUsed),
      at: p?.completedAt || p?.submittedAt || p?.createdAt || p?.updatedAt || null,
      mode: p?.mode || null,
    };
    byStrategy[id].proposals.push(entry);
    rows.push(entry);
    if (entry.txHash) seenTx.add(entry.txHash);
    if (TERMINAL_SUCCESS.has(status)) {
      byStrategy[id].verified += 1;
      if (entry.realizedProfitUsd != null) {
        byStrategy[id].realizedUsd = (byStrategy[id].realizedUsd || 0) + entry.realizedProfitUsd;
        byStrategy[id].realizedCount += 1;
      }
    }
    if (TERMINAL_FAILED.has(status)) byStrategy[id].failed += 1;
    if (entry.gasUsed != null) {
      byStrategy[id].gasUsed = (byStrategy[id].gasUsed || 0) + entry.gasUsed;
      byStrategy[id].gasReported += 1;
    }
  }
  // lastExecution is the latest verified trade; include it only when
  // its tx hash is not already in the proposal list (never double-count).
  if (lastExecution?.transactionHash && !seenTx.has(lastExecution.transactionHash)) {
    const id = String(lastExecution.strategyId || "aave_liquidation");
    if (byStrategy[id]) {
      byStrategy[id].verified += 1;
      rows.unshift({
        proposalId: lastExecution.proposalId || null,
        strategyId: id,
        status: String(lastExecution.status || "VERIFIED_SUCCESS"),
        txHash: lastExecution.transactionHash,
        borrower: null, pair: null, marketId: null,
        netProfitUsd: null, grossProfitUsd: null,
        realizedProfitUsd: toFiniteNumber(lastExecution.realizedProfitUsd),
        gasUsed: null,
        at: lastExecution.completedAt || null,
        mode: null,
      });
    }
  }
  return { byStrategy, rows };
}

export function strategyHistorySummaryText(model) {
  return STRATEGY_IDS.map((id) => {
    const s = model.byStrategy[id];
    const realized = s.realizedCount > 0 ? fmtUsd(s.realizedUsd) : "not available in USD";
    return `${strategyMeta(id).short}: ${s.verified} verified · ${s.failed} failed · realized ${realized}`;
  }).join(" · ");
}

export function renderStrategyHistoryRow(entry) {
  const meta = strategyMeta(entry.strategyId);
  const status = entry.status === "VERIFIED_SUCCESS" ? "VERIFIED ✓"
    : entry.status === "VERIFIED_FAILED" ? "FAILED ✗"
    : entry.status === "REJECTED" ? "REJECTED"
    : entry.status === "TX_SUBMITTED" || entry.status === "tx_submitted" ? "SUBMITTED — NOT VERIFIED"
    : entry.status;
  const kind = entry.status === "VERIFIED_SUCCESS" ? "success" : entry.status === "VERIFIED_FAILED" ? "error" : "warning";
  const subject = entry.borrower ? `Borrower ${escapeHtml(String(entry.borrower).slice(0, 7))}…${escapeHtml(String(entry.borrower).slice(-5))}`
    : entry.pair ? escapeHtml(entry.pair)
    : entry.marketId ? `Market ${escapeHtml(String(entry.marketId).slice(0, 12))}…`
    : "—";
  // Basescan links are built ONLY from a real tx hash the backend reported.
  const tx = entry.txHash
    ? `<a class="mono-link" href="https://basescan.org/tx/${escapeHtml(entry.txHash)}" target="_blank" rel="noopener">${escapeHtml(String(entry.txHash).slice(0, 10))}…${escapeHtml(String(entry.txHash).slice(-6))}</a>`
    : "—";
  return `<article class="tx-row">
    <div class="tx-row-head">
      <strong>${escapeHtml(meta.label)}</strong>
      <span class="status-chip ${kind}">${escapeHtml(status)}</span>
      ${entry.mode === "auto" ? '<span class="auto-badge">AUTO</span>' : ""}
      <span class="muted tiny">${entry.at ? escapeHtml(fmtClock(entry.at)) : ""}</span>
    </div>
    <div class="tx-row-grid">
      <div><span>Subject</span><strong>${subject}</strong></div>
      <div><span>Tx hash</span><strong>${tx}</strong></div>
      <div><span>Estimated net (proposal)</span><strong>${entry.netProfitUsd != null ? `${escapeHtml(fmtUsd(entry.netProfitUsd))} (est.)` : "—"}</strong></div>
      <div><span>Realized profit</span><strong>${entry.realizedProfitUsd != null ? escapeHtml(fmtUsd(entry.realizedProfitUsd)) : "— (USD not reported)"}</strong></div>
      <div><span>Gas used</span><strong>${entry.gasUsed != null ? escapeHtml(fmtInt(entry.gasUsed)) : "— (not reported)"}</strong></div>
      <div><span>Proposal</span><strong>${entry.proposalId ? escapeHtml(String(entry.proposalId).slice(0, 10)) + "…" : "—"}</strong></div>
    </div>
  </article>`;
}

export function renderStrategyHistory(model) {
  if (!model || !Array.isArray(model.rows) || !model.rows.length) {
    return `<p class="empty-cell">No strategy trades recorded yet. Prepared proposals, confirmed trades, and failed transactions will appear here once the Executor records them — nothing is shown until it happens.</p>`;
  }
  const perStrategy = STRATEGY_IDS.map((id) => {
    const s = model.byStrategy[id];
    const realized = s.realizedCount > 0
      ? `${fmtUsd(s.realizedUsd)} realized (USD, ${s.realizedCount} trade${s.realizedCount === 1 ? "" : "s"} reporting)`
      : "Realized P&L not available in USD — verified profit is reported in debt-token units, not USD";
    const gas = s.gasReported > 0
      ? `${fmtInt(s.gasUsed)} gas used (${s.gasReported} trade${s.gasReported === 1 ? "" : "s"} reporting; ETH cost not reported)`
      : "Gas expenditure not reported";
    return `<div><span>${escapeHtml(strategyMeta(id).short)}</span><strong>${s.verified} verified · ${s.failed} failed · ${escapeHtml(realized)} · ${escapeHtml(gas)}</strong></div>`;
  }).join("");
  return `<div class="strat-history-summary">${perStrategy}</div>${model.rows.map(renderStrategyHistoryRow).join("")}`;
}
