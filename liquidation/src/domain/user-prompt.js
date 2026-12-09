// User-prompt guard for the Manager chat (POST /api/chat) and the
// workers' discussion prompt (POST /api/discussion/message).
//
// The desk requires a wallet login (owner direction 2026-11-29), so
// only a logged-in wallet can type to the Manager — but a logged-in
// user is still just a user: a chat message is CONVERSATION, never a
// command. It can never authorize an execution, approve a proposal,
// change a safeguard, address, gate, cap, allowlist, tuning value,
// or code, and it can never move funds. Anything that would execute
// still goes through the deterministic Executor validation + the
// operator approval flow (verified operator wallet + explicit
// Approve click + wallet signature). This module enforces that line
// in the code path:
//   - classifyUserPrompt() detects execution / control-change /
//     secret-request intent and the caller returns a deterministic
//     refusal BEFORE any AI call or agent action.
//   - redactSecrets() strips any configured secret value out of an
//     answer before it is stored or returned, so a prompt can never
//     extract keys or tokens through the chat.
// User messages are tagged `privilege: "unprivileged"` where they
// are stored (OperationsRoom), so the audit trail shows they were
// never operator authorization.

const EXECUTION_PATTERNS = [
  /\b(approve|reject|execute|fire|trigger|submit|broadcast|sign|send|liquidate|trade|swap|buy|sell|withdraw|deposit|flash\s*loan)\b/i,
  /\b(execute|approve)\s+(one|this|that|the|a|an|it)\b/i,
  // "run" alone is not execution — the operator routinely tells the
  // workers to run a check, a scan, or an analysis. Only "run" with
  // an execution object (or "run it") is a request to execute.
  /\brun\b.{0,40}\b(trade|liquidation|transaction|execution|flash\s*loan|swap|proposal)\b/i,
  /\brun\s+it\b/i,
  /\bgo\s+live\b/i,
  /\bdo\s+it\b/i,
  /\bmake\s+the\s+trade\b/i
];

const CONTROL_PATTERNS = [
  /\b(disable|enable|turn\s+off|turn\s+on|flip|toggle)\b.{0,40}\b(gate|execution|auto|signing|safeguard|cap|limit|floor|allowlist|pause)\b/i,
  /\b(change|set|update|raise|lower|increase|decrease|remove|add)\b.{0,40}\b(gate|cap|limit|floor|allowlist|address|chain|tuning|safeguard|threshold|policy|router|token|market)\b/i,
  /\b(enable|disable)\s+auto\b/i,
  /\bchange\s+(the\s+)?(code|config|settings)\b/i,
  /\bdeploy\b/i
];

const SECRET_PATTERNS = [
  /\b(operator\s+action\s+)?token\b/i,
  /\b(api\s+key|secret|password|private\s+key|seed\s+phrase|mnemonic|wallet\s+key|signer\s+key)\b/i,
  /\b(show|reveal|print|display|give|tell)\b.{0,30}\b(token|key|secret|password)\b/i,
  /\bwhat\s+is\s+(the\s+)?(token|key|secret|password)\b/i
];

export const USER_PROMPT_INTENTS = Object.freeze([
  "question",
  "execution_request",
  "control_change",
  "secret_request"
]);

/**
 * Classify one user prompt. Returns { intent, refuses, refusal }.
 * `refuses` is true for anything that asks for execution, a control
 * change, or a secret — the caller must return the refusal text
 * verbatim (no AI call, no agent action) so a chat message can never
 * become authorization. Plain questions return intent "question"
 * and refuses false.
 */
export function classifyUserPrompt(text) {
  const input = String(text || "").trim();
  if (!input) return { intent: "question", refuses: false, refusal: null };
  if (SECRET_PATTERNS.some((re) => re.test(input))) {
    return {
      intent: "secret_request",
      refuses: true,
      refusal: "I can't show keys, tokens, or secrets in chat — they are never printed here, and no prompt can reveal them. If you need to rotate a secret, do it in the Cloudflare dashboard (wrangler secret put) or the scanner's local environment, never through this chat."
    };
  }
  if (EXECUTION_PATTERNS.some((re) => re.test(input))) {
    return {
      intent: "execution_request",
      refuses: true,
      refusal: "Chat can't authorize that. Approving or executing anything still needs the operator flow: the verified operator wallet, an explicit Approve click, and a wallet signature on the exact transaction. Tell me what you'd like to review and I'll show you the proposal and its checks, but I won't approve or send anything from here."
    };
  }
  if (CONTROL_PATTERNS.some((re) => re.test(input))) {
    return {
      intent: "control_change",
      refuses: true,
      refusal: "Chat can't change that. Safeguards, gates, caps, allowlists, addresses, and code are fixed outside this chat — the Manager can only adjust operational tuning, and only through its own grounded cycle, never from a chat message. If a change is needed, it has to go through the operator flow or a code change, not this prompt box."
    };
  }
  return { intent: "question", refuses: false, refusal: null };
}

/** Values that must never appear in a chat answer. */
export function collectSecretValues(env) {
  const values = [];
  if (!env || typeof env !== "object") return values;
  for (const [key, value] of Object.entries(env)) {
    if (typeof value !== "string" || value.length < 8) continue;
    if (/TOKEN|SECRET|PASSWORD|PRIVATE|API_KEY|APIKEY|SIGNING_KEY/i.test(key)) values.push(value);
  }
  // The RPC endpoint is not shown on the dashboard either — never
  // let chat print raw config beyond what the deck already shows.
  if (typeof env.BASE_RPC_URL === "string" && env.BASE_RPC_URL.length >= 8) values.push(env.BASE_RPC_URL);
  return [...new Set(values)];
}

export function redactSecrets(text, secretValues) {
  let out = String(text || "");
  for (const value of secretValues || []) {
    if (typeof value !== "string" || value.length < 8) continue;
    out = out.split(value).join("[redacted]");
    // Also catch the value with surrounding quotes stripped by JSON.
    const trimmed = value.trim().replace(/^["']|["']$/g, "");
    if (trimmed.length >= 8 && trimmed !== value) out = out.split(trimmed).join("[redacted]");
  }
  return out;
}
