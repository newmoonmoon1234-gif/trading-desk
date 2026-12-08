import fs from "node:fs/promises";
import path from "node:path";
import { spawnSync } from "node:child_process";

const files = [
  "src/index.js",
  "src/agents.js",
  "src/domain/risk.js",
  "src/domain/strategies.js",
  "src/domain/morpho.js",
  "src/domain/morpho-execution.js",
  "src/domain/director.js",
  "src/domain/execution-validation.js",
  "src/domain/history.js",
  "src/domain/schedule.js",
  "src/scanner-container.js",
  "src/mcp.js",
  "src/domain/mcp-token.js",
  "public/app.js"
];
let failed = false;
for (const file of files) {
  const result = spawnSync(process.execPath, ["--check", file], { encoding: "utf8" });
  if (result.status !== 0) {
    failed = true;
    process.stderr.write(`${file}:\n${result.stderr || result.stdout}`);
  } else {
    process.stdout.write(`PASS ${file}\n`);
  }
}

const configText = await fs.readFile("wrangler.jsonc", "utf8");
try {
  const config = JSON.parse(configText);
  if (config.compatibility_date !== "2026-11-26") throw new Error("Unexpected compatibility date");
  if (!config.ai?.binding || config.ai.binding !== "AI") throw new Error("Workers AI binding missing");
  if (config.vars?.AI_MODEL !== "@cf/zai-org/glm-4.7-flash") throw new Error("AI_MODEL must be @cf/zai-org/glm-4.7-flash");
  if (config.vars?.AI_REASONING_MODEL !== "@cf/openai/gpt-oss-120b") throw new Error("AI_REASONING_MODEL must remain @cf/openai/gpt-oss-120b for Director/tuning");
  if (config.observability?.redact_query_string !== true) throw new Error("observability.redact_query_string must be true to avoid retaining request query strings in logs and traces");
  const bindings = config.durable_objects?.bindings || [];
  const container = (config.containers || []).find((item) => item.class_name === "ScannerContainer");
  if (!container || container.scheduling_policy !== "durable_object" || !container.images?.scanner?.dockerfile) throw new Error("ScannerContainer image configuration missing");
  const required = ["ManagerAgent", "MonitorAgent", "ExecutorAgent", "OperationsRoom", "ScannerContainer"];
  for (const name of required) {
    if (!bindings.some((binding) => binding.name === name && binding.class_name === name)) throw new Error(`Durable Object binding missing: ${name}`);
  }
  // Owner-authorized 2026-11-26 (commit 8831b7f3): live execution is ON.
  // This still guards against accidental drift — any other value fails.
  if (config.vars?.LIVE_EXECUTION_ENABLED !== "true") throw new Error("LIVE_EXECUTION_ENABLED must be \"true\" (owner-authorized 2026-11-26, commit 8831b7f3)");
  if (config.vars?.MAX_AGGREGATE_FEE_ETH !== "0.00012") throw new Error("MAX_AGGREGATE_FEE_ETH var missing or not 0.00012");
  // Owner-authorized full go 2026-11-29 (commits 1309654, 21cfbcc):
  // the DEX arbitrage and Morpho strategies are enabled. These are
  // the approved gate values — any other value fails, so an
  // accidental flip (or a revert to "false") is caught. The existing
  // LIVE_EXECUTION_ENABLED flag above is untouched.
  for (const gate of ["DEX_ARBITRAGE_PREPARE_ENABLED", "DEX_ARBITRAGE_EXECUTION_ENABLED", "MORPHO_PREPARE_ENABLED", "MORPHO_EXECUTION_ENABLED"]) {
    if (config.vars?.[gate] !== "true") throw new Error(`${gate} must be "true" (owner-authorized full go, 2026-11-29)`);
  }
  // Morpho market allowlist: exactly the one reviewed market
  // (cbBTC/USDC, owner decision 2026-11-29, commit 21cfbcc). The
  // Executor parses it in src/domain/strategies.js and passes it to
  // validation. An empty allowlist — or any other market — fails.
  if (config.vars?.MORPHO_MARKET_ALLOWLIST !== "0x9103c3b4e834476c9a62ea009ba2c884ee42e94e6e314a26f04d312434191836") throw new Error("MORPHO_MARKET_ALLOWLIST must be exactly the reviewed cbBTC/USDC market 0x9103...1836");
  // Morpho approved assets: exactly the two reviewed tokens — USDC
  // (loan) and cbBTC (collateral). The Worker does not read this var
  // (only the scanner does, via morphoConfigFromEnv); it is pinned
  // here as the recorded decision so a drift is caught.
  if (config.vars?.MORPHO_APPROVED_ASSETS !== "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913,0xcbB7C0000aB88B473b1f5aFd9ef808440eed33Bf") throw new Error("MORPHO_APPROVED_ASSETS must be exactly USDC,cbBTC (the reviewed loan/collateral pair)");
  // Open-mode opt-ins stay OFF: single-market allowlist only for
  // Morpho and the fixed ARB_PAIRS list for arbitrage. Both vars
  // must be exactly "false" — a typo like "yes" fails the check
  // instead of silently enabling open mode, and "true" fails because
  // open mode is not the approved state.
  for (const flag of ["MORPHO_ALLOW_ANY_MARKET", "ARB_ALLOW_ANY_PAIR"]) {
    if (config.vars?.[flag] !== "false") {
      throw new Error(`${flag} must be "false" (open mode off — single-market allowlist / fixed pairs only)`);
    }
  }
  if (!bindings.some((binding) => binding.name === "OperationsRoom" && binding.class_name === "OperationsRoom")) throw new Error("OperationsRoom binding missing");
  if (!(config.migrations || []).some((migration) => (migration.new_sqlite_classes || []).includes("OperationsRoom"))) throw new Error("OperationsRoom SQLite migration missing");
  process.stdout.write("PASS wrangler.jsonc structure and safety defaults\n");
} catch (error) {
  failed = true;
  process.stderr.write(`wrangler.jsonc: ${error.message}\n`);
}

// No EXECUTION_ADAPTER references may remain in the Worker source: the
// outbound signer-adapter path is retired (scanner push + browser wallet).
// OWNER_PRIVATE_KEY: no key material anywhere in src/ or public/
// (never in the Worker or the browser — the Worker holds the key only
// as the DO-state field `autoKey`, never as OWNER_PRIVATE_KEY). In
// scanner/ the ONLY allowed occurrences are process.env reads/writes:
//   - scanner/prepare.mjs: a process.env read inside
//     signAndBroadcastApprovedTx (the auto-mode local signer).
//   - scanner/adapter.mjs: process.env reads/writes in hasLocalKey /
//     saveLocalKey / dropLocalKey (the one-time claim handoff: the
//     claimed key is written to the runtime .env as OWNER_PRIVATE_KEY,
//     0600, and held in memory; never logged, never transmitted).
// The key itself is never committed, never logged, never transmitted
// except in the one-time handoff (owner's explicit design, 2026-11-27),
// and never entered through a web UI field other than the console's
// password-type auto-key input. ExecutorAgent.getStatus() must strip
// `autoKey` before returning state (see the getStatus check below).
async function grepFiles(dir, pattern) {
  const hits = [];
  async function walk(current) {
    const entries = await fs.readdir(current, { withFileTypes: true });
    for (const entry of entries) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) await walk(full);
      else if (/\.(js|mjs|ts|md|jsonc?)$/.test(entry.name)) {
        const text = await fs.readFile(full, "utf8");
        if (pattern.test(text)) hits.push(full);
      }
    }
  }
  await walk(dir);
  return hits;
}

try {
  const adapterHits = await grepFiles("src", /EXECUTION_ADAPTER/);
  if (adapterHits.length > 0) throw new Error(`EXECUTION_ADAPTER references remain in src/: ${adapterHits.join(", ")}`);
  const keyHitsSrc = await grepFiles("src", /OWNER_PRIVATE_KEY/);
  if (keyHitsSrc.length > 0) throw new Error(`OWNER_PRIVATE_KEY references remain in src/: ${keyHitsSrc.join(", ")}`);
  const keyHitsPublic = await grepFiles("public", /OWNER_PRIVATE_KEY/);
  if (keyHitsPublic.length > 0) throw new Error(`OWNER_PRIVATE_KEY references remain in public/: ${keyHitsPublic.join(", ")}`);
  // Test files use test-only keys against a temp .env — they are
  // excluded from this check (no key material leaves the test).
  const keyHitsScanner = (await grepFiles("scanner", /OWNER_PRIVATE_KEY/)).filter((file) => !file.startsWith("scanner/test/"));
  const allowedScanner = ["scanner/prepare.mjs", "scanner/adapter.mjs", "scanner/index.mjs"];
  const otherScanner = keyHitsScanner.filter((file) => !allowedScanner.includes(file));
  if (otherScanner.length > 0) throw new Error(`OWNER_PRIVATE_KEY references remain in scanner files other than ${allowedScanner.join(", ")}: ${otherScanner.join(", ")}`);
  // Documentation mentions (comments) and the "is missing" error
  // string are not key reads: strip comments and string literals,
  // then every remaining mention must be a process.env read/write.
  const stripCode = (text) => text
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/\/\/.*$/gm, "")
    .replace(/'(?:[^'\\]|\\.)*'|"(?:[^"\\]|\\.)*"|`(?:[^`\\]|\\.)*`/g, "");
  for (const file of allowedScanner) {
    if (!keyHitsScanner.includes(file)) continue;
    const codeOnly = stripCode(await fs.readFile(file, "utf8"));
    const allOccurrences = codeOnly.match(/OWNER_PRIVATE_KEY/g) || [];
    const envReads = codeOnly.match(/process\.env\.OWNER_PRIVATE_KEY/g) || [];
    if (allOccurrences.length !== envReads.length) {
      throw new Error(`${file} mentions OWNER_PRIVATE_KEY outside a process.env read/write`);
    }
  }
  if (keyHitsScanner.includes("scanner/prepare.mjs")) {
    const prepareText = await fs.readFile("scanner/prepare.mjs", "utf8");
    const codeOnly = stripCode(prepareText);
    const envReads = codeOnly.match(/process\.env\.OWNER_PRIVATE_KEY/g) || [];
    if (envReads.length === 0) throw new Error("scanner/prepare.mjs has no process.env OWNER_PRIVATE_KEY read");
    const fnStart = codeOnly.indexOf("export async function signAndBroadcastApprovedTx");
    if (fnStart < 0) throw new Error("signAndBroadcastApprovedTx not found in scanner/prepare.mjs");
    let searchFrom = 0;
    for (const _ of envReads) {
      const at = codeOnly.indexOf("process.env.OWNER_PRIVATE_KEY", searchFrom);
      if (at < fnStart) throw new Error("OWNER_PRIVATE_KEY is read outside signAndBroadcastApprovedTx");
      searchFrom = at + 1;
    }
  }
  process.stdout.write("PASS no EXECUTION_ADAPTER in src/; OWNER_PRIVATE_KEY only as scanner-local process.env reads/writes (prepare.mjs signer, adapter.mjs claim handoff)\n");
  // ExecutorAgent.getStatus() must strip the auto-mode key: /api/status
  // is a public GET and feeds the dashboard and the Manager chat.
  const agentsText = await fs.readFile("src/agents.js", "utf8");
  const executorStart = agentsText.indexOf("export class ExecutorAgent");
  const managerStart = agentsText.indexOf("export class ManagerAgent");
  if (executorStart < 0 || managerStart < 0 || managerStart <= executorStart) throw new Error("ExecutorAgent / ManagerAgent class boundaries not found in src/agents.js");
  const executorBody = agentsText.slice(executorStart, managerStart);
  if (!executorBody.includes("autoKey")) throw new Error("ExecutorAgent must hold the auto-mode key handoff state (autoKey)");
  // Phase 8/10: getStatus() strips both the auto-mode key AND the
  // private strategy positions (positions are served only through
  // the operator-authenticated /api/strategies/positions endpoint).
  // getStatus() must strip the auto-mode key and the private strategy
  // positions from the returned state. The destructuring may also
  // strip other private fields (e.g. chatHistory, served only through
  // getChatHistory()), so verify the two required names are
  // destructured out rather than matching an exact line.
  const getStatusStart = executorBody.indexOf("async getStatus()");
  if (getStatusStart < 0) throw new Error("ExecutorAgent.getStatus() not found");
  const getStatusBody = executorBody.slice(getStatusStart, getStatusStart + 1500);
  const strip = getStatusBody.match(/const\s*\{([^}]*)\}\s*=\s*state/);
  if (!strip || !strip[1].includes("autoKey") || !strip[1].includes("strategyPositions") || !strip[1].includes("chatHistory")) {
    throw new Error("ExecutorAgent.getStatus() must destructure autoKey, strategyPositions, and chatHistory out of the returned state");
  }
  // getStatus may sanitize by returning the rest object directly or
  // by spreading it into a derived object with safe public fields.
  // Both patterns are safe only after the private fields above are
  // removed from the source state.
  if (!getStatusBody.includes("...rest")) {
    throw new Error("ExecutorAgent.getStatus() must return the sanitized rest object, not raw state");
  }
  process.stdout.write("PASS ExecutorAgent.getStatus() strips the auto-mode key\n");
} catch (error) {
  failed = true;
  process.stderr.write(`retired-path check: ${error.message}\n`);
}

// Wallet login is required to use the desk (owner direction
// 2026-11-29): the session gate lives in src/index.js
// (requireSession / requireOperator) and the login routes are
// /api/operations/wallet, /api/operations/wallet/verify, and
// /api/operations/wallet/acceptance. The old removed-auth strings
// below must not come back (CONTROL_PASSWORD / SESSION_SECRET /
// session cookie handling were removed with the first login gate).
try {
  const indexText = await fs.readFile("src/index.js", "utf8");
  for (const forbidden of ["CONTROL_PASSWORD", "SESSION_SECRET", "blcc_session", "/api/login", "/api/logout", "validSession"]) {
    if (indexText.includes(forbidden)) throw new Error(`Removed session-auth string still present in src/index.js: ${forbidden}`);
  }
  const requiredRoutes = [
    "/api/mcp/credentials",
    "/api/mcp/credentials/revoke",
    "/api/scanner/prepare",
    "/api/scanner/snapshot",
    "/api/scanner/strategy-snapshot",
    "/api/scanner/submit-tx",
    "/api/scanner/proposal/",
    "/api/scanner/auto-key/claim",
    "/api/operations/wallet",
    "/api/operations/wallet/verify",
    "/api/operations/wallet/acceptance",
    "/api/strategies",
    "/api/strategies/history",
    "/api/strategies/performance",
    "/api/strategies/opportunities",
    "/api/strategies/positions",
    "/api/schedule",
    "/api/executor/proposal/",
    "/api/executor/submit-tx",
    "/api/executor/verify",
    "/api/executor/reconcile",
    "/api/executor/mode",
    "/api/executor/auto/disable",
    "/api/executor/auto-key",
    "/api/executor/auto-key-status",
    "/api/executor/auto-key/remove",
    "/api/monitor/tuning",
    "/api/manager/tuning/reset"
  ];
  for (const route of requiredRoutes) {
    if (!indexText.includes(route)) throw new Error(`src/index.js is missing route: ${route}`);
  }
  if (indexText.includes("/api/executor/prepare")) throw new Error("Old POST /api/executor/prepare route must be removed");
  if (!indexText.includes("live_execution_disabled")) throw new Error("src/index.js must return live_execution_disabled when the live gate is off");
  process.stdout.write("PASS src/index.js routes, wallet login routes, live gate present\n");
} catch (error) {
  failed = true;
  process.stderr.write(`routes check: ${error.message}\n`);
}

// Wallet session + operator gate (owner direction 2026-11-29): the
// desk requires a logged-in wallet, and operator actions require a
// session whose wallet is OPERATOR_ADDRESS. There is no operator
// token and no typed approval phrase anymore — those strings must
// not come back in the server. (The UI assertions live in the same
// section's app.js half, updated with the UI change.)
try {
  const indexText = await fs.readFile("src/index.js", "utf8");
  const agentsText = await fs.readFile("src/agents.js", "utf8");
  for (const forbidden of ["OPERATOR_ACTION_TOKEN", "operatorActionAuth", "EXECUTE ONE BASE LIQUIDATION", "ENABLE AUTO EXECUTION", "confirmationPhrase"]) {
    if (indexText.includes(forbidden)) throw new Error(`Removed token/phrase string still present in src/index.js: ${forbidden}`);
    if (agentsText.includes(forbidden)) throw new Error(`Removed token/phrase string still present in src/agents.js: ${forbidden}`);
  }
  // The gate functions and path sets must exist in the router.
  for (const required of ["function requireSession", "function requireOperator", "SESSION_GET_PATHS", "SESSION_POST_PATHS", "OPERATOR_POST_PATHS", "isLoginRoute"]) {
    if (!indexText.includes(required)) throw new Error(`src/index.js is missing the wallet gate: ${required}`);
  }
  // Desk data reads are session-gated (not operator-token gated).
  const sessionReadPaths = [
    "/api/status",
    "/api/discussion",
    "/api/manager/messages",
    "/api/thread-memory",
    "/api/strategies/history",
    "/api/strategies/performance",
    "/api/strategies/opportunities",
    "/api/strategies/positions",
    "/api/schedule"
  ];
  for (const path of sessionReadPaths) {
    if (!indexText.includes(`"${path}"`)) throw new Error(`src/index.js SESSION_GET_PATHS is missing: ${path}`);
  }
  // Operator actions are operator-gated, including pause/resume.
  const operatorPaths = [
    "/api/mcp/credentials",
    "/api/mcp/credentials/revoke",
    "/api/executor/reject",
    "/api/executor/approve",
    "/api/executor/submit-tx",
    "/api/executor/reconcile",
    "/api/executor/mode",
    "/api/executor/auto-key",
    "/api/executor/auto-key/remove",
    "/api/executor/auto-window",
    "/api/executor/auto-window/cancel",
    "/api/manager/tuning/reset"
  ];
  for (const path of operatorPaths) {
    if (!indexText.includes(`"${path}"`)) throw new Error(`src/index.js OPERATOR_POST_PATHS is missing: ${path}`);
  }
  if (!indexText.includes("isStrategyPauseResumePath(url.pathname)")) throw new Error("src/index.js must enforce the operator gate on per-strategy pause/resume paths");
  // The agent methods enforce the operator binding again (defense in
  // depth) — the helper must exist and the operator methods must call it.
  if (!agentsText.includes("function requireOperatorWallet")) throw new Error("src/agents.js must define requireOperatorWallet");
  for (const method of ["approveProposal", "rejectProposal", "submitTransactionHash", "reconcileProposal", "setMode", "startAutoApprovalWindow", "cancelAutoApprovalWindow", "setStrategyPaused", "storeAutoKey", "removeAutoKey", "resetTuning"]) {
    const start = agentsText.indexOf(`async ${method}(`);
    if (start < 0) throw new Error(`src/agents.js is missing method: ${method}`);
    const body = agentsText.slice(start, start + 1200);
    if (!body.includes("requireOperatorWallet")) throw new Error(`src/agents.js ${method} must enforce the operator-wallet binding`);
  }
  // The signed-login path must exist: challenge issue + verify + acceptance.
  for (const required of ["issueLoginChallenge", "verifyWalletLogin", "getWalletAcceptance", "verifyLoginSignature", "createLoginChallenge"]) {
    if (!agentsText.includes(required)) throw new Error(`src/agents.js is missing the signed-login path: ${required}`);
  }
  process.stdout.write("PASS wallet session + operator gate (server), no token/phrase strings\n");
} catch (error) {
  failed = true;
  process.stderr.write(`operator gate check: ${error.message}\n`);
}

// UI half of the same gate: the browser code must never prompt for a
// token or a phrase, and must carry the wallet session on every desk
// call. The login screen + entry banner must exist in the markup.
try {
  const appText = await fs.readFile("public/app.js", "utf8");
  const htmlText = await fs.readFile("public/index.html", "utf8");
  for (const forbidden of [
    "OPERATOR_ACTION_TOKEN", "operatorActionToken", "Operator action token",
    "Operator authorization cancelled", "EXECUTE ONE BASE LIQUIDATION",
    "ENABLE AUTO EXECUTION", "confirmationPhrase", "APPROVE_PHRASE", "AUTO_PHRASE",
    "window.prompt"
  ]) {
    if (appText.includes(forbidden)) throw new Error(`Removed token/phrase/prompt string still present in public/app.js: ${forbidden}`);
    if (htmlText.includes(forbidden)) throw new Error(`Removed token/phrase/prompt string still present in public/index.html: ${forbidden}`);
  }
  // No token/phrase fields may survive in the markup.
  for (const forbiddenId of ["autoPhrase", "autoWindowPhrase", "approvalPhrase"]) {
    if (htmlText.includes(forbiddenId)) throw new Error(`Removed token/phrase field still present in public/index.html: #${forbiddenId}`);
  }
  // The session must ride on every desk call.
  for (const required of ["x-wallet-address", "x-wallet-session", "sessionHeaders()", "personal_sign", "/api/operations/wallet/verify"]) {
    if (!appText.includes(required)) throw new Error(`public/app.js is missing the wallet-login flow: ${required}`);
  }
  // Login screen + entry banner (disclosure, both checkboxes, sign-in).
  for (const required of ["loginScreen", "loginEntryBanner", "loginTermsCheck", "loginPrivacyCheck", "loginSignInButton", "loginConnectButton", "Enter at your own risk"]) {
    if (!htmlText.includes(required)) throw new Error(`public/index.html is missing the entry flow: ${required}`);
  }
  if (!htmlText.includes("/privacy.html")) throw new Error("public/index.html must link the Privacy Policy page");
  if (!htmlText.includes("/terms.html")) throw new Error("public/index.html must link the Terms of Service page");
  await fs.access("public/privacy.html");
  process.stdout.write("PASS wallet login UI: no token/phrase prompts, session headers, entry banner present\n");
} catch (error) {
  failed = true;
  process.stderr.write(`wallet login UI check: ${error.message}\n`);
}

if (failed) process.exitCode = 1;
