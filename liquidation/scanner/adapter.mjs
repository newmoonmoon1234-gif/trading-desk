// scanner/adapter.mjs
//
// Push client from the local scanner to the Command Center Worker.
//
// Topology (auto-mode-design.md §7): PRIMARY = scanner PUSH. The
// Worker does NOT poll the scanner; the scanner pushes after each
// cycle. The only server in this file is an optional loopback
// GET /v1/health for local checks, bound to 127.0.0.1.
//
//   POST <COMMAND_CENTER_URL>/api/scanner/snapshot
//        Bearer MONITOR_ADAPTER_TOKEN — last completed cycle snapshot
//   POST <COMMAND_CENTER_URL>/api/scanner/prepare
//        Bearer SCANNER_PREP_TOKEN — full prepared proposal (Worker
//        only; the browser never receives calldata from here)
//   POST <COMMAND_CENTER_URL>/api/scanner/submit-tx
//        Bearer SCANNER_PREP_TOKEN — { proposalId, txHash }
//   POST <COMMAND_CENTER_URL>/api/scanner/outcome
//        Bearer SCANNER_PREP_TOKEN — { proposalId, status, ... }
//   GET  <COMMAND_CENTER_URL>/api/scanner/proposal/:id
//        Bearer SCANNER_PREP_TOKEN — scanner learns verified outcomes
//   GET  <COMMAND_CENTER_URL>/api/scanner/scan-request
//        Bearer MONITOR_ADAPTER_TOKEN — poll the rerun-scan flag (never clears it)
//   POST <COMMAND_CENTER_URL>/api/scanner/scan-request/claim
//        Bearer MONITOR_ADAPTER_TOKEN — claim a pending rerun-scan flag (clears it)
//
//   GET  http://127.0.0.1:<ADAPTER_PORT>/v1/health  (loopback only)
//        { status, cycleId, latestBlock, indexedBlock, lag,
//          uptimeSeconds } — never triggers a scan.
//
// Required env:
//   COMMAND_CENTER_URL, MONITOR_ADAPTER_TOKEN, SCANNER_PREP_TOKEN
//   (the old EXECUTION_ADAPTER_TOKEN name is retired — use
//   SCANNER_PREP_TOKEN), ADAPTER_PORT (loopback health server;
//   only started when set — see index.mjs), ADAPTER_HOST (default
//   127.0.0.1; never bind a public interface without a reason).
//
// The adapter serves the last completed snapshot from memory (via the
// getSnapshot function passed in by index.mjs / dashboard.mjs). It
// never triggers a scan from a request, never logs Authorization
// headers, tokens, or full calldata.
//
// No new dependencies: Node built-ins only (global fetch, node:http).

import http from "node:http";
import { readFileSync, writeFileSync, chmodSync, existsSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

const FETCH_TIMEOUT_MS = 15000;

function commandCenterUrl() {
  return (process.env.COMMAND_CENTER_URL || "").replace(/\/+$/, "");
}

function monitorToken() {
  return (process.env.MONITOR_ADAPTER_TOKEN || "").trim();
}

function prepToken() {
  return (process.env.SCANNER_PREP_TOKEN || "").trim();
}

function requireCommandCenter() {
  const url = commandCenterUrl();
  if (!url) {
    throw new Error("COMMAND_CENTER_URL is not configured.");
  }
  return url;
}

async function postJson(path, token, body) {
  const base = requireCommandCenter();
  if (!token) {
    throw new Error(`No adapter token configured for ${path}.`);
  }

  const response = await fetch(`${base}${path}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${token}`
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS)
  });

  // Never echo response bodies into errors: they can carry calldata.
  if (!response.ok) {
    throw new Error(
      `Command Center ${path} failed: HTTP ${response.status}.`
    );
  }

  const text = await response.text();
  if (!text) return {};
  try {
    return JSON.parse(text);
  } catch {
    throw new Error(`Command Center ${path} returned non-JSON.`);
  }
}

async function getJson(path, token) {
  const base = requireCommandCenter();
  if (!token) {
    throw new Error(`No adapter token configured for ${path}.`);
  }

  const response = await fetch(`${base}${path}`, {
    method: "GET",
    headers: { authorization: `Bearer ${token}` },
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS)
  });

  if (!response.ok) {
    throw new Error(
      `Command Center ${path} failed: HTTP ${response.status}.`
    );
  }

  const text = await response.text();
  if (!text) return {};
  try {
    return JSON.parse(text);
  } catch {
    throw new Error(`Command Center ${path} returned non-JSON.`);
  }
}

// Push the last completed cycle's snapshot to the Command Center.
// Call after finishCycle(); throws on transport/HTTP failure so the
// caller can log it — a failed push never fails the scan cycle.
// The payload carries autoKeyPresent (boolean only): whether the
// scanner holds a local auto key — the UI shows "auto ready" from it.
// The key itself is never sent here.
export async function pushSnapshot(snapshot) {
  if (!snapshot || typeof snapshot !== "object") {
    throw new Error("pushSnapshot requires a snapshot object.");
  }
  return postJson("/api/scanner/snapshot", monitorToken(), {
    ...snapshot,
    autoKeyPresent: hasLocalKey()
  });
}

// Push one strategy's discovery batch to the Worker (POST
// /api/scanner/strategy-snapshot, Phase 8/10): the batch is merged
// into the current snapshot without touching the other strategies'
// candidates. Same scanner bearer token as pushSnapshot. A re-sent
// batch for the same (strategyId, cycleId) is acknowledged as a
// duplicate by the Worker, not recorded twice.
export async function pushStrategySnapshot(strategySnapshot) {
  if (!strategySnapshot || typeof strategySnapshot !== "object") {
    throw new Error("pushStrategySnapshot requires a strategy snapshot object.");
  }
  if (!strategySnapshot.strategyId) {
    throw new Error("pushStrategySnapshot requires a strategyId.");
  }
  return postJson("/api/scanner/strategy-snapshot", monitorToken(), strategySnapshot);
}

// Push a prepared proposal (from prepare.mjs) to the Worker for
// validation. The Worker answers with one of:
//   { status: "awaiting_approval", proposalId }   (manual path)
//   { status: "approved", proposalId, transaction } (auto path)
//   { status: "auto_blocked", reason, proposalId }
// The full transaction goes to the Worker ONLY — never to a browser.
export async function pushPrepare(prepPayload) {
  if (!prepPayload || typeof prepPayload !== "object") {
    throw new Error("pushPrepare requires a proposal payload.");
  }
  return postJson("/api/scanner/prepare", prepToken(), prepPayload);
}

// Report a broadcast transaction hash for a proposal. The cycle is
// burned at submission, not at approval (auto-mode-design §3).
export async function submitTx(proposalId, txHash) {
  if (!proposalId || !txHash) {
    throw new Error("submitTx requires proposalId and txHash.");
  }
  return postJson("/api/scanner/submit-tx", prepToken(), {
    proposalId,
    txHash
  });
}

// Report a proposal outcome the scanner learned locally (e.g. from a
// receipt check). The Worker is the authority on verified outcomes;
// this is the scanner-side close-the-loop call.
export async function pushOutcome({
  proposalId,
  status,
  txHash,
  blockNumber,
  receiptStatus
}) {
  if (!proposalId || !status) {
    throw new Error("pushOutcome requires proposalId and status.");
  }
  return postJson("/api/scanner/outcome", prepToken(), {
    proposalId,
    status,
    txHash: txHash ?? null,
    blockNumber: blockNumber ?? null,
    receiptStatus: receiptStatus ?? null
  });
}

// Learn the Worker's verified outcome for a proposal (poll after
// submit, and at cycle start for open proposals). Returns the parsed
// Worker response, e.g. { proposalId, status, txHash, blockNumber,
// receiptStatus }.
export async function getProposalStatus(proposalId) {
  if (!proposalId) {
    throw new Error("getProposalStatus requires a proposalId.");
  }
  return getJson(
    `/api/scanner/proposal/${encodeURIComponent(proposalId)}`,
    prepToken()
  );
}

// Rerun scan (docs/SCANNER-ADAPTER.md §7): the console's RERUN A SCAN
// button sets a flag on the Worker; the scanner polls for it and claims
// it before running a cycle, so a request is consumed exactly once.
// Both are best-effort and never throw: on any failure (old Worker
// without the endpoints, unreachable Worker, missing token) they
// return null and the watch loop just runs its normal cycle.
// Both responses also carry the Manager's current runtime tuning
// (null when the Worker does not send one); the scanner applies it
// (clamped) for the cycle that follows.
export async function pollScanRequest() {
  try {
    const result = await getJson("/api/scanner/scan-request", monitorToken());
    if (!result || typeof result !== "object") return null;
    return {
      requested: result.requested === true,
      requestedAt: typeof result.requestedAt === "string" ? result.requestedAt : null,
      tuning: result.tuning && typeof result.tuning === "object" ? result.tuning : null
    };
  } catch {
    return null;
  }
}

export async function claimScanRequest() {
  try {
    const result = await postJson("/api/scanner/scan-request/claim", monitorToken(), {});
    if (!result || typeof result !== "object") return null;
    return {
      requested: result.requested === true,
      requestedAt: typeof result.requestedAt === "string" ? result.requestedAt : null,
      tuning: result.tuning && typeof result.tuning === "object" ? result.tuning : null
    };
  } catch {
    return null;
  }
}

// --- Manager runtime tuning (clamp) ---------------------------------
// Mirror of the Worker's allow-listed tuning bounds (src/domain/risk.js):
// the Worker re-clamps on its side, so this is defense in depth — the
// scanner never applies an out-of-bounds value, and the watch band can
// never blur the HF < 1.0 liquidation line (min floored at 1.0).
export const DEFAULT_TUNING = Object.freeze({
  scanBatchSize: 1,
  cycleIntervalMs: 30000,
  prioritizeSegments: "all",
  watchHfBand: Object.freeze({ min: 1.0, max: 1.15 }),
  retryBackoffMs: 30000,
  // Per-strategy operational tuning (Phase 1 mirror of risk.js).
  dexArbitrageMaxPairsPerCycle: 5,
  dexArbitrageQuoteTimeoutMs: 3000,
  morphoMaxMarketsPerCycle: 5,
  morphoMarketRefreshMs: 300000
});

export function clampTuning(tuning) {
  const input = tuning && typeof tuning === "object" ? tuning : {};
  const clampInt = (value, fallback, min, max) => {
    const n = Number(value);
    return Number.isFinite(n) ? Math.min(max, Math.max(min, Math.trunc(n))) : fallback;
  };
  const clampFloat = (value, fallback, min, max) => {
    const n = Number(value);
    return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : fallback;
  };
  const min = clampFloat(input.watchHfBand?.min, DEFAULT_TUNING.watchHfBand.min, 1.0, 1.1);
  const max = clampFloat(input.watchHfBand?.max, DEFAULT_TUNING.watchHfBand.max, min + 0.01, 2.0);
  return {
    scanBatchSize: clampInt(input.scanBatchSize, DEFAULT_TUNING.scanBatchSize, 1, 10),
    cycleIntervalMs: clampInt(input.cycleIntervalMs, DEFAULT_TUNING.cycleIntervalMs, 10000, 600000),
    prioritizeSegments: ["all", "near-first", "largest-debt-first"].includes(input.prioritizeSegments)
      ? input.prioritizeSegments
      : DEFAULT_TUNING.prioritizeSegments,
    watchHfBand: { min, max },
    retryBackoffMs: clampInt(input.retryBackoffMs, DEFAULT_TUNING.retryBackoffMs, 5000, 300000),
    dexArbitrageMaxPairsPerCycle: clampInt(input.dexArbitrageMaxPairsPerCycle, DEFAULT_TUNING.dexArbitrageMaxPairsPerCycle, 1, 20),
    dexArbitrageQuoteTimeoutMs: clampInt(input.dexArbitrageQuoteTimeoutMs, DEFAULT_TUNING.dexArbitrageQuoteTimeoutMs, 1000, 10000),
    morphoMaxMarketsPerCycle: clampInt(input.morphoMaxMarketsPerCycle, DEFAULT_TUNING.morphoMaxMarketsPerCycle, 1, 20),
    morphoMarketRefreshMs: clampInt(input.morphoMarketRefreshMs, DEFAULT_TUNING.morphoMarketRefreshMs, 60000, 600000)
  };
}

// --- Auto-mode key handoff (owner's design) --------------------------
// The operator hands the key to the Worker once through the console's
// password field; the Worker stores it only in Executor DO state until
// the scanner claims it once, then deletes its copy. The scanner polls
// this claim endpoint while it holds no local key. On success the key
// is written to the runtime .env as OWNER_PRIVATE_KEY (0600,
// gitignored) and held in memory; the key is never logged, never
// returned, and never written to any other file. When the operator
// removes the key in the console, the claim returns {revoked: true}
// and the scanner drops its local copy.
const KEY_RE = /^0x[0-9a-fA-F]{64}$/;

function envFilePath() {
  return path.join(process.cwd(), ".env");
}

export function hasLocalKey() {
  return Boolean((process.env.OWNER_PRIVATE_KEY || "").trim());
}

export function saveLocalKey(key) {
  const candidate = String(key || "").trim();
  if (!KEY_RE.test(candidate)) throw new Error("Claimed auto key has an invalid format");
  if (/^0x0+$/.test(candidate)) throw new Error("Claimed auto key must not be all zeros");
  const file = envFilePath();
  let lines = [];
  if (existsSync(file)) {
    lines = readFileSync(file, "utf8").split("\n").filter((line) => !line.startsWith("OWNER_PRIVATE_KEY="));
  }
  lines.push(`OWNER_PRIVATE_KEY=${candidate}`);
  writeFileSync(file, `${lines.join("\n").replace(/\n+$/, "")}\n`, { mode: 0o600 });
  chmodSync(file, 0o600);
  process.env.OWNER_PRIVATE_KEY = candidate;
  return true;
}

export function dropLocalKey() {
  const file = envFilePath();
  if (existsSync(file)) {
    const lines = readFileSync(file, "utf8").split("\n").filter((line) => !line.startsWith("OWNER_PRIVATE_KEY="));
    writeFileSync(file, lines.join("\n"), { mode: 0o600 });
    chmodSync(file, 0o600);
  }
  delete process.env.OWNER_PRIVATE_KEY;
  return true;
}

// Single-use claim: returns the parsed Worker response — {key} once,
// {key: null} when nothing is stored, {revoked: true} when the
// operator removed the key — or null on any failure (best-effort).
export async function claimAutoKey() {
  try {
    const result = await postJson("/api/scanner/auto-key/claim", prepToken(), {});
    return result && typeof result === "object" ? result : null;
  } catch {
    return null;
  }
}

// Optional loopback health endpoint for local checks. Serves the last
// completed snapshot's headline fields from memory; never triggers a
// scan. Bound to 127.0.0.1 by default.
export function startHealthServer({
  getSnapshot,
  port = Number(process.env.ADAPTER_PORT || 8787),
  host = process.env.ADAPTER_HOST || "127.0.0.1"
} = {}) {
  const server = http.createServer((request, response) => {
    const send = (statusCode, body) => {
      response.writeHead(statusCode, { "content-type": "application/json" });
      response.end(JSON.stringify(body));
    };

    try {
      const url = new URL(request.url || "/", "http://127.0.0.1");

      if (request.method === "GET" && url.pathname === "/v1/health") {
        const snapshot =
          typeof getSnapshot === "function" ? getSnapshot() : null;
        const latestBlock = snapshot?.latestBlock ?? null;
        const indexedBlock = snapshot?.indexedBlock ?? null;

        return send(200, {
          status: snapshot?.status || "starting",
          cycleId: snapshot?.cycleId ?? null,
          latestBlock,
          indexedBlock,
          lag:
            latestBlock != null && indexedBlock != null
              ? latestBlock - indexedBlock
              : null,
          // Boolean only: whether the scanner holds a local auto key.
          keyPresent: hasLocalKey(),
          uptimeSeconds: Math.floor(process.uptime())
        });
      }

      return send(404, { error: "not_found" });
    } catch {
      return send(500, { error: "internal_error" });
    }
  });

  server.listen(port, host);
  return server;
}

// Standalone use: `node --env-file=.env adapter.mjs` starts only the
// loopback health server (no scanner state — it reports "starting").
// The normal path is in-process: index.mjs imports the push functions
// and shares dashboard.mjs state directly.
if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  const port = Number(process.env.ADAPTER_PORT || 8787);
  const host = process.env.ADAPTER_HOST || "127.0.0.1";
  const server = startHealthServer({ port, host });
  server.on("listening", () => {
    console.log(`[ADAPTER] Loopback health server on http://${host}:${port}/v1/health`);
    console.log("[ADAPTER] Push client only — no scanner state in standalone mode.");
  });
}
