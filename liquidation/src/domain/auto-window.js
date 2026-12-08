// Time-boxed auto-approval windows (pure).
//
// Instead of a fully-auto mode, the operator can switch the bot to
// auto-approving for 1 hour or 4 hours at a time — the stepping stone
// toward an always-approve fully auto bot. The window is server-side
// state (Executor Durable Object) with an explicit expiry timestamp.
// It is NEVER client-side, never localStorage, never trusted browser
// time alone: expiry is enforced by the Worker at decision time, on
// every single approval check (maybeAutoApprove).
//
// Rules, enforced here and in the Executor:
//   - Only two durations exist: exactly 1 hour (3,600,000 ms) and
//     exactly 4 hours (14,400,000 ms). There is no "forever" option
//     in this path, and no way to express one: a duration that is not
//     in the allow-list is rejected. A future always-on mode would be
//     a separate, deliberate operator decision, not an extension.
//   - A window never self-extends: expiry only moves when the
//     operator starts a NEW window (fresh operator action, fresh
//     window id). An approval never touches the window.
//   - When the window lapses, the bot returns to manual approval
//     immediately — no grace period, no silent extension.
//   - A window waives ONLY the per-transaction manual approval.
//     Every other check stays exactly as it is: deterministic
//     Executor validation, strategy gates, allowlists, per-token loan
//     caps, min net profit, per-cycle and per-day limits
//     (MAX_AUTO_EXECUTIONS_PER_DAY), and the simulation must have
//     passed. A proposal that fails any of those is still rejected,
//     window or not.
//   - The window rides on the existing auto-mode signing path: it can
//     only auto-approve when the operator has already set up auto-mode
//     signing (mode auto + autoEnabled). No new key flow, no new
//     secret anywhere. AUTO_SIGNING_ENABLED stays false by default.

export const AUTO_WINDOW_DURATIONS_MS = Object.freeze([3600000, 14400000]);
export const AUTO_WINDOW_1H_MS = 3600000;
export const AUTO_WINDOW_4H_MS = 14400000;
export const AUTO_WINDOW_MAX_MS = 14400000;

export const AUTO_WINDOW_LABELS = Object.freeze({
  3600000: "1 hour",
  14400000: "4 hours"
});

export function isValidAutoWindowDuration(durationMs) {
  return AUTO_WINDOW_DURATIONS_MS.includes(Number(durationMs));
}

/**
 * Create a window starting at `nowMs` (defaults to Date.now()).
 * Throws unless durationMs is exactly 1h or 4h — there is no other
 * duration, and "forever" cannot be expressed here.
 */
export function createAutoApprovalWindow(durationMs, nowMs = Date.now()) {
  const duration = Number(durationMs);
  if (!isValidAutoWindowDuration(duration)) {
    throw new Error(`Auto-approval window must be exactly 1 hour or 4 hours (got ${String(durationMs).slice(0, 20)})`);
  }
  const startedAt = Number(nowMs);
  if (!Number.isFinite(startedAt)) throw new Error("Auto-approval window needs a valid start time");
  return {
    windowId: crypto.randomUUID(),
    startedAt,
    expiresAt: startedAt + duration,
    durationMs: duration,
    durationLabel: AUTO_WINDOW_LABELS[duration]
  };
}

/** True only while the window exists and now is strictly before expiry. No grace period. */
export function isWindowActive(window, nowMs = Date.now()) {
  if (!window || typeof window !== "object") return false;
  return Number.isFinite(Number(window.expiresAt)) && Number(nowMs) < Number(window.expiresAt);
}

/** Whole milliseconds left, or 0 when inactive/expired. */
export function windowRemainingMs(window, nowMs = Date.now()) {
  if (!isWindowActive(window, nowMs)) return 0;
  return Number(window.expiresAt) - Number(nowMs);
}
