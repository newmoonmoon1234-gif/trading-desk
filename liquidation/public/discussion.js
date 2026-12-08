// Workers' discussion thread — pure, DOM-free helpers.
// The thread is the Monitor and Executor agents talking to each other
// (Manager may chime in); it is NOT the user↔Manager chat.
// These helpers are imported by public/app.js and unit-tested by
// test/ui-discussion.test.js. They never invent chatter: when there are
// no messages, the empty state reports the agents' standing state only.

export const DISCUSSION_SPEAKERS = {
  user: { label: "YOU", short: "YOU", color: "grey", role: "Operator" },
  monitor: { label: "MONITOR", short: "MON", color: "cyan", role: "Discovery · Base / Aave V3" },
  executor: { label: "EXECUTOR", short: "EXE", color: "amber", role: "Execution gate · wallet signer" },
  manager: { label: "MANAGER", short: "MGR", color: "violet", role: "Coordinator" },
};

export function speakerFor(agent) {
  return DISCUSSION_SPEAKERS[String(agent || "").toLowerCase()] || {
    label: String(agent || "AGENT").toUpperCase(),
    short: "AGT",
    color: "grey",
    role: "Agent",
  };
}

export function escapeHtml(value) {
  return String(value ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}

function fmtTime(ts) {
  if (!ts) return "";
  const d = new Date(ts);
  return Number.isNaN(d.getTime()) ? "" : d.toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit", second: "2-digit" });
}

/**
 * Honest empty state for the discussion thread. Never invents chatter:
 * it only restates what is known — the monitor's connection state and
 * that the executor is waiting for its first proposal.
 * ctx: { monitorStatus, discussionAvailable, messageCount }
 */
export function discussionEmptyState(ctx = {}) {
  const monitorStatus = String(ctx.monitorStatus || "").toLowerCase();
  const lines = [];
  if (ctx.discussionAvailable === false) {
    lines.push("Discussion thread not available yet — the backend thread endpoint is still being deployed. Nothing has been posted here.");
  }
  if (monitorStatus === "connected") {
    lines.push("Monitor is connected and indexing Base. The thread fills as scan cycles complete.");
  } else if (monitorStatus === "error") {
    lines.push("Monitor reported an error — no scan discussion yet. The thread fills once scans are running again.");
  } else {
    lines.push("Monitor is indexing Base — first scan cycle still running. The thread fills as scans complete.");
  }
  lines.push("Executor is awaiting the first proposal.");
  return lines;
}

export function formatDiscussionMessage(msg) {
  const speaker = speakerFor(msg.agent);
  const kind = String(msg.kind || "update");
  const cycle = msg.cycleId != null && msg.cycleId !== "" ? ` · cycle ${escapeHtml(String(msg.cycleId))}` : "";
  const time = fmtTime(msg.createdAt);
  return `<article class="disc-msg disc-${speaker.color}" data-agent="${escapeHtml(String(msg.agent || ""))}">
    <span class="disc-avatar" aria-hidden="true">${escapeHtml(speaker.short)}</span>
    <div class="disc-body">
      <div class="disc-meta"><strong>${escapeHtml(speaker.label)}</strong><span class="disc-kind">${escapeHtml(kind)}</span>${cycle ? `<span class="disc-cycle">${cycle}</span>` : ""}${time ? `<time>${escapeHtml(time)}</time>` : ""}</div>
      <p>${escapeHtml(msg.text || "")}</p>
    </div>
  </article>`;
}

/**
 * Render the whole thread as HTML. Messages are rendered in the order
 * given (the API returns chronological, oldest-first); no re-sorting,
 * no invented messages. Returns the empty state when there is nothing.
 */
export function renderDiscussion(messages, ctx = {}) {
  const list = Array.isArray(messages) ? messages : [];
  if (!list.length) {
    const lines = discussionEmptyState(ctx);
    return `<div class="disc-empty" id="discussionEmpty">${lines.map((l) => `<p>${escapeHtml(l)}</p>`).join("")}</div>`;
  }
  return list.map((m) => formatDiscussionMessage(m)).join("");
}

/** Dedupe by id, keep chronological order, cap to the newest `limit`. */
export function mergeDiscussionMessages(existing, incoming, limit = 100) {
  const seen = new Set((existing || []).map((m) => m.id));
  const merged = [...(existing || [])];
  for (const m of incoming || []) {
    if (m && m.id != null && !seen.has(m.id)) { seen.add(m.id); merged.push(m); }
    else if (m && m.id == null) merged.push(m);
  }
  return merged.slice(-limit);
}
