// Operating schedule (Phase 11). Pure module: cadences, job
// coordination, and priority rules shared by the Worker cron
// (src/index.js scheduled handler via ManagerAgent) and the scanner
// cycle loop (scanner/schedule.mjs mirrors this module — change
// cadences in both together).
//
// Rules:
// - One coordination point per job: a job never runs twice at once.
//   A run is recorded (startedAt); a second trigger while a run is
//   live is skipped, and a run older than the job's timeout with no
//   finish is treated as stale and may be re-acquired (the previous
//   run is presumed crashed, never silently retried in parallel).
// - Bounded everything: every job has an interval, a timeout, and a
//   retry limit. The 1-minute Worker cron does NOT mean every
//   external API/RPC is queried every minute — each job runs only
//   when its own cadence is due.
// - Priority NEVER blinds the desk: the Director's recommendation
//   influences resource allocation (a larger share of the pair/market
//   budget) but discovery stays enabled for every enabled strategy.
//   discoveryAllowed() returns true for any enabled strategy
//   regardless of the recommendation.

export const STRATEGY_CADENCES = Object.freeze({
  // Aave borrower scanning runs every scanner cycle (Manager tuning
  // cycleIntervalMs, default 30s) with a bounded per-borrower batch.
  aave_liquidation: Object.freeze({
    discoveryIntervalMs: 30_000,
    quoteRefreshMs: 30_000,
    simulationTimeoutMs: 30_000,
    maxRetries: 2
  }),
  // DEX route discovery runs every scanner cycle too, but each quote
  // is bounded by dexArbitrageQuoteTimeoutMs (default 3s) and the
  // whole pass is bounded by simulationTimeoutMs.
  dex_arbitrage: Object.freeze({
    discoveryIntervalMs: 30_000,
    quoteTimeoutMs: 3_000,
    simulationTimeoutMs: 60_000,
    maxRetries: 1
  }),
  // Morpho market data refreshes at most once per
  // morphoMarketRefreshMs (default 5 minutes); between refreshes the
  // last fetched opportunities are re-pushed as "cached".
  morpho_lending: Object.freeze({
    discoveryIntervalMs: 300_000,
    marketRefreshMs: 300_000,
    simulationTimeoutMs: 30_000,
    maxRetries: 2
  })
});

// Worker cron jobs. The cron ticks every minute; each job below runs
// only when its own interval has elapsed since its last start.
// Intervals are floors, not targets: a job that is still running (or
// crashed without finishing) is never started twice.
export const SCHEDULE_JOBS = Object.freeze({
  monitor_refresh: Object.freeze({ intervalMs: 60_000, timeoutMs: 30_000, maxRetries: 0, description: "Monitor pull refresh (push path is primary; pull only when MONITOR_ADAPTER_URL is configured)" }),
  receipt_reconciliation: Object.freeze({ intervalMs: 60_000, timeoutMs: 60_000, maxRetries: 1, description: "Verify receipts for TX_SUBMITTED proposals" }),
  director_decision: Object.freeze({ intervalMs: 60_000, timeoutMs: 30_000, maxRetries: 0, description: "AI Strategy Director recommendation (one per snapshot batch)" }),
  tuning_decision: Object.freeze({ intervalMs: 60_000, timeoutMs: 30_000, maxRetries: 0, description: "Manager runtime tuning decision (one per cycle)" }),
  health_check: Object.freeze({ intervalMs: 60_000, timeoutMs: 30_000, maxRetries: 0, description: "Self-healing: stale snapshot / repeated refresh failures" }),
  position_health: Object.freeze({ intervalMs: 300_000, timeoutMs: 60_000, maxRetries: 1, description: "Position health + withdrawal monitoring (alerts only, never exits)" }),
  performance_reconciliation: Object.freeze({ intervalMs: 900_000, timeoutMs: 60_000, maxRetries: 1, description: "Fold terminal proposals into strategy history + performance" }),
  task_processing: Object.freeze({ intervalMs: 60_000, timeoutMs: 60_000, maxRetries: 0, description: "Process one queued task per tick + recover stale in_progress tasks" }),
  // Thriving desk: workers challenge one open hypothesis against recent
  // evidence (discussion only; never execution). Cadence keeps cost bounded.
  hypothesis_challenge: Object.freeze({ intervalMs: 300_000, timeoutMs: 90_000, maxRetries: 0, description: "Workers challenge one open thread hypothesis against live snapshot evidence" }),
  // Light per-strategy research council: raises at most one agenda item
  // from pattern signals in the latest strategy snapshots.
  strategy_council: Object.freeze({ intervalMs: 600_000, timeoutMs: 60_000, maxRetries: 0, description: "Strategy research council: promote one investigation into the Manager agenda" })
});

export const SCHEDULE_JOB_IDS = Object.freeze(Object.keys(SCHEDULE_JOBS));

function runsOf(state) {
  return (state && typeof state === "object" ? state : {});
}

/** True when a job's interval has elapsed since its last start. */
export function jobDue(jobId, runs, nowMs = Date.now()) {
  const job = SCHEDULE_JOBS[jobId];
  if (!job) throw new Error(`Unknown scheduled job "${String(jobId)}"`);
  const run = runsOf(runs)[jobId];
  if (!run || !run.startedAt) return true;
  const started = Date.parse(String(run.startedAt));
  if (!Number.isFinite(started)) return true;
  return nowMs - started >= job.intervalMs;
}

/**
 * Try to start a job run. Returns { acquired, runs, reason }.
 * Refuses when the job is not due ("not_due") or a live run is in
 * progress ("already_running"). A run with no finish and a startedAt
 * older than the job timeout is stale: it may be re-acquired
 * ("stale_run_reacquired") — the previous run is presumed crashed.
 * The returned runs object is a new object; callers persist it.
 */
export function acquireJobRun(runs, jobId, nowMs = Date.now()) {
  const job = SCHEDULE_JOBS[jobId];
  if (!job) throw new Error(`Unknown scheduled job "${String(jobId)}"`);
  const current = { ...runsOf(runs) };
  const run = current[jobId];
  if (run && !run.finishedAt) {
    const started = Date.parse(String(run.startedAt));
    if (Number.isFinite(started) && nowMs - started < job.timeoutMs) {
      return { acquired: false, runs: current, reason: "already_running" };
    }
    // Stale: previous run never finished and outlived its timeout.
    current[jobId] = { ...run, startedAt: new Date(nowMs).toISOString(), finishedAt: null, status: "running", staleReacquired: true };
    return { acquired: true, runs: current, reason: "stale_run_reacquired" };
  }
  if (!jobDue(jobId, current, nowMs)) {
    return { acquired: false, runs: current, reason: "not_due" };
  }
  current[jobId] = {
    startedAt: new Date(nowMs).toISOString(),
    finishedAt: null,
    status: "running",
    attempts: Number(run?.attempts || 0) + 1
  };
  return { acquired: true, runs: current, reason: "due" };
}

/** Mark a job run finished (status "ok" | "failed"), preserving its start. */
export function finishJobRun(runs, jobId, nowMs = Date.now(), status = "ok", detail = null) {
  const job = SCHEDULE_JOBS[jobId];
  if (!job) throw new Error(`Unknown scheduled job "${String(jobId)}"`);
  const current = { ...runsOf(runs) };
  const run = current[jobId] || { startedAt: new Date(nowMs).toISOString() };
  current[jobId] = {
    ...run,
    finishedAt: new Date(nowMs).toISOString(),
    status: status === "ok" ? "ok" : "failed",
    detail: detail === null || detail === undefined ? null : String(detail).slice(0, 500)
  };
  return current;
}

/**
 * Discovery is enabled for a strategy whenever the strategy itself
 * is enabled — the Director's recommendation NEVER disables another
 * strategy's discovery. Priority only changes how much of the shared
 * budget a strategy gets (see allocationShare).
 */
export function discoveryAllowed(strategyId, { enabled = true } = {}) {
  if (!Object.keys(STRATEGY_CADENCES).includes(String(strategyId))) return false;
  return enabled === true;
}

/**
 * Share of the shared discovery budget (pair/market slots per cycle)
 * for one strategy. The recommended strategy gets half; the rest
 * split the remainder equally — never zero, so a non-priority
 * strategy is never starved out of discovery. With no recommendation
 * (or "no_action") every enabled strategy shares equally.
 */
export function allocationShare(strategyId, recommendation, enabledIds = Object.keys(STRATEGY_CADENCES)) {
  const ids = enabledIds.filter((id) => Object.keys(STRATEGY_CADENCES).includes(id));
  if (ids.length === 0) return 0;
  if (!ids.includes(String(strategyId))) return 0;
  if (!recommendation || recommendation === "no_action" || !ids.includes(recommendation)) {
    return 1 / ids.length;
  }
  if (String(strategyId) === String(recommendation)) return 0.5;
  if (ids.length === 1) return 1;
  return 0.5 / (ids.length - 1);
}
