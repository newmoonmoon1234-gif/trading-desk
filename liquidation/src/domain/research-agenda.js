// Persistent Manager research agenda — pure module.
//
// The desk head (Manager) keeps 3–5 open investigation threads that
// survive across cycles and chat turns. Workers see the agenda in
// discussion context; user guidance and cycle findings promote or
// retire items. The agenda is discussion + task prioritization only:
// it never authorizes execution, changes safeguards, or moves funds.
//
// Rules:
//   * Max AGENDA_MAX items (newest / highest priority first after sort).
//   * Each item has a strategy dimension (or "cross"), a priority, a
//     status (open | active | parked | done), and optional linked
//     thread-memory idea ids.
//   * Promotion from community / chat / cycle discussion is explicit
//     and capped — noise does not flood the agenda.
//   * Items never claim realized profit or direct a transaction.

export const AGENDA_MAX = 5;
export const AGENDA_STATUSES = Object.freeze(["open", "active", "parked", "done"]);
export const AGENDA_PRIORITIES = Object.freeze(["high", "normal", "low"]);
export const AGENDA_STRATEGIES = Object.freeze([
  "aave_liquidation",
  "dex_arbitrage",
  "morpho_lending",
  "cross"
]);

function short(value, max = 400) {
  const text = String(value || "").trim();
  if (!text) return "";
  return text.slice(0, max);
}

function randomId() {
  if (typeof globalThis.crypto !== "undefined" && typeof globalThis.crypto.randomUUID === "function") {
    return globalThis.crypto.randomUUID();
  }
  return `agenda-${Date.now()}-${Math.floor(Math.random() * 1e9)}`;
}

function normalizePriority(value) {
  const p = String(value || "normal").toLowerCase();
  return AGENDA_PRIORITIES.includes(p) ? p : "normal";
}

function normalizeStatus(value) {
  const s = String(value || "open").toLowerCase();
  return AGENDA_STATUSES.includes(s) ? s : "open";
}

function normalizeStrategy(value) {
  const s = String(value || "cross");
  return AGENDA_STRATEGIES.includes(s) ? s : "cross";
}

/**
 * Create one agenda item. Throws when title is empty.
 * source: "manager" | "user" | "community" | "cycle" | "council"
 */
export function createAgendaItem(input, { now = null } = {}) {
  const title = short(input?.title, 200);
  if (!title) throw new Error("Agenda item title is required");
  const at = now || new Date().toISOString();
  return {
    id: randomId(),
    title,
    detail: short(input?.detail, 500) || null,
    strategyId: normalizeStrategy(input?.strategyId),
    priority: normalizePriority(input?.priority),
    status: normalizeStatus(input?.status || "open"),
    source: short(input?.source, 40) || "manager",
    sourceWallet: /^0x[a-f0-9]{40}$/i.test(String(input?.sourceWallet || "")) ? String(input.sourceWallet).toLowerCase() : null,
    linkedIdeaIds: Array.isArray(input?.linkedIdeaIds)
      ? input.linkedIdeaIds.map((id) => String(id).slice(0, 80)).slice(0, 8)
      : [],
    nextCheck: short(input?.nextCheck, 300) || null,
    createdAt: at,
    updatedAt: at
  };
}

/**
 * Sort agenda for display: active high → open high → active normal → …
 * done items are kept only briefly and sorted last.
 */
export function sortAgenda(items) {
  const priorityRank = { high: 0, normal: 1, low: 2 };
  const statusRank = { active: 0, open: 1, parked: 2, done: 3 };
  return [...(Array.isArray(items) ? items : [])].sort((a, b) => {
    const sa = statusRank[String(a?.status)] ?? 9;
    const sb = statusRank[String(b?.status)] ?? 9;
    if (sa !== sb) return sa - sb;
    const pa = priorityRank[String(a?.priority)] ?? 9;
    const pb = priorityRank[String(b?.priority)] ?? 9;
    if (pa !== pb) return pa - pb;
    return String(b?.updatedAt || "").localeCompare(String(a?.updatedAt || ""));
  });
}

/**
 * Upsert into an agenda list. New items prepend (then sort + cap).
 * Updating by id merges title/detail/priority/status/nextCheck/links.
 * Returns a new array (never mutates input).
 */
export function upsertAgendaItem(list, itemOrPatch) {
  const current = Array.isArray(list) ? [...list] : [];
  const id = itemOrPatch?.id ? String(itemOrPatch.id) : null;
  if (id) {
    const index = current.findIndex((row) => String(row?.id) === id);
    if (index >= 0) {
      const prev = current[index];
      current[index] = {
        ...prev,
        title: itemOrPatch.title !== undefined ? short(itemOrPatch.title, 200) || prev.title : prev.title,
        detail: itemOrPatch.detail !== undefined ? (short(itemOrPatch.detail, 500) || null) : prev.detail,
        strategyId: itemOrPatch.strategyId !== undefined ? normalizeStrategy(itemOrPatch.strategyId) : prev.strategyId,
        priority: itemOrPatch.priority !== undefined ? normalizePriority(itemOrPatch.priority) : prev.priority,
        status: itemOrPatch.status !== undefined ? normalizeStatus(itemOrPatch.status) : prev.status,
        sourceWallet: itemOrPatch.sourceWallet !== undefined
          ? (/^0x[a-f0-9]{40}$/i.test(String(itemOrPatch.sourceWallet || "")) ? String(itemOrPatch.sourceWallet).toLowerCase() : null)
          : prev.sourceWallet,
        nextCheck: itemOrPatch.nextCheck !== undefined ? (short(itemOrPatch.nextCheck, 300) || null) : prev.nextCheck,
        linkedIdeaIds: Array.isArray(itemOrPatch.linkedIdeaIds)
          ? itemOrPatch.linkedIdeaIds.map((x) => String(x).slice(0, 80)).slice(0, 8)
          : prev.linkedIdeaIds,
        updatedAt: new Date().toISOString()
      };
      return sortAgenda(current).slice(0, AGENDA_MAX);
    }
  }
  const created = createAgendaItem(itemOrPatch);
  return sortAgenda([created, ...current]).slice(0, AGENDA_MAX);
}

/** Drop done items older than maxAgeMs (default 24h). */
export function pruneAgenda(list, maxAgeMs = 24 * 60 * 60 * 1000, nowMs = Date.now()) {
  return (Array.isArray(list) ? list : []).filter((item) => {
    if (String(item?.status) !== "done") return true;
    const at = Date.parse(String(item?.updatedAt || item?.createdAt || ""));
    if (!Number.isFinite(at)) return false;
    return nowMs - at < maxAgeMs;
  }).slice(0, AGENDA_MAX);
}

/**
 * Compact text block for AI context (Manager chat, worker discussion).
 * Empty agenda yields a clear "none" line so the model does not invent one.
 */
export function formatAgendaForContext(list, limit = AGENDA_MAX) {
  const items = sortAgenda(list).filter((i) => i.status !== "done").slice(0, limit);
  if (!items.length) {
    return "RESEARCH_AGENDA=No open research agenda items. Raise hypotheses from cycle data or user guidance.";
  }
  const lines = items.map((item, index) => {
    const bits = [
      `${index + 1}. [${item.priority}/${item.status}]`,
      item.strategyId !== "cross" ? item.strategyId : "cross-strategy",
      item.title
    ];
    if (item.nextCheck) bits.push(`next=${item.nextCheck}`);
    return bits.join(" ");
  });
  return `RESEARCH_AGENDA=${lines.join(" | ")}`;
}

/**
 * Heuristic: promote a user/manager guidance string into at most one
 * agenda candidate. Returns null when the text is too vague or is an
 * execution request (caller should still run classifyUserPrompt).
 */
export function agendaCandidateFromGuidance(text, source = "user") {
  const raw = String(text || "").trim();
  if (!raw || raw.length < 12) return null;
  const lower = raw.toLowerCase();
  let strategyId = "cross";
  if (/\b(arbitrage|arb|dex)\b/i.test(lower)) strategyId = "dex_arbitrage";
  else if (/\b(morpho|lending|supply apy|utilization)\b/i.test(lower)) strategyId = "morpho_lending";
  else if (/\b(liquidat|borrower|health factor|aave)\b/i.test(lower)) strategyId = "aave_liquidation";

  const priority = /\b(urgent|asap|critical|high priority|immediately)\b/i.test(lower) ? "high" : "normal";
  const title = short(raw.replace(/\s+/g, " "), 160);
  return createAgendaItem({
    title,
    detail: short(raw, 400),
    strategyId,
    priority,
    status: "open",
    source,
    nextCheck: "Investigate with read-only analysis or worker discussion; report findings back to Manager."
  });
}
