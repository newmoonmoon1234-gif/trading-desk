import { appendFile, mkdir } from "node:fs/promises";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const DATA_DIR = resolve(process.env.BOT_DATA_DIR || "./data");
const HISTORY_FILE = resolve(DATA_DIR, "scanner-history.jsonl");
const SCANNER_NOTE_FILE = resolve(DATA_DIR, "scanner-note.txt");

// Short factual scanner note for the workers' discussion chat, read
// fresh on every snapshot so the strategy can be updated without a
// restart (write data/scanner-note.txt, one sentence, or set the
// SCANNER_NOTE env var). The Worker preserves it and the Monitor
// surfaces it verbatim in the discussion. An explicit setScannerNote()
// call (used when the scanner changes strategy mid-run) wins over the
// file/env note. Never a secret — capped at 280 chars here, 500 at the
// Worker.
function readScannerNote() {
  try {
    const fromFile = readFileSync(SCANNER_NOTE_FILE, "utf8").replace(/\s+/g, " ").trim();
    if (fromFile) return fromFile.slice(0, 280);
  } catch { /* no note file — fall through */ }
  const fromEnv = String(process.env.SCANNER_NOTE || "").replace(/\s+/g, " ").trim();
  return fromEnv ? fromEnv.slice(0, 280) : null;
}
const TTY = Boolean(
  process.stdout.isTTY &&
  process.env.NO_COLOR === undefined &&
  process.env.DASHBOARD_PLAIN !== "1"
);

const C = {
  reset: "\x1b[0m",
  bold: "\x1b[1m",
  dim: "\x1b[2m",
  cyan: "\x1b[36m",
  blue: "\x1b[34m",
  green: "\x1b[32m",
  yellow: "\x1b[33m",
  red: "\x1b[31m",
  white: "\x1b[37m"
};

const paint = (name, value) =>
  TTY ? `${C[name] || ""}${value}${C.reset}` : String(value);

const state = {
  startedAt: Date.now(),
  cycle: 0,
  cycleId: null,
  cycleStartedAt: null,
  cycleCompletedAt: null,
  indexedBlock: null,
  totalBorrowers: null,
  totalDiscovered: null,
  lastError: null,
  lastErrorAt: null,
  adapterMode: "ADAPTER / BROWSER-WALLET APPROVAL",
  snapshot: null,
  status: "STARTING",
  message: "Initializing scanner",
  block: null,
  discoveryMode: "Not established",
  borrowersLoaded: 0,
  checked: 0,
  near: 0,
  pairs: 0,
  simPassed: 0,
  simFailed: 0,
  eModeSkipped: 0,
  scannerNote: null,
  operatorEth: "unavailable",
  bestNetUsd: null,
  bestGrossUsd: null,
  bestGasUsd: null,
  candidates: [],
  lastCycleAt: null,
  recent: [],
  logWarning: null,
  totals: {
    cycles: 0,
    checked: 0,
    near: 0,
    pairs: 0,
    simPassed: 0,
    simFailed: 0,
    eModeSkipped: 0
  }
};

let lastRender = 0;

function duration(ms) {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  const hours = Math.floor(seconds / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  const remainder = seconds % 60;

  return `${String(hours).padStart(2, "0")}:` +
    `${String(minutes).padStart(2, "0")}:` +
    `${String(remainder).padStart(2, "0")}`;
}

function usd(value) {
  return Number.isFinite(value) ? `$${value.toFixed(4)}` : "n/a";
}

function shorten(value) {
  if (!value) return "n/a";
  const text = String(value);
  return text.length > 18
    ? `${text.slice(0, 9)}...${text.slice(-6)}`
    : text;
}

function statusColor() {
  if (state.status === "ERROR") return "red";
  if (state.status === "SCANNING") return "yellow";
  if (state.status === "WAITING") return "blue";
  return "green";
}

function renderDashboard(force = false) {
  const now = Date.now();

  if (!force && now - lastRender < 650) return;
  if (!TTY && !force) return;

  lastRender = now;

  if (TTY) {
    process.stdout.write("\x1b[2J\x1b[H");
  }

  const lines = [];
  const rule = "============================================================";

  lines.push(paint("cyan", rule));
  lines.push(
    paint("bold", "  BASE AAVE LIQUIDATION BOT") +
    paint("dim", "  |  LIVE MONITOR")
  );
  lines.push(paint("cyan", rule));
  lines.push(
    `  MODE       ${paint("yellow", "READ-ONLY")}` +
    `     EXECUTION ${paint(state.adapterMode === "AUTO" ? "red" : "yellow", state.adapterMode)}`
  );
  lines.push(
    `  STATUS     ${paint(statusColor(), state.status)}` +
    `     ${state.message}`
  );
  lines.push(
    `  UPTIME     ${duration(now - state.startedAt)}` +
    `     CYCLE ${state.cycleId || state.cycle}` +
    `     LAST ${state.lastCycleAt || "not completed"}`
  );
  lines.push(paint("dim", rule));
  lines.push(paint("bold", "  NETWORK"));
  lines.push(
    `  Chain      Base mainnet (8453)` +
    `     Block ${state.block ?? "pending"}`
  );
  lines.push(
    `  Indexed    ${state.indexedBlock ?? "pending"}` +
    `     Lag ${state.block != null && state.indexedBlock != null ? state.block - state.indexedBlock : "n/a"} blocks`
  );
  lines.push(`  Discovery  ${state.discoveryMode}`);
  lines.push(`  Gas wallet ${state.operatorEth} ETH`);
  lines.push(paint("dim", rule));
  lines.push(paint("bold", "  CURRENT SCAN"));
  lines.push(
    `  Borrowers  ${state.checked.toLocaleString()} checked` +
    ` / ${state.borrowersLoaded.toLocaleString()} loaded`
  );
  lines.push(`  Near HF    ${state.near}`);
  lines.push(`  Pairs      ${state.pairs} quoted liquidation pairs`);
  lines.push(
    `  Gas estimate ${paint("green", String(state.simPassed) + " passed")}` +
    `  ${paint("red", String(state.simFailed) + " failed")}`
  );
  lines.push(paint("dim", rule));
  lines.push(paint("bold", "  BEST CURRENT ESTIMATE"));
  lines.push(`  Gross      ${usd(state.bestGrossUsd)}`);
  lines.push(`  Gas        ${usd(state.bestGasUsd)}`);
  lines.push(`  Indicative ${paint("yellow", usd(state.bestNetUsd))} pre-L1 fee`);
  lines.push(
    paint("dim", "  Estimates only. Not confirmed trades or realized profit.")
  );

  if (state.candidates.length) {
    lines.push(paint("dim", rule));
    lines.push(paint("bold", "  TOP QUOTED CANDIDATES"));

    for (const item of state.candidates.slice(0, 4)) {
      const sim = item.simulationPassed
        ? paint("green", "ESTIMATE OK")
        : paint("red", "ESTIMATE FAILED");
      const profit = Number.isFinite(item.netUsd)
        ? usd(item.netUsd)
        : "net unavailable";

      lines.push(
        `  ${shorten(item.borrower)}  ` +
        `${item.collateral}/${item.debt}  ` +
        `HF ${item.healthFactor}  ` +
        `${profit}  ${sim}`
      );
      if (item.simulationError) {
        lines.push(
          paint("red", `    Reason: ${String(item.simulationError).replace(/\\s+/g, " ").slice(0, 180)}`)
        );
      }
    }
  }

  lines.push(paint("dim", rule));
  lines.push(paint("bold", "  CUMULATIVE MONITORING TOTALS"));
  lines.push(
    `  Cycles ${state.totals.cycles}` +
    `  | Checked ${state.totals.checked.toLocaleString()}` +
    `  | Near ${state.totals.near}`
  );
  lines.push(
    `  Pairs ${state.totals.pairs}` +
    `  | Sim passed ${state.totals.simPassed}` +
    `  | Sim failed ${state.totals.simFailed}`
  );
  lines.push(
    `  Realized profit ${paint("green", "$0.00")}` +
    paint("dim", "  | No transactions have been sent")
  );
  lines.push(paint("dim", rule));
  lines.push(paint("bold", "  RECENT ACTIVITY"));

  if (!state.recent.length) {
    lines.push("  Waiting for first scanner event...");
  } else {
    for (const event of state.recent.slice(0, 5)) {
      lines.push(`  ${event}`);
    }
  }

  if (state.logWarning) {
    lines.push(paint("red", `  HISTORY WARNING: ${state.logWarning}`));
  }

  lines.push(paint("dim", rule));
  lines.push(`  History: ${HISTORY_FILE}`);
  lines.push(paint("dim", "  Ctrl+C to stop the watch process"));
  lines.push("");

  process.stdout.write(lines.join("\n") + "\n");
}

export async function logDashboardEvent(type, details = {}) {
  const event = {
    timestamp: new Date().toISOString(),
    type,
    ...details
  };

  try {
    await mkdir(DATA_DIR, { recursive: true });
    await appendFile(
      HISTORY_FILE,
      JSON.stringify(event) + "\n",
      { encoding: "utf8", mode: 0o600 }
    );
  } catch (error) {
    state.logWarning = String(error.message || error).slice(0, 140);
  }

  let summary = details.message ||
    details.borrower ||
    details.status ||
    "";

  if (!summary) {
    summary = JSON.stringify(details).slice(0, 110);
  }

  state.recent.unshift(
    `${new Date().toLocaleTimeString()}  ${type}: ${String(summary).slice(0, 110)}`
  );
  state.recent = state.recent.slice(0, 8);
  renderDashboard(false);
}

export function formatCycleId(date, seq) {
  const d = date instanceof Date ? date : new Date(date);
  const pad = (n, len = 2) => String(n).padStart(len, "0");
  return (
    `scan-${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}` +
    `-${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}${pad(d.getUTCSeconds())}` +
    `-${pad(seq, 2)}`
  );
}

export async function beginCycle({ discoveryMode, cycleId, adapterMode }) {
  state.cycle++;
  // cycleId is normally supplied by the caller (persisted sequence from
  // the proposal store — see prepare.mjs nextCycleId). Fall back to the
  // in-memory per-process counter so a cycle id always exists.
  state.cycleId = cycleId || formatCycleId(new Date(), state.cycle);
  state.cycleStartedAt = new Date().toISOString();
  state.cycleCompletedAt = null;
  state.indexedBlock = null;
  state.totalBorrowers = null;
  state.totalDiscovered = null;
  if (adapterMode) state.adapterMode = adapterMode;
  state.status = "SCANNING";
  state.message = "Connecting to Base and validating contracts";
  state.discoveryMode = discoveryMode || "Unknown";
  state.block = null;
  state.borrowersLoaded = 0;
  state.checked = 0;
  state.near = 0;
  state.pairs = 0;
  state.simPassed = 0;
  state.simFailed = 0;
  state.bestNetUsd = null;
  state.bestGrossUsd = null;
  state.bestGasUsd = null;
  state.candidates = [];

  await logDashboardEvent("cycle_started", {
    cycle: state.cycle,
    cycleId: state.cycleId,
    cycleStartedAt: state.cycleStartedAt,
    discoveryMode: state.discoveryMode
  });

  renderDashboard(true);
}

export function updateDashboard(patch = {}, force = false) {
  Object.assign(state, patch);
  renderDashboard(force);
}

export async function finishCycle(metrics) {
  state.status = "SCAN COMPLETE";
  state.message = "Cycle finished; no transactions broadcast";
  const completedAt = metrics.cycleCompletedAt || new Date().toISOString();

  state.lastCycleAt = new Date().toLocaleTimeString();

  // Attach the cycle's rpc head as each candidate's sourceBlock and an
  // ISO timestamp, unless the caller already recorded them.
  if (Array.isArray(metrics.candidates)) {
    for (const candidate of metrics.candidates) {
      if (candidate.sourceBlock == null) {
        candidate.sourceBlock = metrics.block ?? state.block ?? null;
      }
      if (!candidate.updatedAt) candidate.updatedAt = completedAt;
    }
  }

  Object.assign(state, metrics);

  state.cycleCompletedAt = completedAt;
  if (metrics.cycleId) state.cycleId = metrics.cycleId;

  state.totals.cycles++;
  state.totals.checked += Number(metrics.checked || 0);
  state.totals.near += Number(metrics.near || 0);
  state.totals.pairs += Number(metrics.pairs || 0);
  state.totals.simPassed += Number(metrics.simPassed || 0);
  state.totals.simFailed += Number(metrics.simFailed || 0);
  state.totals.eModeSkipped += Number(metrics.eModeSkipped || 0);

  // Snapshot the completed cycle for the adapter (push client) to serve.
  state.snapshot = buildSnapshot(state);

  await logDashboardEvent("cycle_complete", {
    cycle: state.cycle,
    cycleId: state.cycleId,
    cycleCompletedAt: state.cycleCompletedAt,
    block: state.block,
    indexedBlock: state.indexedBlock,
    totalBorrowers: state.totalBorrowers,
    totalDiscovered: state.totalDiscovered,
    discoveryMode: state.discoveryMode,
    borrowersLoaded: state.borrowersLoaded,
    checked: state.checked,
    near: state.near,
    pairs: state.pairs,
    simPassed: state.simPassed,
    simFailed: state.simFailed,
    operatorEth: state.operatorEth,
    bestNetUsd: state.bestNetUsd,
    candidates: state.candidates
  });

  renderDashboard(true);
}

export async function failCycle(error) {
  const message = String(error?.shortMessage || error?.message || error)
    .slice(0, 220);

  state.status = "ERROR";
  state.message = message;
  state.lastError = message;
  state.lastErrorAt = new Date().toISOString();

  // The last completed snapshot stays servable, but is now degraded.
  if (state.snapshot) state.snapshot.status = "degraded";

  await logDashboardEvent("cycle_error", {
    cycle: state.cycle,
    cycleId: state.cycleId,
    message
  });

  renderDashboard(true);
}

export async function setDashboardStatus(status, message) {
  state.status = status;
  state.message = message;
  await logDashboardEvent("status", { status, message });
  renderDashboard(true);
}

// --- Monitor snapshot (served/pushed by scanner/adapter.mjs) --------
// NOTE on simulationStatus: a monitor-stage "passed" means the gas
// estimate in analyzePair passed. It is NOT the exact, prepare-stage
// simulation (fresh quote + fee solve + eth_call) that buildProposal
// performs — only a candidate that passed preparation may be treated
// as exactly simulated. The adapter/UI must not present "passed" here
// as a verified simulation.
function mapSnapshotCandidate(candidate) {
  // Arbitrage candidates carry no borrower or health factor; they
  // carry the pair, venues, quote evidence and flash-loan economics.
  // They flow through the same snapshot so the Monitor can group them
  // by strategyId — the Worker validator normalizes them again.
  if (String(candidate.strategyId || "") === "dex_arbitrage") {
    return {
      id: candidate.id ?? null,
      strategyId: "dex_arbitrage",
      borrower: null,
      healthFactor: null,
      debtUsd: 0,
      collateralUsd: 0,
      grossProfitUsd: candidate.grossProfitUsd ?? candidate.grossUsd ?? null,
      netProfitUsd: candidate.netProfitUsd ?? candidate.netUsd ?? null,
      sourceBlock: candidate.sourceBlock ?? null,
      sourceTimestamp: candidate.updatedAt ?? null,
      debtAsset: null,
      debtSymbol: null,
      collateralAsset: null,
      collateralSymbol: null,
      simulationStatus: candidate.simulationStatus || "not_run",
      updatedAt: candidate.updatedAt ?? null,
      pair: candidate.pair ?? null,
      direction: candidate.direction ?? null,
      buyVenue: candidate.buyVenue ?? null,
      sellVenue: candidate.sellVenue ?? null,
      tokenIn: candidate.tokenIn ?? null,
      tokenOut: candidate.tokenOut ?? null,
      amountIn: candidate.amountIn ?? candidate.flashloanAmount ?? null,
      amountInUsd: candidate.amountInUsd ?? null,
      flashloanAmount: candidate.flashloanAmount ?? null,
      flashloanPremiumWei: candidate.flashloanPremiumWei ?? candidate.premium ?? null,
      minRepayWei: candidate.minRepayWei ?? candidate.minRepay ?? null,
      slippageBps: candidate.slippageBps ?? null,
      slippageAllowanceUsd: candidate.slippageAllowanceUsd ?? null,
      gasUsd: candidate.gasUsd ?? null,
      gasEth: candidate.gasEth ?? null,
      estimatedDexFeeUsd: candidate.estimatedDexFeeUsd ?? null,
      quoteBlock: candidate.quoteBlock ?? candidate.sourceBlock ?? null,
      observedAt: candidate.observedAt ?? candidate.updatedAt ?? null,
      legs: Array.isArray(candidate.legs) ? candidate.legs : [candidate.leg1, candidate.leg2].filter(Boolean),
      simulation: candidate.simulation && typeof candidate.simulation === "object" ? candidate.simulation : null
    };
  }
  // Morpho candidates carry no borrower or health factor; they carry
  // a market id, ranking score, APYs and a qualifies flag. They flow
  // through the same snapshot so the Monitor can group them by
  // strategyId — the Worker validator normalizes them again. The
  // gross/net USD figures are reference-size estimates (APY applied
  // to the max-supply reference principal over the holding period),
  // never realized profit.
  if (String(candidate.strategyId || "") === "morpho_lending") {
    return {
      id: candidate.id ?? candidate.selector ?? null,
      strategyId: "morpho_lending",
      borrower: null,
      healthFactor: null,
      debtUsd: 0,
      collateralUsd: 0,
      grossProfitUsd: candidate.grossProfitUsd ?? 0,
      netProfitUsd: candidate.netProfitUsd ?? 0,
      sourceBlock: candidate.sourceBlock ?? null,
      sourceTimestamp: candidate.updatedAt ?? null,
      debtAsset: candidate.loanToken ?? null,
      debtSymbol: null,
      collateralAsset: candidate.collateralToken ?? null,
      collateralSymbol: null,
      simulationStatus: "not_run",
      updatedAt: candidate.updatedAt ?? null,
      marketId: candidate.marketId ?? null,
      selector: candidate.selector ?? null,
      loanToken: candidate.loanToken ?? null,
      collateralToken: candidate.collateralToken ?? null,
      oracleAddress: candidate.oracleAddress ?? null,
      irmAddress: candidate.irmAddress ?? null,
      lltv: candidate.lltv ?? null,
      score: candidate.score ?? null,
      rank: candidate.rank ?? null,
      publishedSupplyApy: candidate.publishedSupplyApy ?? null,
      sustainableSupplyApy: candidate.sustainableSupplyApy ?? null,
      estimatedRealizedYieldApy: candidate.estimatedRealizedYieldApy ?? null,
      estimatedNetYieldApy: candidate.estimatedNetYieldApy ?? candidate.estimatedRealizedYieldApy ?? null,
      // Phase 8/9: historical APY averages, liquidity, and exit
      // readiness — the values the Morpho module actually computed.
      // Null when the discovery pass did not report them, never
      // invented. The Worker validator preserves them verbatim.
      supplyApyAverages: candidate.supplyApyAverages && typeof candidate.supplyApyAverages === "object"
        ? { avg7d: candidate.supplyApyAverages.avg7d ?? candidate.supplyApy?.avg7d ?? null, avg30d: candidate.supplyApyAverages.avg30d ?? candidate.supplyApy?.avg30d ?? null }
        : (candidate.supplyApy && typeof candidate.supplyApy === "object"
          ? { avg7d: candidate.supplyApy.avg7d ?? null, avg30d: candidate.supplyApy.avg30d ?? null }
          : null),
      utilization: candidate.utilization ?? null,
      liquidity: candidate.liquidity && typeof candidate.liquidity === "object" ? candidate.liquidity : null,
      liquidityStatus: candidate.liquidityStatus ?? null,
      exitReadiness: candidate.exitReadiness ?? null,
      qualifies: candidate.qualifies === true,
      riskClassification: candidate.riskClassification ?? null,
      confidence: candidate.confidence ?? null
    };
  }
  return {
    id: candidate.id ?? null,
    borrower: candidate.borrower,
    healthFactor:
      typeof candidate.healthFactor === "number"
        ? candidate.healthFactor
        : Number(candidate.healthFactor),
    debtUsd: candidate.debtUsd ?? null,
    collateralUsd: candidate.collateralUsd ?? null,
    grossProfitUsd: candidate.grossUsd ?? null,
    netProfitUsd: candidate.netUsd ?? null,
    sourceBlock: candidate.sourceBlock ?? null,
    sourceTimestamp: candidate.updatedAt ?? null,
    debtAsset: candidate.debtAsset,
    debtSymbol: candidate.debt ?? null,
    collateralAsset: candidate.collateralAsset,
    collateralSymbol: candidate.collateral ?? null,
    simulationStatus: candidate.simulationStatus || (candidate.simulationPassed ? "passed" : "failed"),
    updatedAt: candidate.updatedAt ?? null
  };
}

function buildSnapshot(snapshotState) {
  const candidates = (snapshotState.candidates || []).map(
    mapSnapshotCandidate
  );
  const latestBlock = snapshotState.block ?? null;
  const indexedBlock = snapshotState.indexedBlock ?? null;

  return {
    chainId: 8453,
    cycleId: snapshotState.cycleId,
    status: snapshotState.status === "ERROR" ? "degraded" : "connected",
    latestBlock,
    indexedBlock,
    indexerLagBlocks:
      latestBlock != null && indexedBlock != null
        ? latestBlock - indexedBlock
        : null,
    updatedAt:
      snapshotState.cycleCompletedAt || new Date().toISOString(),
    cycleStartedAt: snapshotState.cycleStartedAt || null,
    cycleCompletedAt: snapshotState.cycleCompletedAt || null,
    counters: {
      borrowersIndexed: snapshotState.totalBorrowers ?? null,
      borrowersDiscovered: snapshotState.totalDiscovered ?? null,
      borrowersChecked: snapshotState.checked,
      liquidatable: snapshotState.pairs,
      nearLiquidation: snapshotState.near,
      simulationPassed: snapshotState.simPassed,
      simulationFailed: snapshotState.simFailed,
      eModeSkipped: snapshotState.eModeSkipped ?? 0,
      // Dex arbitrage discovery health for this cycle (Phase 2):
      // "ok" | "error" | "disabled" | "not_run". The Monitor reads
      // this to report the dex_arbitrage per-strategy status.
      arbStatus: snapshotState.arbStatus ?? "not_run",
      arbCandidates: snapshotState.arbCandidates ?? 0,
      arbEvaluated: snapshotState.arbEvaluated ?? 0,
      arbRejected: snapshotState.arbRejected ?? 0,
      arbError: snapshotState.arbError ?? null,
      // Phase 8/9: per-cycle venue/route counts from the arb pass.
      arbVenuesChecked: snapshotState.arbVenuesChecked ?? null,
      arbRoutesChecked: snapshotState.arbRoutesChecked ?? null,
      // Morpho Blue lending discovery health for this cycle (Phase 4/5):
      // "ok" | "cached" | "error" | "disabled" | "not_run". The Monitor
      // reads this to report the morpho_lending per-strategy status.
      morphoStatus: snapshotState.morphoStatus ?? "not_run",
      morphoCandidates: snapshotState.morphoCandidates ?? 0,
      morphoMarketsMonitored: snapshotState.morphoMarketsMonitored ?? 0,
      morphoError: snapshotState.morphoError ?? null
    },
    // Short factual note the scanner sends when it changes strategy
    // (e.g. widening coverage). The Worker surfaces it verbatim in
    // the workers' discussion. Never a secret — capped at 500 chars.
    // An explicit setScannerNote() wins; otherwise the note file / env
    // (readScannerNote) supplies it fresh on every snapshot.
    scannerNote: snapshotState.scannerNote ?? readScannerNote(),
    bestCandidate: candidates[0] || null,
    candidates
  };
}

// Last completed cycle's snapshot (never triggers a scan). Before the
// first completed cycle, a "starting" snapshot with empty counters.
export function getSnapshot() {
  if (state.snapshot) return state.snapshot;

  return {
    chainId: 8453,
    cycleId: state.cycleId,
    status: state.status === "ERROR" ? "degraded" : "starting",
    latestBlock: state.block ?? null,
    indexedBlock: state.indexedBlock ?? null,
    indexerLagBlocks: null,
    updatedAt: new Date().toISOString(),
    cycleStartedAt: state.cycleStartedAt || null,
    cycleCompletedAt: null,
    counters: {
      borrowersIndexed: state.totalBorrowers ?? null,
      borrowersDiscovered: state.totalDiscovered ?? null,
      borrowersChecked: 0,
      liquidatable: 0,
      nearLiquidation: 0,
      simulationPassed: 0,
      simulationFailed: 0,
      eModeSkipped: 0,
      arbStatus: "not_run",
      arbCandidates: 0,
      arbEvaluated: 0,
      arbRejected: 0,
      arbError: null,
      arbVenuesChecked: null,
      arbRoutesChecked: null,
      morphoStatus: "not_run",
      morphoCandidates: 0,
      morphoMarketsMonitored: 0,
      morphoError: null
    },
    scannerNote: state.scannerNote ?? readScannerNote(),
    bestCandidate: null,
    candidates: []
  };
}

/**
 * Set (or clear, with null/empty) the scanner's strategy note. The
 * note rides the next snapshot to the Worker, which appends it verbatim
 * to the workers' discussion. It persists until changed — the scanner
 * sets a new note when it changes strategy and clears it when the
 * strategy reverts. Never put a secret in it.
 */
export function setScannerNote(note) {
  const value = typeof note === "string" && note.trim() ? note.trim().slice(0, 500) : null;
  state.scannerNote = value;
  if (state.snapshot) state.snapshot.scannerNote = value;
  return value;
}

export function getCycleId() {
  return state.cycleId;
}

export function getAdapterMode() {
  return state.adapterMode;
}
