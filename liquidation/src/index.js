import { fetchLivePrices } from "./domain/prices.js";
import { getAgentByName } from "agents";
import { ManagerAgent, MonitorAgent, ExecutorAgent, OperationsRoom, runCycleDiscussion } from "./agents.js";
import { createDefaultRegistry } from "./domain/strategies.js";
import { SCHEDULE_JOB_IDS } from "./domain/schedule.js";
import { normalizeWalletAddress, WALLET_ACCOUNT_ACTIVITY_TYPES } from "./domain/wallet-accounts.js";
import { isOperatorAddress } from "./domain/operator-auth.js";
import { handleMcpRequest } from "./mcp.js";
import { generateMcpToken, hashMcpToken } from "./domain/mcp-token.js";
import { ScannerContainer } from "./scanner-container.js";

export { ManagerAgent, MonitorAgent, ExecutorAgent, OperationsRoom, ScannerContainer };

// Access model (owner direction 2026-11-29 — this replaces the old
// open console + shared-secret model; see AGENTS.md):
// - Nobody uses the desk without logging in. The desk opens only
//   after a wallet connects and signs a login challenge (SIWE-lite);
//   the server issues a per-wallet session token, and every desk
//   data/action endpoint refuses requests without a valid session.
//   The login screen is the only thing a logged-out visitor sees.
// - There is no operator token and no typed approval phrase anymore.
//   Operator actions (approve, reject, submit-tx, reconcile, mode,
//   auto-key, auto windows, tuning reset, strategy pause/resume)
//   require a session whose wallet IS the configured OPERATOR_ADDRESS
//   — enforced here in the router AND inside the agent methods.
//   A non-operator wallet can log in, view, prompt, and use its own
//   account, but is refused on every operator action, in code.
// - Entry also requires Terms of Service + Privacy Policy acceptance
//   (both, recorded per account at login; the server refuses to
//   create a session without them).
// - The emergency AUTO-disable route is session-gated (any logged-in
//   wallet can hit the kill switch — stopping must never be harder
//   than starting; it can only turn automation off).
// - Scanner routes use separate machine tokens (MONITOR_ADAPTER_TOKEN,
//   SCANNER_PREP_TOKEN) and are unchanged. Worker-side validation and
//   receipt + SnipeExecuted verification remain mandatory before an
//   execution can be recorded as successful.

const encoder = new TextEncoder();

function json(data, status = 200, headers = {}) {
  return Response.json(data, {
    status,
    headers: { "cache-control": "no-store", ...headers }
  });
}

async function readJson(request, maxBytes = 16_384) {
  const declared = Number(request.headers.get("content-length") || 0);
  if (declared > maxBytes) throw new Error("Request body is too large");
  const text = await request.text();
  if (text.length > maxBytes) throw new Error("Request body is too large");
  try { return JSON.parse(text || "{}"); } catch { throw new Error("Request body must be valid JSON"); }
}

function sameOrigin(request) {
  const origin = request.headers.get("origin");
  if (origin && origin !== new URL(request.url).origin) return false;
  if (request.headers.get("sec-fetch-site") === "cross-site") return false;
  return true;
}

function timingSafeEqual(a, b) {
  const left = encoder.encode(String(a || ""));
  const right = encoder.encode(String(b || ""));
  let diff = left.length ^ right.length;
  const max = Math.max(left.length, right.length);
  for (let i = 0; i < max; i++) diff |= (left[i] || 0) ^ (right[i] || 0);
  return diff === 0;
}

/**
 * Bearer-token auth for scanner endpoints. Returns null when authorized,
 * otherwise a Response (401 when no token is presented, 403 on mismatch,
 * 503 when the expected token is not configured).
 */
function scannerAuth(request, expectedToken) {
  if (!expectedToken) return json({ error: "Scanner token is not configured" }, 503);
  const header = request.headers.get("authorization") || "";
  const match = /^Bearer\s+(.+)$/.exec(header);
  if (!match) return json({ error: "Scanner bearer token required" }, 401);
  if (!timingSafeEqual(match[1], expectedToken)) return json({ error: "Invalid scanner token" }, 403);
  return null;
}

/**
 * Wallet-account errors: a session token that does not match the
 * requested address is 403 (privacy is enforced server-side — wallet
 * A can never open wallet B's account); a missing account is 404;
 * a bad address or a wrong delete confirmation phrase is 400.
 */
function walletAccountError(error) {
  const message = String(error?.message || "Wallet account request failed");
  if (/does not match this account/.test(message)) return json({ error: message }, 403);
  if (/not found/.test(message)) return json({ error: message }, 404);
  return json({ error: message }, 400);
}

/** The per-account session token, sent as the X-Wallet-Session header (page memory only). */
function walletSessionToken(request) {
  return String(request.headers.get("x-wallet-session") || "").trim() || null;
}

/** The session's wallet address, sent as the X-Wallet-Address header. */
function walletSessionAddress(request) {
  return normalizeWalletAddress(request.headers.get("x-wallet-address") || "");
}

/**
 * Session gate: the request must carry a valid per-wallet session
 * (X-Wallet-Address + X-Wallet-Session, issued at login after the
 * wallet signed the login challenge). Returns { account, address }
 * on success, or { error: Response } (401 logged-out, 403 wrong
 * wallet for the token) on failure. This is the login proof for all
 * desk data — it is NOT operator authorization (see requireOperator).
 */
async function requireSession(request, env) {
  const address = walletSessionAddress(request);
  const sessionToken = walletSessionToken(request);
  if (!address || !sessionToken) return { error: json({ error: "Wallet login required" }, 401) };
  const room = await getAgentByName(env.OperationsRoom, "base-mainnet");
  try {
    const account = await room.getWalletAccount({ address, sessionToken });
    return { account, address };
  } catch (error) {
    const message = String(error?.message || "");
    if (/does not match this account/.test(message)) return { error: json({ error: message }, 403) };
    return { error: json({ error: "Wallet login required" }, 401) };
  }
}

/**
 * Operator gate: a valid session whose wallet IS the configured
 * OPERATOR_ADDRESS. Returns { account, address } on success, or
 * { error: Response } (401 logged-out, 403 logged-in but not the
 * operator) on failure. The acting address is then passed into the
 * agent methods, which enforce the same binding again (defense in
 * depth) — a non-operator wallet is refused on every operator action,
 * in code, not just in the UI.
 */
async function requireOperator(request, env) {
  const session = await requireSession(request, env);
  if (session.error) return session;
  if (!isOperatorAddress(session.address, env.OPERATOR_ADDRESS)) {
    return { error: json({ error: "operator wallet required: only the configured operator wallet can perform this action" }, 403) };
  }
  return session;
}

// Desk data reads: any logged-in wallet (session required).
const SESSION_GET_PATHS = new Set([
  "/api/status",
  "/api/strategies",
  "/api/strategies/history",
  "/api/strategies/performance",
  "/api/strategies/opportunities",
  "/api/strategies/positions",
  "/api/schedule",
  "/api/discussion",
  "/api/manager/messages",
  "/api/manager/tasks",
  "/api/manager/plans",
  "/api/community/messages",
  "/api/thread-memory",
  "/api/director",
  "/api/prices",
  "/api/monitor/live-reads",
  "/api/monitor/tuning",
  "/api/operations/events",
  "/api/executor/auto-key-status",
  "/api/executor/auto-window"
]);

// Desk writes any logged-in wallet may do: prompt the workers, refresh
// the monitor, chat with the Manager, ask the Manager for help, post in
// the community thread, verify a receipt, hit the AUTO kill switch (safe
// direction only — it can only turn automation off).
const SESSION_POST_PATHS = new Set([
  "/api/discussion/message",
  "/api/monitor/refresh",
  "/api/chat",
  "/api/help",
  "/api/community/message",
  "/api/executor/verify",
  "/api/executor/auto/disable"
]);

// Operator-only actions: a session whose wallet is OPERATOR_ADDRESS.
// No token, no phrase — the verified operator wallet + the explicit
// click + the wallet signature is the authorization.
const OPERATOR_POST_PATHS = new Set([
  "/api/executor/reject",
  "/api/executor/approve",
  "/api/executor/submit-tx",
  "/api/executor/reconcile",
  "/api/executor/mode",
  "/api/executor/auto-key",
  "/api/executor/auto-key/remove",
  "/api/executor/auto-window",
  "/api/executor/auto-window/cancel",
  "/api/manager/tasks",
  "/api/manager/tuning/reset",
  "/api/mcp/credentials",
  "/api/mcp/credentials/revoke"
]);

// Dynamic operator-action paths (per-strategy pause/resume, task
// cancel) cannot live in the exact-match set above; they are matched
// by prefix here.
function isStrategyPauseResumePath(pathname) {
  return /^\/api\/strategies\/[^/]+\/(pause|resume)$/.test(pathname);
}

function isTaskCancelPath(pathname) {
  // Strict shape: /api/manager/tasks/<id>/cancel (6 segments).
  return pathname.startsWith("/api/manager/tasks/")
    && pathname.endsWith("/cancel")
    && pathname.split("/").length === 6;
}

function isPlanCancelPath(pathname) {
  // Strict shape: /api/manager/plans/<id>/cancel (6 segments).
  return pathname.startsWith("/api/manager/plans/")
    && pathname.endsWith("/cancel")
    && pathname.split("/").length === 6;
}

function isCommunityDeletePath(pathname) {
  // Strict shape: /api/community/messages/<id>/delete (6 segments).
  return pathname.startsWith("/api/community/messages/")
    && pathname.endsWith("/delete")
    && pathname.split("/").length === 6;
}

// Login routes: exempt from the session gate (they ARE the login).
function isLoginRoute(method, pathname) {
  if (method === "POST" && (pathname === "/api/operations/wallet" || pathname === "/api/operations/wallet/verify")) return true;
  if (method === "GET" && pathname === "/api/operations/wallet/acceptance") return true;
  return false;
}

function idempotencyKey(request) {
  return String(request.headers.get("idempotency-key") || "").trim() || null;
}

// Chat addressing (POST /api/chat): the user addresses one agent.
// An @mention at the start of the message wins ("@monitor ...",
// "@executor ...", "@manager ..."); otherwise the client's `agent`
// field; otherwise the Manager. The @mention is stripped before the
// message reaches the agent so it never pollutes the question or
// the history. A bare "@monitor" with no question becomes a status
// ask for that agent. Unknown agents fall back to the Manager.
const CHAT_AGENTS = new Set(["manager", "monitor", "executor", "team"]);
function resolveChatAgent(message, requested) {
  const text = String(message || "");
  const mention = text.match(/^\s*@(manager|monitor|executor|team|all|agents)(?:\s+|$)/i);
  if (mention) {
    const alias = mention[1].toLowerCase();
    const agent = ["all", "agents"].includes(alias) ? "team" : alias;
    const rest = text.slice(mention[0].length).trim();
    return { agent, message: rest || "Please introduce yourselves and review the current operation together." };
  }
  if (/^\s*(?:hi|hey|hello)\s+(?:(?:to|there)\s+)?(?:all|every)\s+(?:the\s+)?agents\b/i.test(text)) {
    return { agent: "team", message: text };
  }
  const agent = CHAT_AGENTS.has(String(requested || "").toLowerCase()) ? String(requested).toLowerCase() : "manager";
  return { agent, message: text };
}

// Background AI work (cycle discussions, prompted worker exchanges):
// run it in the Worker's execution context when one exists
// (production — the response returns immediately and the AI call
// cannot stall it), or await it inline when there is none (the test
// harness calls fetch with no ctx — awaiting keeps the tests
// deterministic instead of dropping the work). Errors are logged,
// never thrown into the response.
function runInBackground(ctx, promise, label) {
  const guarded = promise.catch((error) => {
    console.error(JSON.stringify({ message: label, error: String(error?.message || error) }));
  });
  if (ctx?.waitUntil) {
    ctx.waitUntil(guarded);
    return undefined;
  }
  return guarded;
}

async function handleApi(request, env, ctx) {
  const url = new URL(request.url);
  const method = request.method.toUpperCase();

  // Scanner endpoints: bearer-token auth, NOT session auth (the scanner is
  // not a browser). Same-origin checks still apply to these POSTs.
  if (url.pathname.startsWith("/api/scanner/")) {
    if (method === "POST" && !sameOrigin(request)) {
      return json({ error: "Cross-origin request denied" }, 403);
    }
    try {
      if (method === "POST" && url.pathname === "/api/scanner/prepare") {
        const authError = scannerAuth(request, env.SCANNER_PREP_TOKEN);
        if (authError) return authError;
        const body = await readJson(request, 16_384);
        const executor = await getAgentByName(env.ExecutorAgent, "base-mainnet");
        let result;
        try {
          result = await executor.createProposalFromPreparation(body);
        } catch (error) {
          const message = String(error?.message || error);
          if (message.startsWith("Duplicate idempotency key")) return json({ error: message }, 409);
          if (/one-transaction-per-cycle|already exists for this monitor cycle/i.test(message)) return json({ error: message }, 409);
          throw error;
        }
        if (result.status === "rejected") return json(result, 422);
        const proposal = result.proposal;
        // Auto-mode decision on the same prep: approve synchronously when
        // every auto gate holds, otherwise leave it awaiting manual approval.
        const auto = await executor.maybeAutoApprove(proposal.id);
        if (auto.approved) {
          return json({ status: "approved", proposal: auto.proposal, transaction: auto.transaction });
        }
        if (auto.reason === "live_disabled" || auto.reason === "auto_cap_reached" || auto.reason === "auto_disabled") {
          return json({ status: "auto_blocked", reason: auto.reason, proposalId: proposal.id });
        }
        return json({ status: "awaiting_approval", proposalId: proposal.id });
      }

      if (method === "POST" && url.pathname === "/api/scanner/snapshot") {
        const authError = scannerAuth(request, env.MONITOR_ADAPTER_TOKEN);
        if (authError) return authError;
        const body = await readJson(request, 524_288);
        const monitor = await getAgentByName(env.MonitorAgent, "base-mainnet");
        const snapshot = await monitor.ingestSnapshot(body);
        // The cycle discussion's AI call runs in the background: the
        // scanner gets its response immediately and the desk's status
        // polls never queue behind a slow model call.
        if (snapshot.discussionScheduled) {
          await runInBackground(ctx, runCycleDiscussion(env, snapshot), "cycle discussion failed");
        }
        // Scanner-reported key state (boolean only): the scanner holds a
        // local auto key (claimed once from the Worker or from its own
        // env). This is what the UI shows as "auto ready".
        if (typeof body.autoKeyPresent === "boolean") {
          const executor = await getAgentByName(env.ExecutorAgent, "base-mainnet");
          await executor.noteScannerKeyPresent(body.autoKeyPresent);
        }
        return json(snapshot);
      }

      if (method === "POST" && url.pathname === "/api/scanner/strategy-snapshot") {
        // Per-strategy snapshot batch (Phase 8/10): one strategy's
        // discovery output on its own cadence (e.g. Morpho every 5
        // minutes), merged into the current snapshot without touching
        // the other strategies' candidates. Same scanner bearer
        // token as /api/scanner/snapshot; the batch is validated by
        // validateStrategySnapshot (chain, strategyId, candidate
        // shapes, bounded counters) and replay-protected by
        // (strategyId, cycleId) — a re-sent batch is acknowledged
        // as a duplicate, not recorded twice.
        const authError = scannerAuth(request, env.MONITOR_ADAPTER_TOKEN);
        if (authError) return authError;
        const body = await readJson(request, 524_288);
        const monitor = await getAgentByName(env.MonitorAgent, "base-mainnet");
        const result = await monitor.ingestStrategySnapshot(body);
        return json(result);
      }

      if (method === "POST" && url.pathname === "/api/scanner/strategy-prepare") {
        // Generic strategy proposal entry (Phase 5): non-Aave
        // strategies propose here; Aave keeps POST
        // /api/scanner/prepare. This handler MUST live inside the
        // /api/scanner/ block: the block returns 404 for unmatched
        // scanner paths, so a copy below it is unreachable (it was
        // dead code until Phase 10 moved it here). A disabled
        // strategy can never produce an executable proposal through
        // this route — the Executor rejects it deterministically.
        const authError = scannerAuth(request, env.SCANNER_PREP_TOKEN);
        if (authError) return authError;
        const body = await readJson(request, 16_384);
        const executor = await getAgentByName(env.ExecutorAgent, "base-mainnet");
        let result;
        try {
          result = await executor.createStrategyProposal(body);
        } catch (error) {
          return json({ error: String(error?.message || error) }, 400);
        }
        if (result.status === "rejected") return json(result, 422);
        const proposal = result.proposal;
        const auto = await executor.maybeAutoApprove(proposal.id);
        if (auto.approved) {
          return json({ status: "approved", proposal: auto.proposal, transaction: auto.transaction });
        }
        if (auto.reason === "validation_failed") {
          return json({ status: "auto_blocked", reason: auto.reason, reasons: auto.reasons || [], proposalId: proposal.id });
        }
        if (auto.reason === "strategy_paused") {
          return json({ status: "auto_blocked", reason: auto.reason, proposalId: proposal.id });
        }
        if (auto.reason === "live_disabled" || auto.reason === "auto_cap_reached" || auto.reason === "auto_disabled") {
          return json({ status: "auto_blocked", reason: auto.reason, proposalId: proposal.id });
        }
        return json({ status: "awaiting_approval", proposalId: proposal.id });
      }

      if (method === "POST" && url.pathname === "/api/scanner/scan") {
        // Session-gated (not a machine-token route): triggering a scan
        // only reads on-chain data, so it is safe for any logged-in
        // wallet — but logged-out visitors never reach it. It only
        // sets a flag the scanner polls; it never runs a scan or
        // signs anything.
        const sessionResult = await requireSession(request, env);
        if (sessionResult.error) return sessionResult.error;
        const monitor = await getAgentByName(env.MonitorAgent, "base-mainnet");
        return json(await monitor.requestScan());
      }

      if (method === "GET" && url.pathname === "/api/scanner/scan-request") {
        const authError = scannerAuth(request, env.MONITOR_ADAPTER_TOKEN);
        if (authError) return authError;
        const monitor = await getAgentByName(env.MonitorAgent, "base-mainnet");
        const snapshot = await monitor.getSnapshot();
        const requestedAt = snapshot.scanRequestedAt ?? null;
        const manager = await getAgentByName(env.ManagerAgent, "operator-console");
        return json({ requested: requestedAt !== null, requestedAt, tuning: await manager.getTuning() });
      }

      if (method === "POST" && url.pathname === "/api/scanner/scan-request/claim") {
        const authError = scannerAuth(request, env.MONITOR_ADAPTER_TOKEN);
        if (authError) return authError;
        const monitor = await getAgentByName(env.MonitorAgent, "base-mainnet");
        return json(await monitor.consumeScanRequest());
      }

      if (method === "POST" && url.pathname === "/api/scanner/auto-key/claim") {
        // Single-use claim (scanner only, bearer <redacted>):
        // returns {key} ONCE, then the Worker deletes its copy. A
        // second claim returns {key: null}. When the operator removed
        // the key, returns {revoked: true} so the scanner drops its
        // local copy. The key is never logged anywhere.
        const authError = scannerAuth(request, env.SCANNER_PREP_TOKEN);
        if (authError) return authError;
        const executor = await getAgentByName(env.ExecutorAgent, "base-mainnet");
        return json(await executor.claimAutoKey());
      }

      if (method === "POST" && url.pathname === "/api/scanner/submit-tx") {
        const authError = scannerAuth(request, env.SCANNER_PREP_TOKEN);
        if (authError) return authError;
        const body = await readJson(request, 4096);
        const executor = await getAgentByName(env.ExecutorAgent, "base-mainnet");
        return json(await executor.submitTransactionHash(
          String(body.proposalId || ""),
          String(body.txHash || ""),
          String(body.idempotencyKey || "") || idempotencyKey(request)
        ));
      }

      if (method === "POST" && url.pathname === "/api/scanner/outcome") {
        const authError = scannerAuth(request, env.SCANNER_PREP_TOKEN);
        if (authError) return authError;
        const body = await readJson(request, 4096);
        const executor = await getAgentByName(env.ExecutorAgent, "base-mainnet");
        const proposal = await executor.getProposalById(String(body.proposalId || ""));
        if (!proposal) return json({ error: "Proposal not found" }, 404);
        return json(await executor.recordScannerOutcome({
          proposalId: String(body.proposalId || ""),
          status: String(body.status || ""),
          txHash: body.txHash ? String(body.txHash) : null,
          blockNumber: body.blockNumber ?? null,
          receiptStatus: body.receiptStatus ?? null
        }));
      }

      if (method === "GET" && url.pathname.startsWith("/api/scanner/proposal/")) {
        const authError = scannerAuth(request, env.SCANNER_PREP_TOKEN);
        if (authError) return authError;
        const proposalId = decodeURIComponent(url.pathname.slice("/api/scanner/proposal/".length));
        const executor = await getAgentByName(env.ExecutorAgent, "base-mainnet");
        const proposal = await executor.getProposalById(proposalId);
        if (!proposal) return json({ error: "Proposal not found" }, 404);
        return json({
          proposalId: proposal.id,
          status: proposal.status,
          cycleId: proposal.cycleId,
          candidateId: proposal.candidateId,
          txHash: proposal.txHash || null,
          receipt: proposal.receipt || null,
          snipeExecuted: proposal.snipeExecuted || null,
          verificationFailureReasons: proposal.verificationFailureReasons || null,
          realizedProfitUsd: proposal.realizedProfitUsd ?? null
        });
      }

      return json({ error: "Not found" }, 404);
    } catch (error) {
      console.error(JSON.stringify({ message: "Scanner API request failed", path: url.pathname, error: String(error?.message || error) }));
      return json({ error: String(error?.message || "Request failed") }, 400);
    }
  }

  // Desk API: every route below requires a logged-in wallet, except
  // the login routes themselves. Operator actions additionally
  // require the session wallet to be OPERATOR_ADDRESS. The verified
  // session address is passed into the agent methods, which enforce
  // the operator binding again (defense in depth).
  if (method === "POST" && !sameOrigin(request)) {
    return json({ error: "Cross-origin request denied" }, 403);
  }
  let session = null;
  if (!isLoginRoute(method, url.pathname)) {
    const isOperatorAction =
      (method === "GET" && url.pathname === "/api/mcp/credentials") ||
      (method === "POST" && OPERATOR_POST_PATHS.has(url.pathname)) ||
      (method === "POST" && isStrategyPauseResumePath(url.pathname)) ||
      (method === "POST" && isTaskCancelPath(url.pathname)) ||
      (method === "POST" && isPlanCancelPath(url.pathname)) ||
      (method === "POST" && isCommunityDeletePath(url.pathname));
    const isSessionRoute =
      (method === "GET" && SESSION_GET_PATHS.has(url.pathname)) ||
      (method === "POST" && SESSION_POST_PATHS.has(url.pathname)) ||
      (method === "GET" && url.pathname.startsWith("/api/executor/proposal/")) ||
      url.pathname.startsWith("/api/account");
    if (isOperatorAction) {
      const result = await requireOperator(request, env);
      if (result.error) return result.error;
      session = result;
    } else if (isSessionRoute) {
      const result = await requireSession(request, env);
      if (result.error) return result.error;
      session = result;
    }
  }

  try {

    // Wallet-scoped MCP connector credentials. Each token is displayed once,
    // stored only as a SHA-256 digest, and grants read-only MCP tools.
    if (method === "GET" && url.pathname === "/api/mcp/credentials") {
      const room = await getAgentByName(env.OperationsRoom, "base-mainnet");
      return json({
        credential: await room.getMcpCredential(session.address),
        endpoint: "https://flashloan.click/mcp",
        transport: "Streamable HTTP",
        authentication: "Bearer"
      });
    }

    if (method === "POST" && url.pathname === "/api/mcp/credentials") {
      const body = await readJson(request, 4096);
      const token = generateMcpToken();
      const tokenHash = await hashMcpToken(token);
      const tokenPrefix = token.slice(0, 13);
      const room = await getAgentByName(env.OperationsRoom, "base-mainnet");
      const credential = await room.createMcpCredential({
        wallet: session.address,
        tokenHash,
        tokenPrefix,
        label: String(body.label || "Flashloan.Click")
      });
      return json({
        credential,
        token,
        endpoint: "https://flashloan.click/mcp",
        transport: "Streamable HTTP",
        authentication: "Bearer",
        displayedOnce: true
      });
    }

    if (method === "POST" && url.pathname === "/api/mcp/credentials/revoke") {
      const room = await getAgentByName(env.OperationsRoom, "base-mainnet");
      return json(await room.revokeMcpCredential(session.address));
    }

    // Wallet login, step 1 — challenge issuance. The wallet claims an
    // address; the server returns a single-use login challenge the
    // wallet must sign with personal_sign. No session is issued here:
    // a claimed address with no signature is never a login. The
    // claim is still recorded (wallet panel + Operations Room events)
    // exactly as before — it is display data, not authorization.
    if (method === "POST" && url.pathname === "/api/operations/wallet") {
      const body = await readJson(request, 4096);
      const account = String(body.account || "").toLowerCase();
      const chainId = String(body.chainId || "");
      if (!/^0x[a-f0-9]{40}$/.test(account)) return json({ error: "Invalid wallet account" }, 400);
      const room = await getAgentByName(env.OperationsRoom, "base-mainnet");
      const executor = await getAgentByName(env.ExecutorAgent, "base-mainnet");
      await executor.recordConnectedWallet(account, chainId, body.isBase === true);
      const challenge = await room.issueLoginChallenge({ address: account });
      return json({ event: await room.appendEvent({ actor: "user", type: "wallet_connected", message: `Operator wallet connected (${account.slice(0, 6)}…${account.slice(-4)}); chain ${chainId}; ${body.isBase === true ? "Base network verified" : "wrong network"}.`, details: { account, chainId, isBase: body.isBase === true } }), account, challenge, isOperator: isOperatorAddress(account, env.OPERATOR_ADDRESS) });
    }

    // Wallet login, step 2 — signature verification + entry gate.
    // The server recovers the signer from the signature and only
    // issues a session when it matches the claimed address. The
    // login must also carry BOTH Terms and Privacy acceptance, or the
    // account must already have acceptance on record — otherwise the
    // server refuses to create a session (403).
    if (method === "POST" && url.pathname === "/api/operations/wallet/verify") {
      const body = await readJson(request, 4096);
      const address = normalizeWalletAddress(body.address || "");
      if (!address) return json({ error: "A valid wallet address is required" }, 400);
      const room = await getAgentByName(env.OperationsRoom, "base-mainnet");
      try {
        const result = await room.verifyWalletLogin({
          address,
          message: String(body.message || ""),
          signature: String(body.signature || ""),
          termsAccepted: body.termsAccepted === true,
          privacyAccepted: body.privacyAccepted === true
        });
        return json({ account: result.account, sessionToken: result.sessionToken });
      } catch (error) {
        const message = String(error?.message || "Wallet login failed");
        if (/terms_privacy_acceptance_required/.test(message)) return json({ error: message }, 403);
        return json({ error: message }, 401);
      }
    }

    // Entry acceptance read (public, pre-login): whether an address
    // has Terms + Privacy acceptance on record. The client uses this
    // after connect to decide whether to show the entry banner.
    if (method === "GET" && url.pathname === "/api/operations/wallet/acceptance") {
      const address = normalizeWalletAddress(url.searchParams.get("address") || "");
      if (!address) return json({ error: "A valid wallet address is required" }, 400);
      const room = await getAgentByName(env.OperationsRoom, "base-mainnet");
      return json(await room.getWalletAcceptance({ address }));
    }

    // --- Wallet accounts (flashloan.click desk) --------------------
    // An account is keyed by wallet address and created automatically
    // on connect. Every read/write/delete requires that account's
    // session token (X-Wallet-Session header) — enforced server-side
    // in the OperationsRoom, so wallet A can never see wallet B.
    if (method === "GET" && url.pathname === "/api/account") {
      const address = normalizeWalletAddress(url.searchParams.get("address") || "");
      if (!address) return json({ error: "A valid wallet address is required" }, 400);
      const sessionToken = walletSessionToken(request);
      if (!sessionToken) return json({ error: "Wallet session token required" }, 401);
      try {
        const room = await getAgentByName(env.OperationsRoom, "base-mainnet");
        return json({ account: await room.getWalletAccount({ address, sessionToken }) });
      } catch (error) {
        return walletAccountError(error);
      }
    }

    if (method === "POST" && url.pathname === "/api/account/activity") {
      const body = await readJson(request, 4096);
      const address = normalizeWalletAddress(body.address || "");
      if (!address) return json({ error: "A valid wallet address is required" }, 400);
      const sessionToken = walletSessionToken(request);
      if (!sessionToken) return json({ error: "Wallet session token required" }, 401);
      const type = String(body.type || "");
      if (!WALLET_ACCOUNT_ACTIVITY_TYPES.includes(type)) return json({ error: `Unknown wallet activity type "${type}"` }, 400);
      try {
        const room = await getAgentByName(env.OperationsRoom, "base-mainnet");
        // Token check first: the activity lands only in the account
        // the token belongs to.
        await room.getWalletAccount({ address, sessionToken });
        return json({ account: await room.recordWalletActivity({ address, type, details: body.details || {} }) });
      } catch (error) {
        return walletAccountError(error);
      }
    }

    if (method === "POST" && url.pathname === "/api/account/signout") {
      const body = await readJson(request, 4096);
      const address = normalizeWalletAddress(body.address || "");
      if (!address) return json({ error: "A valid wallet address is required" }, 400);
      const sessionToken = walletSessionToken(request);
      if (!sessionToken) return json({ error: "Wallet session token required" }, 401);
      try {
        const room = await getAgentByName(env.OperationsRoom, "base-mainnet");
        return json({ account: await room.signOutWalletAccount({ address, sessionToken }) });
      } catch (error) {
        return walletAccountError(error);
      }
    }

    if (method === "POST" && url.pathname === "/api/account/delete") {
      const body = await readJson(request, 4096);
      const address = normalizeWalletAddress(body.address || "");
      if (!address) return json({ error: "A valid wallet address is required" }, 400);
      const sessionToken = walletSessionToken(request);
      if (!sessionToken) return json({ error: "Wallet session token required" }, 401);
      try {
        const room = await getAgentByName(env.OperationsRoom, "base-mainnet");
        return json(await room.deleteWalletAccount({ address, sessionToken, confirmation: String(body.confirmation || "") }));
      } catch (error) {
        return walletAccountError(error);
      }
    }

    if (method === "GET" && url.pathname === "/api/operations/events") {
      const room = await getAgentByName(env.OperationsRoom, "base-mainnet");
      const after = Number(url.searchParams.get("after") || 0);
      const limit = Number(url.searchParams.get("limit") || 200);
      if (!Number.isSafeInteger(after) || after < 0 || !Number.isSafeInteger(limit) || limit < 1 || limit > 500) return json({ error: "Invalid event cursor or limit" }, 400);
      return json(await room.listEvents(after, limit));
    }

    // Workers' discussion thread (Monitor <-> Executor). Reading
    // requires a logged-in wallet (session gate above); posting is
    // server-side except for the operator prompt endpoint below,
    // which any logged-in wallet may use.
    if (method === "GET" && url.pathname === "/api/discussion") {
      const room = await getAgentByName(env.OperationsRoom, "base-mainnet");
      return json(await room.listDiscussion());
    }

    // Prompt into the workers' room. The browser cannot choose an
    // agent identity or invoke worker methods; it can only post text
    // as "user". Any logged-in wallet may prompt (session gate above).
    // The user's message (or the guard refusal) returns immediately;
    // the Monitor -> Executor exchange runs in the background, so the
    // client never waits ~50s for two slow model calls — the replies
    // land in the thread on the next poll.
    if (method === "POST" && url.pathname === "/api/discussion/message") {
      const body = await readJson(request, 4096);
      const manager = await getAgentByName(env.ManagerAgent, "operator-console");
      const begun = await manager.beginWorkersDiscussion(body.message);
      if (begun.refusedIntent) return json(begun);
      await runInBackground(ctx, manager.runWorkersDiscussionAndReport(body.message, { wallet: session.address }), "workers discussion failed");
      return json({ ...begun, started: true });
    }

    // Separate Manager-room transcript: operator/Manager messages plus
    // task assignments and reports from the two workers. Follow-up
    // messages are addressed to one wallet (G1): a follow-up is only
    // returned to that wallet's session, so one wallet's report-back
    // never leaks to another wallet. Room-wide messages (no wallet,
    // including everything written before follow-ups existed) go to
    // every logged-in wallet.
    if (method === "GET" && url.pathname === "/api/manager/messages") {
      const room = await getAgentByName(env.OperationsRoom, "base-mainnet");
      const { messages } = await room.listManagerMessages();
      const wallet = normalizeWalletAddress(session?.address);
      return json({
        messages: (Array.isArray(messages) ? messages : []).filter(
          (m) => !m?.wallet || normalizeWalletAddress(m.wallet) === wallet
        )
      });
    }

    // Persistent task lifecycle (Phase 2): the task store. Any
    // logged-in wallet may read; only the operator may create or
    // cancel (enforced by the route gate above).
    if (method === "GET" && url.pathname === "/api/manager/tasks") {
      const room = await getAgentByName(env.OperationsRoom, "base-mainnet");
      return json(await room.listTasks());
    }

    if (method === "POST" && url.pathname === "/api/manager/tasks") {
      const body = await readJson(request, 8192);
      const room = await getAgentByName(env.OperationsRoom, "base-mainnet");
      try {
        const task = await room.createTask({
          type: body.type,
          objective: body.objective,
          strategy: body.strategy,
          priority: body.priority,
          assignedBy: "operator",
          requestedBy: session.address
        });
        return json({ task });
      } catch (error) {
        return json({ error: String(error?.message || "Could not create task") }, 400);
      }
    }

    if (method === "POST" && isTaskCancelPath(url.pathname)) {
      const id = decodeURIComponent(url.pathname.split("/")[4]);
      const room = await getAgentByName(env.OperationsRoom, "base-mainnet");
      try {
        const task = await room.cancelTask(id);
        return json({ task });
      } catch (error) {
        const message = String(error?.message || "Could not cancel task");
        return json({ error: message }, message === "Task not found" ? 404 : 400);
      }
    }

    // Plans (G2): the plan store. Any logged-in wallet may read;
    // only the operator may cancel (enforced by the route gate
    // above). A cancelled plan stops its remaining steps.
    if (method === "GET" && url.pathname === "/api/manager/plans") {
      const room = await getAgentByName(env.OperationsRoom, "base-mainnet");
      return json(await room.listPlans());
    }

    if (method === "POST" && isPlanCancelPath(url.pathname)) {
      const id = decodeURIComponent(url.pathname.split("/")[4]);
      const room = await getAgentByName(env.OperationsRoom, "base-mainnet");
      try {
        const plan = await room.cancelPlan(id);
        return json({ plan });
      } catch (error) {
        const message = String(error?.message || "Could not cancel plan");
        return json({ error: message }, message === "Plan not found" ? 404 : 400);
      }
    }

    // Inter-agent thread memory (learning loop): ideas, hypotheses,
    // lessons, questions, and observations the agents carry across
    // cycles. Session-gated read, newest first. Optional filters:
    // ?status=open|testing|validated|refuted|stale and
    // ?strategy=aave_liquidation|dex_arbitrage|morpho_lending.
    if (method === "GET" && url.pathname === "/api/thread-memory") {
      const room = await getAgentByName(env.OperationsRoom, "base-mainnet");
      const status = url.searchParams.get("status");
      const strategy = url.searchParams.get("strategy");
      if (status && !["open", "testing", "validated", "refuted", "stale"].includes(status)) {
        return json({ error: `Unknown thread status "${status}"` }, 400);
      }
      if (strategy && !["aave_liquidation", "dex_arbitrage", "morpho_lending"].includes(strategy)) {
        return json({ error: `Unknown strategy "${strategy}"` }, 400);
      }
      if (status || strategy) {
        return json({ ideas: await room.listThreadMemory({ status, strategyId: strategy }) });
      }
      return json({ ideas: await room.getThreadMemory() });
    }

    if (method === "GET" && url.pathname === "/api/strategies") {
      const executor = await getAgentByName(env.ExecutorAgent, "base-mainnet");
      const monitor = await getAgentByName(env.MonitorAgent, "base-mainnet");
      const [registryStatuses, executorStatuses, strategySnapshots] = await Promise.all([
        Promise.resolve(createDefaultRegistry({ env }).getAllStatuses()),
        executor.getStrategiesStatus(),
        monitor.getStrategySnapshots()
      ]);
      const byId = Object.fromEntries(executorStatuses.map((item) => [item.strategyId, item]));
      const strategies = registryStatuses.map((item) => ({
        ...item,
        hasProposal: byId[item.strategyId]?.hasProposal === true,
        paused: byId[item.strategyId]?.paused === true,
        pausedReason: byId[item.strategyId]?.pausedReason || null,
        snapshot: strategySnapshots[item.strategyId] || null
      }));
      return json({ strategies });
    }

    // Live Base prices (Arbitrage page): top trending tokens + the
    // same tokens at each tracked venue. Fetched server-side from
    // GeckoTerminal + DexScreener (both free, no key) with a 60s
    // cache, so a page load never fans out to the upstreams.
    if (method === "GET" && url.pathname === "/api/prices") {
      return json(await fetchLivePrices());
    }

    // Strategy history + performance (Phase 8/10). Session-gated
    // (any logged-in wallet): the session gate above applies to every
    // route here.
    // - history: opportunity records with lifecycle states. Query:
    //   ?strategy=&lifecycle=&from=&to=&limit= (limit 1..250).
    // - performance: per-strategy summaries over ?period= (24h, 7d,
    //   30d, 90d, all) and optional ?strategy=. Realized P/L comes
    //   only from confirmed entries; estimates are reported
    //   separately and never counted as realized.
    // - opportunities: the latest snapshot's candidates with their
    //   history lifecycle attached.
    // - positions: the durable Morpho position ledger.
    // - schedule: the Phase 11 job table + last run per job.
    if (method === "GET" && url.pathname === "/api/strategies/history") {
      const monitor = await getAgentByName(env.MonitorAgent, "base-mainnet");
      const strategy = url.searchParams.get("strategy");
      if (strategy && !["aave_liquidation", "dex_arbitrage", "morpho_lending"].includes(strategy)) {
        return json({ error: `Unknown strategy "${strategy}"` }, 400);
      }
      return json(await monitor.getStrategyHistory({
        strategyId: strategy,
        lifecycle: url.searchParams.get("lifecycle"),
        from: url.searchParams.get("from"),
        to: url.searchParams.get("to"),
        limit: url.searchParams.get("limit") || 100
      }));
    }

    if (method === "GET" && url.pathname === "/api/strategies/performance") {
      const monitor = await getAgentByName(env.MonitorAgent, "base-mainnet");
      const strategy = url.searchParams.get("strategy");
      if (strategy && !["aave_liquidation", "dex_arbitrage", "morpho_lending"].includes(strategy)) {
        return json({ error: `Unknown strategy "${strategy}"` }, 400);
      }
      return json(await monitor.getStrategyPerformance({
        strategyId: strategy,
        period: url.searchParams.get("period") || "all"
      }));
    }

    if (method === "GET" && url.pathname === "/api/strategies/opportunities") {
      const monitor = await getAgentByName(env.MonitorAgent, "base-mainnet");
      const strategy = url.searchParams.get("strategy");
      if (strategy && !["aave_liquidation", "dex_arbitrage", "morpho_lending"].includes(strategy)) {
        return json({ error: `Unknown strategy "${strategy}"` }, 400);
      }
      return json({ opportunities: await monitor.getStrategyOpportunities({ strategyId: strategy }) });
    }

    if (method === "GET" && url.pathname === "/api/strategies/positions") {
      const executor = await getAgentByName(env.ExecutorAgent, "base-mainnet");
      const strategy = url.searchParams.get("strategy");
      if (strategy && !["aave_liquidation", "dex_arbitrage", "morpho_lending"].includes(strategy)) {
        return json({ error: `Unknown strategy "${strategy}"` }, 400);
      }
      return json({
        positions: await executor.getStrategyPositions({ strategyId: strategy, status: url.searchParams.get("status") }),
        paused: await executor.getStrategyPaused()
      });
    }

    if (method === "GET" && url.pathname === "/api/schedule") {
      const manager = await getAgentByName(env.ManagerAgent, "operator-console");
      const state = await manager.getStatus();
      return json({ jobs: SCHEDULE_JOB_IDS, runs: state.jobRuns || {}, lastPerformanceReconciliationAt: state.lastPerformanceReconciliationAt || null, lastPositionHealthAt: state.lastPositionHealthAt || null });
    }

    // Per-strategy emergency pause / resume (Phase 10). Operator
    // wallet only (session address is passed in and enforced again
    // inside setStrategyPaused). Pausing blocks new preparations, approvals,
    // and auto-approvals for that strategy; it never blocks
    // withdrawals of existing positions. NOTE: there is deliberately
    // NO Worker-side prepare/simulate endpoint per strategy — the
    // real preparation and exact simulation live in the scanner
    // (POST /api/scanner/prepare and /api/scanner/strategy-prepare),
    // which hold the fresh on-chain state the Worker does not have.
    // A Worker prepare/simulate endpoint would be a stub with no
    // backend behind it, so it is deferred, not faked (see
    // docs/PHASE-8-10-11.md).
    if (method === "POST" && isStrategyPauseResumePath(url.pathname)) {
      const parts = url.pathname.split("/");
      const strategyId = decodeURIComponent(parts[3] || "");
      if (!["aave_liquidation", "dex_arbitrage", "morpho_lending"].includes(strategyId)) {
        return json({ error: `Unknown strategy "${strategyId}"` }, 400);
      }
      const action = parts[4];
      const executor = await getAgentByName(env.ExecutorAgent, "base-mainnet");
      if (action === "pause") {
        const body = await readJson(request, 4096);
        const reason = typeof body.reason === "string" ? body.reason : "";
        return json(await executor.setStrategyPaused(strategyId, true, reason, session.address));
      }
      return json(await executor.setStrategyPaused(strategyId, false, "", session.address));
    }

    // AI Strategy Director: latest recommendation + decision history.
    // Read-only; a recommendation is never an execution authorization.
    if (method === "GET" && url.pathname === "/api/director") {
      const manager = await getAgentByName(env.ManagerAgent, "operator-console");
      return json(await manager.getDirectorDecision());
    }

    // Monitor live-chain reads (agent tools, read-only): latest
    // block, gas, operator balance, executor state. Session-gated
    // read — it exposes only public chain data, never keys.
    if (method === "GET" && url.pathname === "/api/monitor/live-reads") {
      const monitor = await getAgentByName(env.MonitorAgent, "base-mainnet");
      return json(await monitor.getLiveReads());
    }

    if (method === "GET" && url.pathname === "/api/status") {
      const manager = await getAgentByName(env.ManagerAgent, "operator-console");
      const monitor = await getAgentByName(env.MonitorAgent, "base-mainnet");
      const executor = await getAgentByName(env.ExecutorAgent, "base-mainnet");
      const scanner = env.ScannerContainer?.getByName ? env.ScannerContainer.getByName("base-mainnet") : null;
      const [managerState, monitorState, executorState, monitorChatHistory, executorChatHistory, scannerRuntime] = await Promise.all([
        manager.getStatus(), monitor.getSnapshot(), executor.getStatus(),
        monitor.getChatHistory(), executor.getChatHistory(),
        scanner
          ? scanner.getStatus().catch((error) => ({ status: "unavailable", running: false, lastError: String(error?.message || error).slice(0, 200) }))
          : Promise.resolve({ status: "not_configured", running: false, lastError: "ScannerContainer binding unavailable in this runtime" })
      ]);
      const strategies = createDefaultRegistry({ env }).getAllStatuses();
      return json({
        app: "Flashloan.Click",
        chainId: 8453,
        strategies,
        manager: managerState,
        monitor: { ...monitorState, chatHistory: monitorChatHistory },
        executor: { ...executorState, chatHistory: executorChatHistory },
        scannerRuntime,
        policy: {
          minGrossProfitUsd: Number(env.MIN_GROSS_PROFIT_USD || 0),
          minNetProfitUsd: Number(env.MIN_NET_PROFIT_USD || 0.5),
          maxTransactionsPerCycle: Number(env.MAX_TRANSACTIONS_PER_CYCLE || 1),
          maxSingleFeeEth: Number(env.MAX_SINGLE_FEE_ETH || 0.00008),
          maxAggregateFeeEth: Number(env.MAX_AGGREGATE_FEE_ETH || 0.00012),
          minRetainedEth: Number(env.MIN_RETAINED_ETH || 0.00015),
          maxProposalTtlMs: Number(env.PROPOSAL_TTL_MS || 180000),
          operatorAddress: env.OPERATOR_ADDRESS || null,
          mode: executorState.mode || "manual",
          autoEnabled: executorState.autoEnabled === true,
          autoCaps: { maxPerDay: Number(env.MAX_AUTO_EXECUTIONS_PER_DAY || executorState.autoCaps?.maxPerDay || 5) },
          liveExecutionEnabled: env.LIVE_EXECUTION_ENABLED === "true"
        }
      });
    }

    if (method === "POST" && url.pathname === "/api/monitor/refresh") {
      const monitor = await getAgentByName(env.MonitorAgent, "base-mainnet");
      const result = await monitor.refresh();
      if (result.discussionScheduled) {
        await runInBackground(ctx, runCycleDiscussion(env, result), "cycle discussion failed");
      }
      return json(result);
    }

    if (method === "POST" && url.pathname === "/api/chat") {
      const body = await readJson(request, 8192);
      const { agent, message } = resolveChatAgent(body.message, body.agent);
      if (agent === "team") {
        // Persist the operator prompt before any model call or worker
        // assignment. The browser polls this shared room while the
        // Manager is working, so a slow roundtable never makes the
        // user's message appear to vanish or arrive out of order.
        const room = await getAgentByName(env.OperationsRoom, "base-mainnet");
        await room.postDiscussionMessage({ agent: "user", kind: "note", text: message });
        const manager = await getAgentByName(env.ManagerAgent, "operator-console");
        const result = await manager.chat(message, { wallet: session.address, teamRoundtable: true });
        if (result?.answer && result.aiAnswered !== false) {
          await room.postDiscussionMessage({ agent: "manager", kind: "note", text: String(result.answer).slice(0, 1800) });
        }
        for (const report of Array.isArray(result?.teamWorkReports) ? result.teamWorkReports : []) {
          if (!["monitor", "executor"].includes(report?.agent)) continue;
          if (!["update", "error"].includes(report?.kind)) continue;
          const reportText = String(report?.text || "").trim().slice(0, 1800);
          if (!reportText) continue;
          await room.postDiscussionMessage({
            agent: report.agent,
            kind: report.kind,
            text: reportText
          });
        }
        if (result?.workersDiscussionTopic && !result?.refusedIntent) {
          await runInBackground(
            ctx,
            manager.promptWorkers(result.workersDiscussionTopic, result.workersDiscussionTaskId || null, { userMessagePosted: true }),
            "team roundtable failed"
          );
        }
        return json({
          ...result,
          agent: "team",
          teamRoundtable: true,
          teamDiscussionStarted: Boolean(result?.workersDiscussionTopic && !result?.refusedIntent)
        });
      }
      if (agent === "monitor") {
        const monitor = await getAgentByName(env.MonitorAgent, "base-mainnet");
        return json(await monitor.chat(message));
      }
      if (agent === "executor") {
        const executor = await getAgentByName(env.ExecutorAgent, "base-mainnet");
        return json(await executor.chat(message));
      }
      const manager = await getAgentByName(env.ManagerAgent, "operator-console");
      const result = await manager.chat(message, { wallet: session.address });
      // The Manager can direct the workers in any way: when the chat
      // asked them to discuss a topic, the exchange runs in the
      // background and lands in the workers' thread.
      if (result?.workersDiscussionTopic) {
        await runInBackground(ctx, manager.promptWorkers(result.workersDiscussionTopic, result.workersDiscussionTaskId || null), "manager-directed workers discussion failed");
      }
      return json(result);
    }

    // Help chat (owner direction 2026-12-02): a separate
    // user↔Manager chat for basic help and general guidance. Own
    // history, no task assignment, no worker direction, no plans.
    if (method === "POST" && url.pathname === "/api/help") {
      const body = await readJson(request, 8192);
      const message = String(body.message || "").trim();
      if (!message || message.length > 2000) return json({ error: "Message must be between 1 and 2,000 characters" }, 400);
      const manager = await getAgentByName(env.ManagerAgent, "operator-console");
      return json(await manager.helpChat(message, { wallet: session.address }));
    }

    // Community chat (owner direction 2026-12-02): the public
    // thread where logged-in users and the agents talk — idea
    // sharing, user communication, instructions and guidance.
    if (method === "GET" && url.pathname === "/api/community/messages") {
      const room = await getAgentByName(env.OperationsRoom, "base-mainnet");
      return json(await room.listCommunityMessages());
    }
    if (method === "POST" && url.pathname === "/api/community/message") {
      const body = await readJson(request, 8192);
      const message = String(body.message || "").trim();
      if (!message || message.length > 2000) return json({ error: "Message must be between 1 and 2,000 characters" }, 400);
      const room = await getAgentByName(env.OperationsRoom, "base-mainnet");
      const stored = await room.postCommunityMessage({ wallet: session.address, text: message });
      // The Manager answers in the thread in the background, so the
      // user's message is stored first and the reply lands on the
      // next poll.
      const manager = await getAgentByName(env.ManagerAgent, "operator-console");
      await runInBackground(ctx, manager.replyToCommunity(message, { wallet: session.address }), "manager community reply failed");
      return json({ message: stored });
    }
    if (method === "POST" && isCommunityDeletePath(url.pathname)) {
      // Operator-only (isCommunityDeletePath is part of
      // isOperatorAction above). The community thread is public to
      // every logged-in wallet; only the operator removes a message.
      const id = decodeURIComponent(url.pathname.slice("/api/community/messages/".length, -"/delete".length));
      const room = await getAgentByName(env.OperationsRoom, "base-mainnet");
      const deleted = await room.deleteCommunityMessage(id);
      return json({ deleted });
    }

    if (method === "GET" && url.pathname.startsWith("/api/executor/proposal/")) {
      const proposalId = decodeURIComponent(url.pathname.slice("/api/executor/proposal/".length));
      const executor = await getAgentByName(env.ExecutorAgent, "base-mainnet");
      const proposal = await executor.getProposalById(proposalId);
      if (!proposal) return json({ error: "Proposal not found" }, 404);
      return json({ proposal });
    }

    if (method === "POST" && url.pathname === "/api/executor/reject") {
      const body = await readJson(request, 4096);
      const executor = await getAgentByName(env.ExecutorAgent, "base-mainnet");
      return json(await executor.rejectProposal(String(body.proposalId || ""), session.address));
    }

    if (method === "POST" && url.pathname === "/api/executor/approve") {
      const body = await readJson(request, 4096);
      if (env.LIVE_EXECUTION_ENABLED !== "true") {
        return json({ error: "live_execution_disabled" }, 403);
      }
      const executor = await getAgentByName(env.ExecutorAgent, "base-mainnet");
      const result = await executor.approveProposal(
        String(body.proposalId || ""),
        String(body.idempotencyKey || "") || idempotencyKey(request),
        session.address
      );
      return json({ status: "BROWSER_WALLET_APPROVAL_REQUIRED", proposal: result.proposal, transaction: result.transaction });
    }

    if (method === "POST" && url.pathname === "/api/executor/submit-tx") {
      const body = await readJson(request, 4096);
      const executor = await getAgentByName(env.ExecutorAgent, "base-mainnet");
      return json(await executor.submitTransactionHash(
        String(body.proposalId || ""),
        String(body.txHash || ""),
        String(body.idempotencyKey || "") || idempotencyKey(request),
        session.address
      ));
    }

    if (method === "POST" && url.pathname === "/api/executor/verify") {
      const body = await readJson(request, 4096);
      const executor = await getAgentByName(env.ExecutorAgent, "base-mainnet");
      return json(await executor.verifyReceipt(String(body.proposalId || "")));
    }

    if (method === "POST" && url.pathname === "/api/executor/reconcile") {
      const body = await readJson(request, 4096);
      const executor = await getAgentByName(env.ExecutorAgent, "base-mainnet");
      return json(await executor.reconcileProposal(String(body.proposalId || ""), String(body.note || ""), session.address));
    }

    if (method === "POST" && url.pathname === "/api/executor/mode") {
      const body = await readJson(request, 4096);
      const executor = await getAgentByName(env.ExecutorAgent, "base-mainnet");
      return json(await executor.setMode(String(body.mode || ""), session.address));
    }

    if (method === "POST" && url.pathname === "/api/executor/auto/disable") {
      const executor = await getAgentByName(env.ExecutorAgent, "base-mainnet");
      return json(await executor.disableAuto());
    }

    // Auto-mode key handoff (owner's design): the operator hands the key
    // to the Worker once through the console's password field. It is
    // stored only in Executor DO state until the scanner claims it
    // once, then deleted. It is never logged, never returned, and never
    // appears in /api/status — only booleans are exposed here.
    // Store + remove are operator-only (session address is passed in
    // and enforced again inside the methods); the status read is
    // booleans only and is session-gated like the other desk reads.
    if (method === "POST" && url.pathname === "/api/executor/auto-key") {
      const body = await readJson(request, 4096);
      const executor = await getAgentByName(env.ExecutorAgent, "base-mainnet");
      return json(await executor.storeAutoKey(String(body.key || ""), session.address));
    }

    if (method === "GET" && url.pathname === "/api/executor/auto-key-status") {
      const executor = await getAgentByName(env.ExecutorAgent, "base-mainnet");
      return json(await executor.getAutoKeyStatus());
    }

    // Timed auto-approval windows (1h or 4h, never longer): the
    // operator-only stepping stone toward always-auto. Starting one
    // needs the operator wallet + the explicit click (no token, no
    // phrase), and auto mode must already be set up. Cancelling needs
    // the operator wallet too — stopping is the same bar as starting
    // now that both are one click. The GET is a session-gated read
    // (booleans + expiry, no secrets), like auto-key-status.
    if (method === "POST" && url.pathname === "/api/executor/auto-window") {
      const body = await readJson(request, 4096);
      const executor = await getAgentByName(env.ExecutorAgent, "base-mainnet");
      return json(await executor.startAutoApprovalWindow(Number(body.durationMs), session.address));
    }

    if (method === "POST" && url.pathname === "/api/executor/auto-window/cancel") {
      const executor = await getAgentByName(env.ExecutorAgent, "base-mainnet");
      return json(await executor.cancelAutoApprovalWindow(session.address));
    }

    if (method === "GET" && url.pathname === "/api/executor/auto-window") {
      const executor = await getAgentByName(env.ExecutorAgent, "base-mainnet");
      return json(await executor.getAutoApprovalWindow());
    }

    if (method === "POST" && url.pathname === "/api/executor/auto-key/remove") {
      const executor = await getAgentByName(env.ExecutorAgent, "base-mainnet");
      return json(await executor.removeAutoKey(session.address));
    }

    // Manager live control plane (runtime tuning only — safeguards are
    // fixed constants and can never change here). Session-gated read
    // for the scanner + UI; reset is an explicit operator action
    // (session address is passed in and enforced again inside).
    if (method === "GET" && url.pathname === "/api/monitor/tuning") {
      const manager = await getAgentByName(env.ManagerAgent, "operator-console");
      return json({ tuning: await manager.getTuning() });
    }

    if (method === "POST" && url.pathname === "/api/manager/tuning/reset") {
      const manager = await getAgentByName(env.ManagerAgent, "operator-console");
      return json(await manager.resetTuning(session.address));
    }

    return json({ error: "Not found" }, 404);
  } catch (error) {
    const message = String(error?.message || "Request failed");
    if (message === "live_execution_disabled") return json({ error: "live_execution_disabled" }, 403);
    console.error(JSON.stringify({ message: "API request failed", path: url.pathname, error: message }));
    return json({ error: message }, 400);
  }
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (url.pathname === "/mcp") return handleMcpRequest(request, env, ctx);
    if (url.pathname.startsWith("/api/")) return handleApi(request, env, ctx);
    if (url.pathname.startsWith("/agents/")) return json({ error: "Agent endpoints are internal; use the command-center API." }, 404);
    return env.ASSETS.fetch(request);
  },

  async scheduled(_event, env, ctx) {
    // Keep the single production scanner process supervised independently of the agent jobs.
    const scanner = env.ScannerContainer?.getByName ? env.ScannerContainer.getByName("base-mainnet") : null;
    if (scanner) {
      ctx.waitUntil(scanner.ensureRunning().catch((error) => {
        console.error(JSON.stringify({ message: "scanner container supervision failed", error: String(error?.message || error).slice(0, 200) }));
      }));
    }

    // Operating schedule (Phase 11): every job runs through the
    // Manager's single coordination point (runScheduledJob), which
    // enforces each job's own cadence + no-overlap lock. The 1-minute
    // cron tick does NOT mean every external API/RPC is queried every
    // minute — monitor_refresh runs every minute only because its
    // cadence is 1 minute, while position_health runs every 5 and
    // performance_reconciliation every 15. Cadences live in
    // src/domain/schedule.js.
    const manager = await getAgentByName(env.ManagerAgent, "operator-console");
    for (const jobId of SCHEDULE_JOB_IDS) {
      ctx.waitUntil(manager.runScheduledJob(jobId).catch((error) => {
        console.error(JSON.stringify({ message: "scheduled job failed", job: jobId, error: String(error?.message || error) }));
      }));
    }
  }
};
