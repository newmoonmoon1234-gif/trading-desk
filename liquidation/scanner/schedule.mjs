// Scanner operating schedule (Phase 11). Mirror of the Worker-side
// src/domain/schedule.js cadences + coordination, plus the
// process-local helpers the cycle loop needs (timeout, bounded
// retry with backoff, single-run coordination). Change cadences in
// both files together.
//
// Rules (same as the Worker side):
// - One coordination point per job: a job never runs twice at once.
//   A run older than the job's timeout with no finish is stale and
//   may be re-acquired; it is never run in parallel with itself.
// - Bounded everything: every discovery pass has a timeout and a
//   retry limit. The scanner's watch loop does NOT query every
//   external API/RPC on every cycle without limits — Morpho refreshes
//   at most once per morphoMarketRefreshMs, arb quotes are bounded
//   per quote, and the whole arb pass is bounded by a cycle timeout.
// - Priority NEVER blinds the desk: discoveryAllowed() returns true
//   for any enabled strategy regardless of the Director's
//   recommendation. Priority only changes budget allocation.

export const STRATEGY_CADENCES = Object.freeze({
  aave_liquidation: Object.freeze({
    discoveryIntervalMs: 30_000,
    quoteRefreshMs: 30_000,
    simulationTimeoutMs: 30_000,
    maxRetries: 2
  }),
  dex_arbitrage: Object.freeze({
    discoveryIntervalMs: 30_000,
    quoteTimeoutMs: 3_000,
    simulationTimeoutMs: 60_000,
    maxRetries: 1
  }),
  morpho_lending: Object.freeze({
    discoveryIntervalMs: 300_000,
    marketRefreshMs: 300_000,
    simulationTimeoutMs: 30_000,
    maxRetries: 2
  })
});

// Per-strategy discovery cadences for the scanner cycle loop, in one
// place so the loop cannot silently re-query a slow source every
// cycle. A job is due when `nowMs - lastRunAtMs >= intervalMs`.
export const SCANNER_JOBS = Object.freeze({
  aave_scan: Object.freeze({ intervalMs: 30_000, timeoutMs: 120_000, maxRetries: 2, description: "Aave borrower scan (every watch cycle)" }),
  arb_discovery: Object.freeze({ intervalMs: 30_000, timeoutMs: 60_000, maxRetries: 1, description: "DEX route discovery (every watch cycle, bounded quotes)" }),
  morpho_refresh: Object.freeze({ intervalMs: 300_000, timeoutMs: 30_000, maxRetries: 2, description: "Morpho market refresh (at most once per 5 minutes; cached between refreshes)" }),
  quote_refresh: Object.freeze({ intervalMs: 30_000, timeoutMs: 10_000, maxRetries: 1, description: "Quote refresh inside a discovery pass" }),
  simulation: Object.freeze({ intervalMs: 0, timeoutMs: 30_000, maxRetries: 1, description: "Exact eth_call simulation (per proposal, bounded)" }),
  performance_reconciliation: Object.freeze({ intervalMs: 900_000, timeoutMs: 60_000, maxRetries: 1, description: "Fold terminal proposal outcomes into the scanner history record" })
});

export function discoveryAllowed(strategyId, { enabled = true } = {}) {
  if (!Object.keys(STRATEGY_CADENCES).includes(String(strategyId))) return false;
  return enabled === true;
}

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

/**
 * In-process single-run coordinator: one live run per job id.
 * acquire() returns true when the job may start (no live run, or
 * the live run is stale — started longer than timeoutMs ago).
 * release() marks the run finished. Runs are never retried in
 * parallel: a second acquire while a run is live returns false.
 */
export function createRunCoordinator({ now = () => Date.now() } = {}) {
  const runs = new Map();
  return {
    acquire(jobId, timeoutMs) {
      const run = runs.get(jobId);
      if (run) {
        if (now() - run.startedAtMs < timeoutMs) return false;
        // Stale run: the previous attempt never finished and outlived
        // its timeout. Re-acquire; the old run is presumed crashed.
      }
      runs.set(jobId, { startedAtMs: now(), staleReacquired: Boolean(run) });
      return true;
    },
    release(jobId) {
      runs.delete(jobId);
    },
    isRunning(jobId) {
      return runs.has(jobId);
    },
    runningJobs() {
      return [...runs.keys()];
    }
  };
}

/**
 * Run a promise with a hard timeout. On timeout the promise rejects
 * with an Error naming the job — the caller records the failure and
 * moves on; a slow RPC can never stall the cycle loop.
 */
export async function withTimeout(promise, timeoutMs, jobName = "job") {
  let timer = null;
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(`${jobName} timed out after ${timeoutMs}ms`)), timeoutMs);
      })
    ]);
  } finally {
    if (timer !== null) clearTimeout(timer);
  }
}

/**
 * Bounded retry with exponential backoff: at most maxRetries
 * retries (maxRetries + 1 attempts total), waiting
 * backoffMs * 2^attempt between attempts (capped at maxBackoffMs).
 * The sleep function is injectable for tests. Returns the first
 * success; rethrows the last error when the budget is exhausted.
 * A retry budget is never infinite — a persistently failing source
 * fails the pass, it does not loop forever.
 */
export async function withRetry(fn, { maxRetries = 2, backoffMs = 1000, maxBackoffMs = 30000, sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)) } = {}) {
  let attempt = 0;
  for (;;) {
    try {
      return await fn(attempt);
    } catch (error) {
      if (attempt >= maxRetries) throw error;
      const waitMs = Math.min(backoffMs * 2 ** attempt, maxBackoffMs);
      await sleep(waitMs);
      attempt += 1;
    }
  }
}

/** True when a cadenced job is due, given the last run timestamp (ms). */
export function jobDue(jobId, lastRunAtMs, nowMs = Date.now()) {
  const job = SCANNER_JOBS[jobId];
  if (!job) throw new Error(`Unknown scanner job "${String(jobId)}"`);
  if (lastRunAtMs === null || lastRunAtMs === undefined) return true;
  return nowMs - lastRunAtMs >= job.intervalMs;
}
