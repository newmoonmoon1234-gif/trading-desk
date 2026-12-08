// Wallet accounts (flashloan.click desk): a wallet that connects to
// the site automatically gets an account keyed by its address — no
// separate signup. The account remembers that wallet's own activity
// on the desk (proposals seen/approved, executions, approval windows
// it enabled, discussion participation) and shows it in the account
// section. Sign out ends the session but keeps the account and its
// history; deleting removes the account and its history entirely.
//
// Entry gate (owner direction 2026-11-29): before a session is
// created the wallet must accept the Terms of Service and the Privacy
// Policy — both flags, recorded per account (termsAcceptedAt /
// privacyAcceptedAt) at login, so a returning wallet is not asked
// again. The server refuses to create a session without acceptance
// on record (either fresh flags in the login, or a prior acceptance).
//
// Privacy is enforced server-side, not by hiding UI: every account
// read/write requires the per-account session token the Worker issues
// at login time (kept in page memory only, never localStorage).
// Without the token for THAT address the server refuses — wallet A
// can never read, write, or delete wallet B's account.
//
// An account is an identity, never an authorization: it grants no
// execution approval, no gate/cap/allowlist change, and no
// operator-only action. Those need the operator wallet — a verified
// signature from the configured OPERATOR_ADDRESS — and an account
// session token is never accepted as operator authorization.
//
// Storage: one record per address inside the OperationsRoom Durable
// Object state (`walletAccounts`), following the same pattern as the
// discussion thread and thread memory. Records are JSON-plain so the
// DO can store them directly.
export const WALLET_ACCOUNT_HISTORY_MAX = 200;

export const WALLET_ACCOUNT_ACTIVITY_TYPES = Object.freeze([
  "wallet_connected",
  "proposal_viewed",
  "proposal_approved",
  "execution_submitted",
  "execution_verified",
  "approval_window_started",
  "approval_window_cancelled",
  "discussion_posted",
  "wallet_signed_out"
]);

// Exact confirmation phrase the user must type to delete an account.
// Deleting is deliberate and irreversible: the record and its whole
// history are removed, and reconnecting afterwards starts fresh.
export const DELETE_ACCOUNT_CONFIRMATION = "DELETE MY ACCOUNT";

const ADDRESS_RE = /^0x[a-f0-9]{40}$/;

/** Lowercase a wallet address, or null when it is not an address. */
export function normalizeWalletAddress(address) {
  const value = String(address || "").trim().toLowerCase();
  return ADDRESS_RE.test(value) ? value : null;
}

/** A fresh per-account session token (page memory only, never stored in a cookie or localStorage). */
export function newWalletSessionToken() {
  return crypto.randomUUID();
}

/** A new account record for an address that has never connected before. */
export function createWalletAccount(address, now = new Date().toISOString()) {
  return {
    address,
    createdAt: now,
    lastSeenAt: now,
    // Entry acceptance (Terms + Privacy) — null until the wallet
    // accepts at login; recorded once and kept, so a returning
    // wallet is not asked again.
    termsAcceptedAt: null,
    privacyAcceptedAt: null,
    history: []
  };
}

/** True when the account has accepted BOTH the Terms and the Privacy Policy. */
export function hasEntryAcceptance(record) {
  return Boolean(record && typeof record === "object" && record.termsAcceptedAt && record.privacyAcceptedAt);
}

/**
 * Record entry acceptance on an account (pure). Sets both timestamps
 * when they are not already set — the first acceptance is kept, so a
 * re-login does not rewrite the original acceptance moment. Returns a
 * new record.
 */
export function recordEntryAcceptance(record, now = new Date().toISOString()) {
  if (!record || typeof record !== "object") throw new Error("recordEntryAcceptance requires an account record");
  return {
    ...record,
    termsAcceptedAt: record.termsAcceptedAt || now,
    privacyAcceptedAt: record.privacyAcceptedAt || now
  };
}

/**
 * Public view of a stored record: everything the account page shows.
 * The session token is NEVER part of the public view — it is issued
 * once at connect and checked on every later call.
 */
export function publicWalletAccount(record) {
  if (!record || typeof record !== "object") return null;
  return {
    address: record.address,
    createdAt: record.createdAt,
    lastSeenAt: record.lastSeenAt,
    termsAcceptedAt: record.termsAcceptedAt || null,
    privacyAcceptedAt: record.privacyAcceptedAt || null,
    history: Array.isArray(record.history) ? [...record.history] : []
  };
}

/**
 * Append one activity entry to a record (pure). `type` must be one of
 * WALLET_ACCOUNT_ACTIVITY_TYPES; `details` is a small JSON-plain
 * object (strings sliced, never a secret). History is newest first,
 * capped at WALLET_ACCOUNT_HISTORY_MAX. Returns a new record.
 */
export function appendWalletActivity(record, type, details = {}, now = new Date().toISOString()) {
  if (!record || typeof record !== "object") throw new Error("appendWalletActivity requires an account record");
  if (!WALLET_ACCOUNT_ACTIVITY_TYPES.includes(String(type))) {
    throw new Error(`Unknown wallet activity type "${String(type)}"`);
  }
  const cleanDetails = {};
  if (details && typeof details === "object") {
    for (const [key, value] of Object.entries(details)) {
      if (typeof value === "string") cleanDetails[String(key).slice(0, 64)] = value.slice(0, 200);
      else if (typeof value === "number" || typeof value === "boolean") cleanDetails[String(key).slice(0, 64)] = value;
    }
  }
  const entry = {
    id: crypto.randomUUID(),
    type: String(type),
    at: now,
    details: cleanDetails
  };
  const history = [entry, ...(Array.isArray(record.history) ? record.history : [])].slice(0, WALLET_ACCOUNT_HISTORY_MAX);
  return { ...record, lastSeenAt: now, history };
}

/** True when `confirmation` is exactly the delete phrase (no trimming, no case folding). */
export function deleteConfirmationMatches(confirmation) {
  return String(confirmation || "") === DELETE_ACCOUNT_CONFIRMATION;
}
