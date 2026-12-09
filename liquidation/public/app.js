// Flashloan.Click — agentic finance at its best. Console UI.
import { renderDiscussion, mergeDiscussionMessages } from "./discussion.js";
import {
  STRATEGY_IDS,
  strategyMeta,
  strategyCardModel,
  strategyReportLine,
  renderStrategyDesk as renderStrategyDeskHtml,
  renderStrategyCard,
  renderStrategyHistoryRow,
  directorModel,
  renderDirectorPanel,
  strategyComparisonModel,
  renderStrategyComparison,
  countProposalsByStrategy,
  strategyHistoryModel,
  renderStrategyHistory,
  strategyHistorySummaryText,
  fmtApy,
  escapeHtml as escapeHtmlStrategies,
} from "./strategies.js";
// Wallet login gates the desk: the dashboard stays hidden until a
// wallet connects, signs the login challenge, and holds a session.
// No token, no typed phrase — the verified wallet + the explicit
// click + the wallet signature is the authorization.
// No private keys, seed phrases, or raw calldata are ever rendered, logged, or stored.
// Raw calldata is held only in a JS variable for the single eth_sendTransaction call;
// only the dataHash fingerprint is ever shown.
const $ = (selector) => document.querySelector(selector);
const $$ = (selector) => Array.from(document.querySelectorAll(selector));

const EXECUTOR_ADDRESS = "0x9caC50F1caFB989E026424feEf8d127F195C3345";
const STRATEGY_EXECUTOR_ADDRESSES = Object.freeze({
  aave_liquidation: EXECUTOR_ADDRESS,
  dex_arbitrage: "0xd98c528da54284c47c5df4b23879c9516b1945aa",
  morpho_lending: "0xBBBBBbbBBb9cC5e90e3b3Af64bdAF62C37EEFFCb"
});
function expectedExecutorForProposal(proposal) {
  const strategyId = String(proposal?.strategyId || "aave_liquidation");
  return STRATEGY_EXECUTOR_ADDRESSES[strategyId] || "";
}
const BASE_CHAIN_ID = 8453;
const BASE_CHAIN_HEX = "0x2105";
// WalletConnect (mobile wallets on Android/iOS): a public project ID
// from cloud.walletconnect.com (free). It is NOT a secret — it is
// meant to be public — and the site owner's project is configured
// below. If the ID ever needs to change, paste the new one here.
const WALLETCONNECT_PROJECT_ID = "b98477c58caa391dd171fd8fad48cafd";
const WALLETCONNECT_PROVIDER_URL = "https://esm.sh/@walletconnect/ethereum-provider@2.26.1";
const BASESCAN_TX = "https://basescan.org/tx/";
const BASESCAN_ADDR = "https://basescan.org/address/";
const STALE_BLOCKS = 3; // risk.js maxCandidateAgeBlocks
const VERIFY_POLL_MS = 3000;
const VERIFY_MAX_ATTEMPTS = 40; // ~2 min, then OUTCOME UNKNOWN

const state = {
  snapshot: null,
  executor: null,
  policy: null,
  manager: null,
  lastStatusAt: null,
  lastSuccessfulScanAt: null,
  historyHydrated: false,
  approvalKey: "",
  selectedCandidateId: null,
  sessionTx: [], // tx lifecycle entries created by this browser session only
  verifyTimer: null,
  verifyingProposalId: null,
  chatBusy: false,
  // One chat thread per agent (manager / monitor / executor), each an
  // array of { role: "user" | "assistant", content, agent }. The
  // selector picks the visible thread; every reply is labelled with
  // the agent that answered it.
  chatAgent: "team",
  chatThreads: { manager: [], monitor: [], executor: [] },
  inFlight: new Set(),
  opsEvents: [],
  opsCursor: 0,
  opsActor: "all",
  opsType: "all",
  opsSearch: "",
  opsErrorsOnly: false,
  opsNearBottom: true,
  settings: null,
  discussionMessages: [],
  discussionAvailable: null, // null = not yet checked, true/false after first fetch
  discussionPromptBusy: false,
  // Community chat (owner direction 2026-12-02): the public thread,
  // an array of { id, at, wallet, agent, text } from
  // GET /api/community/messages. The Manager answers in the thread.
  communityMessages: [],
  communityAvailable: null,
  communityPromptBusy: false,
  // Help chat (owner direction 2026-12-02): the separate
  // user↔Manager help thread, an array of { role, content } kept
  // only in this browser — the server keeps its own history.
  helpThread: [],
  helpBusy: false,
  managerRoomMessages: [],
  discussionPaused: false,
  discussionFilter: "all",
  lastProposalId: null,
  scanRequestedAt: null,
  scanPending: false,
  scanInFlight: false,
  scanCompletedBlock: null,
  strategiesData: null, // GET /api/strategies payload (registry + snapshots)
  directorData: null, // GET /api/director payload (decision + history)
  tasksData: null, // GET /api/manager/tasks payload (task store)
  strategiesAvailable: null, // null = not yet checked
  directorAvailable: null,
  tasksAvailable: null,
  deskInFlight: false,
  mcpCredential: null,
  mcpTokenOnce: "",
  mcpCredentialBusy: false,
};

const wallet = {
  account: null,
  chainId: null,
  chainName: null,
  balanceEth: null, // from eth_getBalance (display only; server re-checks at approve)
  status: "not-connected", // not-connected | no-wallet | connecting | verified | wrong-network | disconnected
  lastError: null,
  provider: null, // WalletConnect provider when connected on mobile; null = injected window.ethereum
};

// The active wallet provider: the WalletConnect provider on mobile,
// otherwise the injected browser wallet. Every ethereum.request call
// goes through here so mobile and desktop share one code path.
function getProvider() {
  return wallet.provider || window.ethereum || null;
}

// ---------------------------------------------------------------- helpers
function escapeHtml(value) {
  return String(value ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}
function fmtUsd(v) {
  const n = Number(v);
  return Number.isFinite(n) ? n.toLocaleString(undefined, { style: "currency", currency: "USD", maximumFractionDigits: 2 }) : "—";
}
function fmtEth(v, dp = 8) {
  const n = Number(v);
  return Number.isFinite(n) ? `${n.toFixed(dp)} ETH` : "—";
}
function fmtInt(v) {
  const n = Number(v);
  return Number.isFinite(n) ? n.toLocaleString() : "—";
}
function shortAddress(a) {
  const v = String(a || "");
  return v.length > 13 ? `${v.slice(0, 7)}…${v.slice(-5)}` : v;
}
function shortHash(h) {
  const v = String(h || "");
  return v.length > 14 ? `${v.slice(0, 10)}…${v.slice(-6)}` : v;
}
function fmtClock(ts) {
  if (!ts) return "—";
  const d = new Date(ts);
  return Number.isNaN(d.getTime()) ? "—" : d.toLocaleString(undefined, { year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit" });
}
function timeAgo(ts) {
  if (!ts) return "—";
  const s = Math.max(0, Math.floor((Date.now() - new Date(ts).getTime()) / 1000));
  if (s < 5) return "just now";
  if (s < 60) return `${s}s ago`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ${s % 60}s ago`;
  const h = Math.floor(m / 60);
  return `${h}h ${m % 60}m ago`;
}
function setChip(selector, text, kind = "neutral") {
  const el = $(selector);
  if (!el) return;
  el.textContent = text;
  el.className = `status-chip ${kind}`;
}
function txLink(hash) {
  return hash ? `<a class="mono-link" href="${BASESCAN_TX}${escapeHtml(hash)}" target="_blank" rel="noopener">${escapeHtml(shortHash(hash))}</a>` : "—";
}
function addrLink(addr) {
  return addr ? `<a class="mono-link" href="${BASESCAN_ADDR}${escapeHtml(addr)}" target="_blank" rel="noopener">${escapeHtml(shortAddress(addr))}</a>` : "—";
}

let toastTimer;
function showToast(message) {
  const toast = $("#toast");
  if (!toast) return;
  toast.textContent = message;
  toast.classList.add("visible");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => toast.classList.remove("visible"), 5000);
}

// ---------------------------------------------------------------- settings (display prefs only — never policy)
const SETTINGS_KEY = "opsdeck.settings.v1";
const DEFAULT_SETTINGS = {
  density: "comfortable",
  accent: "cyan",
  pollMs: 5000,
  thresholdUsd: 50,
  alerts: true,
  showDiscussion: true,
  showOps: true,
  reduceMotion: false,
};
function loadSettings() {
  try {
    const raw = localStorage.getItem(SETTINGS_KEY);
    if (!raw) return { ...DEFAULT_SETTINGS };
    const parsed = JSON.parse(raw);
    return { ...DEFAULT_SETTINGS, ...parsed };
  } catch { return { ...DEFAULT_SETTINGS }; }
}
function saveSettings() {
  try { localStorage.setItem(SETTINGS_KEY, JSON.stringify(state.settings)); } catch {}
}
let pollTimer = null;
function applySettings() {
  const st = state.settings;
  document.body.dataset.density = st.density;
  document.body.dataset.accent = st.accent;
  document.body.classList.toggle("reduced-motion", st.reduceMotion);
  const disc = $("#discussionPanel");
  if (disc) disc.classList.toggle("hidden", !st.showDiscussion);
  const ops = $("#opsRoom");
  if (ops) ops.classList.toggle("hidden", !st.showOps);
  syncTabVideos();
  // Re-apply the candidate highlight threshold without a server round-trip.
  renderCandidates(state.snapshot);
  renderStrategyTables(state.snapshot);
  restartPolling();
}
function stopPolling() {
  if (pollTimer) { clearInterval(pollTimer); pollTimer = null; }
}
function restartPolling() {
  if (pollTimer) { clearInterval(pollTimer); pollTimer = null; }
  const ms = Number(state.settings?.pollMs ?? 5000) || 0;
  const label = $("#opsLiveIndicator");
  if (!isLoggedIn()) {
    if (label) label.textContent = "● Sign in to start polling";
    return;
  }
  if (label) label.textContent = ms > 0 ? `● Polling every ${ms / 1000} s` : "● Polling paused";
  if (ms <= 0) return;
  pollTimer = setInterval(() => {
    if (document.hidden) return;
    if (!isLoggedIn()) return;
    refreshStatus().catch(() => {});
    loadOpsEvents().catch(() => {});
    loadDiscussion().catch(() => {});
    loadCommunity().catch(() => {});
    loadManagerMessages().catch(() => {});
    loadStrategies().catch(() => {});
    loadLiveReads().catch(() => {});
    loadThreadMemory().catch(() => {});
    loadDirector().catch(() => {});
    loadTasks().catch(() => {});
  }, ms);
}
function beep() {
  try {
    const Ctx = window.AudioContext || window.webkitAudioContext;
    if (!Ctx) return;
    const ctx = new Ctx();
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.frequency.value = 880;
    gain.gain.setValueAtTime(0.08, ctx.currentTime);
    gain.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + 0.4);
    osc.connect(gain).connect(ctx.destination);
    osc.start();
    osc.stop(ctx.currentTime + 0.45);
  } catch {}
}
function maybeProposalAlert(proposal) {
  if (!proposal || !state.settings.alerts) return;
  if (state.lastProposalId === proposal.id) return;
  // Alert on the first pending proposal too. Previously the first
  // proposal was silently suppressed because lastProposalId started null.
  state.lastProposalId = proposal.id;
  const banner = $("#proposalAlert");
  if (banner) banner.classList.remove("hidden");
  beep();
  showToast(`New ${String(proposal.strategyId || "Aave").replaceAll("_", " ")} proposal · net ${fmtUsd(proposal.netProfitUsd)} · awaiting review.`);
}

// ---------------------------------------------------------------- rerun a scan (POST /api/scanner/scan)
// The scanner runs on a separate machine in --watch mode; the browser
// cannot reach it directly, so this goes through the Worker, which only
// sets a requested flag. Triggering a scan only reads on-chain data.
// Pending state comes from monitor.scanRequestedAt on /api/status; the
// flag clearing + a newer block/updatedAt is what marks a new cycle.
function renderScanState() {
  const pending = state.scanPending && state.scanRequestedAt;
  const time = state.scanRequestedAt ? new Date(state.scanRequestedAt).toLocaleTimeString() : "";
  const label = state.scanInFlight
    ? "Requesting scan…"
    : pending
      ? "Scan requested — waiting…"
      : state.scanCompletedBlock != null
        ? "↻ Rerun scan"
        : "↻ Rerun scan";
  for (const id of ["#rerunScanButton", "#rerunScanButtonAgent"]) {
    const btn = $(id);
    if (!btn) continue;
    btn.textContent = label;
    btn.disabled = state.scanInFlight || !!pending;
  }
  const text = state.scanInFlight
    ? "Requesting a fresh scan cycle…"
    : pending
      ? `Scan requested at ${time} — waiting for the scanner to claim it…`
      : state.scanCompletedBlock != null
        ? `New cycle landed · block ${fmtInt(state.scanCompletedBlock)}`
        : "Monitor live — press Rerun scan to trigger a fresh cycle.";
  for (const id of ["#scanRequestState", "#scanRequestStateAgent"]) {
    const el = $(id);
    if (el) el.textContent = text;
  }
}
async function requestScan(button) {
  if (state.scanInFlight || state.scanPending) return;
  state.scanInFlight = true;
  renderScanState();
  try {
    const result = await api("/api/scanner/scan", { method: "POST", body: "{}" });
    state.scanRequestedAt = result.requestedAt || new Date().toISOString();
    state.scanPending = result.requested !== false;
    showToast("Scan requested — waiting for the scanner.");
  } catch (error) {
    const msg = error.message || "Scan request failed.";
    for (const id of ["#scanRequestState", "#scanRequestStateAgent"]) {
      const el = $(id);
      if (el) el.textContent = `Scan request failed: ${msg}`;
    }
    showToast(msg);
  } finally {
    state.scanInFlight = false;
    renderScanState();
  }
}
function syncScanFromStatus(monitor) {
  const requestedAt = monitor?.scanRequestedAt || null;
  if (requestedAt) {
    state.scanRequestedAt = requestedAt;
    state.scanPending = true;
  } else if (state.scanPending) {
    // Flag cleared: the scanner claimed the request. A newer block or
    // updatedAt is the only evidence a new cycle landed — never invent one.
    const block = monitor?.latestBlock;
    const updated = monitor?.updatedAt || monitor?.lastRefreshAt;
    state.scanCompletedBlock = block != null ? Number(block) : state.scanCompletedBlock;
    state.scanPending = false;
    state.scanRequestedAt = null;
    showToast(updated ? "Scan cycle landed — monitor updated." : "Scan request cleared by the scanner.");
  }
  renderScanState();
}

// ---------------------------------------------------------------- live execution gate (LIVE_EXECUTION_ENABLED=true on main)
function renderLiveGate(policy) {
  const live = policy?.liveExecutionEnabled === true;
  const pill = $("#liveGatePill");
  if (pill) {
    pill.textContent = live ? "GATE · LIVE" : "GATE · DISABLED";
    pill.className = `pill ${live ? "pill-gate-live" : "pill-gate-off"}`;
  }
  const line = $("#liveGateLine");
  if (line) {
    line.classList.toggle("live", live);
    line.classList.toggle("off", !live);
    $("#liveGateText").textContent = live
      ? "Execution gate: LIVE — approvals sign real transactions"
      : "Execution gate: disabled — approvals are blocked server-side";
  }
  const hero = $("#heroGateState");
  if (hero) hero.textContent = live ? "LIVE" : "DISABLED";
  const heroDetail = $("#heroGateDetail");
  if (heroDetail) heroDetail.textContent = live
    ? "Executor enabled on main. Every transaction still needs your typed phrase + wallet signature."
    : "Live execution is disabled on the server. Approvals return live_execution_disabled.";
  const ple = $("#policyLiveEnabled");
  if (ple) ple.textContent = live ? "Yes — live" : "No — disabled";
}

// ---------------------------------------------------------------- desk tabs (Overview / Liquidations / Arbitrage / Lending)
// The front page keeps the summary desk; each strategy gets its own page
// with a video hero, its live card, and its own history. Tabs are
// deep-linkable via #overview / #liquidations / #arbitrage / #lending
// and the last choice is remembered in this browser.
const DESK_TABS = ["overview", "liquidations", "arbitrage", "lending", "team", "settings"];
const TAB_KEY = "flashloan-desk-tab-v2";
let activeTab = "overview";

function tabIdFromHash() {
  const hash = String(location.hash || "").replace(/^#/, "").toLowerCase();
  return DESK_TABS.includes(hash) ? hash : null;
}

function motionAllowed() {
  return !state.settings?.reduceMotion
    && !window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

// Videos in a hidden tab stay paused so the browser does not download
// megabytes of hero video the user is not looking at; the visible tab's
// videos play (unless motion is reduced).
function syncTabVideos() {
  $$("video").forEach((video) => {
    const hidden = !!video.closest(".tab-panel.hidden");
    if (hidden || !motionAllowed()) video.pause();
    else video.play().catch(() => { /* autoplay blocked; poster/gradient remains */ });
  });
}

function setTab(id) {
  const tab = DESK_TABS.includes(id) ? id : "overview";
  activeTab = tab;
  $$(".desk-tab").forEach((btn) => {
    const on = btn.dataset.tab === tab;
    btn.classList.toggle("is-active", on);
    btn.setAttribute("aria-selected", on ? "true" : "false");
  });
  $$(".tab-panel").forEach((panel) => {
    panel.classList.toggle("hidden", panel.id !== `tab-${tab}`);
  });
  try { localStorage.setItem(TAB_KEY, tab); } catch { /* storage unavailable */ }
  if (`#${tab}` !== location.hash) history.replaceState(null, "", `#${tab}`);
  syncTabVideos();
}

function organizeWorkspace() {
  // Keep the existing, fully wired components and their IDs, but place
  // them on purpose-built pages instead of leaving every panel on Overview.
  const teamMount = $("#teamChatMount");
  const chatPanel = $("#chatPopupPanel");
  const advancedMount = $("#settingsAdvancedMount");
  const teamComponents = [
    $(".agents-grid"),
    chatPanel,
    $("#tasksPanel"),
    $("#discussionPanel"),
    $("#communityPanel"),
    $("#opsRoom")
  ];
  if (teamMount) {
    for (const component of teamComponents) {
      if (!component || component.parentElement === teamMount) continue;
      if (component === chatPanel) {
        component.classList.remove("chat-popup-panel");
        component.classList.add("team-chat-panel");
      }
      teamMount.append(component);
    }
  }
  if (advancedMount) {
    // Wallet connection, account history/deletion, and execution controls
    // are account configuration: keep them together on the Settings tab.
    // Moving existing nodes preserves their IDs, listeners, and live state.
    for (const component of [
      $("#walletPanel"),
      $("#accountPanel"),
      $("#modePanel"),
      $("#managerControlPanel"),
      $("#mcpConnectorPanel")
    ]) {
      if (component && component.parentElement !== advancedMount) advancedMount.append(component);
    }
  }
}

function initTabs() {
  $$(".desk-tab").forEach((btn) => {
    btn.addEventListener("click", () => {
      setTab(btn.dataset.tab);
      $(".desk-tabs")?.scrollIntoView({ behavior: "smooth", block: "start" });
    });
  });
  window.addEventListener("hashchange", () => {
    const tab = tabIdFromHash();
    if (tab && tab !== activeTab) setTab(tab);
  });
  let initial = tabIdFromHash();
  if (!initial) {
    try {
      const saved = localStorage.getItem(TAB_KEY);
      if (DESK_TABS.includes(saved)) initial = saved;
    } catch { /* storage unavailable */ }
  }
  setTab(initial || "team");
}

// Manager chat popup: bottom-right on every page. The panel is a
// fixed overlay; the toggle remembers the open state per browser.
const CHAT_POPUP_KEY = "flashloan-chat-open-v2";
function setChatPopup(open, { focus = false } = {}) {
  const panel = $("#chatPopupPanel");
  const toggle = $("#chatPopupToggle");
  if (!panel || !toggle) return;
  panel.classList.toggle("hidden", !open);
  toggle.setAttribute("aria-expanded", open ? "true" : "false");
  toggle.classList.toggle("is-open", open);
  try { localStorage.setItem(CHAT_POPUP_KEY, open ? "1" : "0"); } catch { /* storage unavailable */ }
  if (open) renderFollowupBanner();
  if (open && focus) $("#chatInput")?.focus();
}
function initChatPopup() {
  const toggle = $("#chatPopupToggle");
  if (!toggle) return;
  toggle.addEventListener("click", () => {
    if (activeTab !== "team") {
      setTab("team");
      setChatPopup(true, { focus: true });
      return;
    }
    setChatPopup($("#chatPopupPanel")?.classList.contains("hidden"), { focus: true });
  });
  $("#chatPopupClose")?.addEventListener("click", () => setChatPopup(false));
  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape") setChatPopup(false);
  });
  let saved = null;
  try { saved = localStorage.getItem(CHAT_POPUP_KEY); } catch { /* storage unavailable */ }
  setChatPopup(saved === null ? true : saved === "1");
}

// Help chat popup (owner direction 2026-12-02): the separate
// user↔Manager help chat, bottom-left. Mirrors the operations chat
// popup; its own localStorage key keeps the two popups independent.
const HELP_POPUP_KEY = "flashloan-help-open";
function setHelpPopup(open, { focus = false } = {}) {
  const panel = $("#helpPopupPanel");
  const toggle = $("#helpPopupToggle");
  if (!panel || !toggle) return;
  panel.classList.toggle("hidden", !open);
  toggle.setAttribute("aria-expanded", open ? "true" : "false");
  toggle.classList.toggle("is-open", open);
  try { localStorage.setItem(HELP_POPUP_KEY, open ? "1" : "0"); } catch { /* storage unavailable */ }
  if (open && focus) $("#helpInput")?.focus();
}
function initHelpPopup() {
  const toggle = $("#helpPopupToggle");
  if (!toggle) return;
  toggle.addEventListener("click", () => setHelpPopup($("#helpPopupPanel")?.classList.contains("hidden"), { focus: true }));
  $("#helpPopupClose")?.addEventListener("click", () => setHelpPopup(false));
  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape") setHelpPopup(false);
  });
  let saved = null;
  try { saved = localStorage.getItem(HELP_POPUP_KEY); } catch { /* storage unavailable */ }
  setHelpPopup(saved === "1");
}

// Manager follow-up (G1): when delegated work finishes, the Manager
// posts a follow-up to the room addressed to the wallet that asked.
// The chat toggle gets a badge while one is unseen, and the popup
// shows it as a banner with a dismiss that marks it seen. The
// banner is transient UI, not chat history — it never enters a
// thread and never survives a re-render of the thread.
const FOLLOWUP_SEEN_KEY = "flashloan-followup-seen";
function getFollowupSeenId() {
  try { return localStorage.getItem(FOLLOWUP_SEEN_KEY); } catch { return null; }
}
function setFollowupSeenId(id) {
  try {
    if (id) localStorage.setItem(FOLLOWUP_SEEN_KEY, id);
    else localStorage.removeItem(FOLLOWUP_SEEN_KEY);
  } catch { /* storage unavailable */ }
}
function latestFollowup() {
  const messages = Array.isArray(state.managerRoomMessages) ? state.managerRoomMessages : [];
  for (let i = messages.length - 1; i >= 0; i--) {
    if (String(messages[i]?.kind || "") === "followup") return messages[i];
  }
  return null;
}
function updateFollowupBadge() {
  const toggle = $("#chatPopupToggle");
  if (!toggle) return;
  const latest = latestFollowup();
  toggle.classList.toggle("has-followup", Boolean(latest && latest.id !== getFollowupSeenId()));
}
function renderFollowupBanner() {
  const box = $("#chatMessages");
  if (!box) return;
  box.querySelector(".chat-followup-banner")?.remove();
  const latest = latestFollowup();
  if (!latest || latest.id === getFollowupSeenId()) return;
  if ($("#chatPopupPanel")?.classList.contains("hidden")) return;
  const banner = document.createElement("div");
  banner.className = "chat-followup-banner";
  const title = document.createElement("strong");
  title.textContent = "Manager reported back";
  const text = document.createElement("p");
  text.textContent = String(latest.text || "");
  const dismiss = document.createElement("button");
  dismiss.type = "button";
  dismiss.className = "btn-ghost";
  dismiss.textContent = "Dismiss";
  dismiss.addEventListener("click", () => {
    setFollowupSeenId(latest.id);
    banner.remove();
    updateFollowupBadge();
  });
  banner.append(title, text, dismiss);
  box.prepend(banner);
}

// Scroll to a panel that lives on another tab: switch first, then scroll.
function goToPanel(panelId, tab) {
  if (tab && tab !== activeTab) setTab(tab);
  requestAnimationFrame(() => {
    document.getElementById(panelId)?.scrollIntoView({ behavior: "smooth", block: "start" });
  });
}

// ---------------------------------------------------------------- journey stepper (1 wallet → 2 monitor → 3 candidates → 4 approve → 5 verify)
function renderJourney() {
  const steps = document.querySelectorAll("#journeySteps .journey-step");
  if (!steps.length) return;
  const allCandidates = Array.isArray(state.snapshot?.candidates) ? state.snapshot.candidates : [];
  // The journey is the liquidation flow: only Aave candidates count here.
  const aaveCandidates = allCandidates.filter((c) => String(c?.strategyId || "aave_liquidation") === "aave_liquidation");
  const watchlist = aaveCandidates.filter((c) => c.simulationStatus === "watch");
  const candidates = aaveCandidates.filter((c) => c.simulationStatus !== "watch");
  const proposal = state.executor?.pendingProposal || null;
  const last = state.executor?.lastExecution;
  const verified = state.sessionTx.some((e) => e.status === "verified") || (last && /verified|success/i.test(String(last.status || "")));
  const submitted = state.sessionTx.some((e) => e.status === "submitted" || e.status === "pending") || (last && /submitted|pending/i.test(String(last.status || "")));
  const states = {
    1: walletVerified() ? ["done", "CONNECTED ✓"] : wallet.account ? ["active", "CONNECTED — VERIFYING"] : ["", "NOT CONNECTED"],
    2: state.snapshot?.status === "connected" ? ["done", "LIVE ✓"] : state.snapshot?.status === "error" ? ["", "MONITOR ERROR"] : ["active", "CONNECTING…"],
    3: candidates.length ? ["done", `${candidates.length} CANDIDATE${candidates.length === 1 ? "" : "S"} ✓`] : watchlist.length ? ["active", `WATCHING ${watchlist.length}`] : ["", "NO CANDIDATES"],
    4: proposal ? ["active", "AWAITING YOUR APPROVAL"] : ["", "NO PROPOSAL"],
    5: verified ? ["done", "VERIFIED ✓"] : submitted ? ["active", "AWAITING RECEIPT…"] : ["", "NOTHING YET"],
  };
  // Current step = first step that is not done.
  let current = 5;
  for (let i = 1; i <= 5; i++) { if (states[i][0] !== "done") { current = i; break; } }
  steps.forEach((el) => {
    const n = Number(el.dataset.step);
    const [kind, label] = states[n];
    el.classList.toggle("is-done", kind === "done");
    el.classList.toggle("is-active", n === current && kind !== "done");
    const stateEl = el.querySelector("[data-state]");
    if (stateEl) stateEl.textContent = label;
  });
}

// ---------------------------------------------------------------- workers' discussion thread (GET /api/discussion)
function renderDiscussionPanel() {
  const box = $("#discussionMessages");
  if (!box) return;
  const filtered = state.discussionFilter === "all"
    ? state.discussionMessages
    : state.discussionMessages.filter((m) => String(m.agent || "").toLowerCase() === state.discussionFilter);
  box.innerHTML = renderDiscussion(filtered, {
    monitorStatus: state.snapshot?.status,
    discussionAvailable: state.discussionAvailable,
    messageCount: state.discussionMessages.length,
  });
  $("#discussionCount").textContent = `${state.discussionMessages.length} MESSAGE${state.discussionMessages.length === 1 ? "" : "S"}`;
  const status = $("#discussionStatus");
  if (status) {
    status.textContent = state.discussionAvailable === false
      ? "Thread endpoint not available yet — the backend is still being deployed."
      : state.discussionMessages.length
        ? `Live thread · ${state.discussionMessages.length} message${state.discussionMessages.length === 1 ? "" : "s"} · polls every ${(Number(state.settings.pollMs) || 5000) / 1000} s`
        : "No messages yet — the thread fills as the agents post.";
  }
  box.scrollTop = box.scrollHeight;
}
async function loadDiscussion() {
  if (state.discussionPaused) return;
  let data;
  try {
    data = await api("/api/discussion");
  } catch (error) {
    // A 401 already drops the user back to the login screen (api()).
    if (/not found/i.test(error.message) && state.discussionAvailable !== false) {
      state.discussionAvailable = false;
      renderDiscussionPanel();
    }
    return;
  }
  state.discussionAvailable = true;
  const incoming = Array.isArray(data.messages) ? data.messages : [];
  state.discussionMessages = mergeDiscussionMessages(state.discussionMessages, incoming);
  renderDiscussionPanel();
  if (state.chatAgent === "team") renderChatThread();
}

// ---------------------------------------------------------------- community chat (GET /api/community/messages)
// The public thread: every logged-in wallet can post, the Manager
// reads it and answers in it. Renders on the same 5 s poll tick as
// the discussion thread. A user's message shows only their
// shortened address; the Manager's rows are labelled Manager.
function communitySenderLabel(message) {
  if (message.agent === "manager") return "Manager";
  const addr = String(message.wallet || "");
  return addr ? shortAddress(addr) : "User";
}
function renderCommunityPanel() {
  const box = $("#communityMessages");
  if (!box) return;
  box.innerHTML = "";
  if (!state.communityMessages.length) {
    const empty = document.createElement("div");
    empty.className = "disc-empty";
    const p = document.createElement("p");
    p.textContent = state.communityAvailable === false
      ? "Thread endpoint not available yet — the backend is still being deployed."
      : "No community messages yet — be the first to share an idea or ask a question.";
    empty.append(p);
    box.append(empty);
  } else {
    for (const message of state.communityMessages) {
      const row = document.createElement("div");
      row.className = `community-message${message.agent === "manager" ? " community-manager" : ""}`;
      const sender = document.createElement("span");
      sender.className = "community-sender";
      sender.textContent = communitySenderLabel(message);
      const paragraph = document.createElement("p");
      paragraph.textContent = String(message.text || "");
      row.append(sender, paragraph);
      box.append(row);
    }
  }
  $("#communityCount").textContent = `${state.communityMessages.length} MESSAGE${state.communityMessages.length === 1 ? "" : "S"}`;
  const status = $("#communityStatus");
  if (status) {
    status.textContent = state.communityAvailable === false
      ? "Thread endpoint not available yet — the backend is still being deployed."
      : state.communityMessages.length
        ? `Live thread · ${state.communityMessages.length} message${state.communityMessages.length === 1 ? "" : "s"} · polls every ${(Number(state.settings.pollMs) || 5000) / 1000} s`
        : "No messages yet — the thread fills as users and the Manager post.";
  }
  box.scrollTop = box.scrollHeight;
}
async function loadCommunity() {
  let data;
  try {
    data = await api("/api/community/messages");
  } catch {
    // A 401 already drops the user back to the login screen (api()).
    // Any other failure leaves the last rendered thread in place.
    if (state.communityAvailable !== false) {
      state.communityAvailable = false;
      renderCommunityPanel();
    }
    return;
  }
  state.communityAvailable = true;
  state.communityMessages = Array.isArray(data.messages) ? data.messages : [];
  renderCommunityPanel();
}

// ---------------------------------------------------------------- live chain strip (GET /api/monitor/live-reads)
// The agents' live view of the chain — block, gas, executor pause
// state, operator balance — rendered on the same poll tick as the
// discussion thread so a visitor watches the brain see the chain.
// Every value comes from the endpoint; nothing is guessed, and an
// unavailable read says so.
async function loadLiveReads() {
  const line = $("#liveChainLine");
  if (!line) return;
  let data;
  try {
    data = await api("/api/monitor/live-reads");
  } catch {
    line.textContent = "Live chain: unavailable (RPC not configured or unreachable).";
    return;
  }
  if (!data || data.status === "unavailable") {
    line.textContent = "Live chain: unavailable (RPC not configured).";
    return;
  }
  const gas = data.gasPriceGwei === null || data.gasPriceGwei === undefined
    ? "?"
    : `${Number(data.gasPriceGwei).toFixed(2)} gwei`;
  const block = data.blockNumber ?? "?";
  const paused = data.executor ? (data.executor.paused ? "paused" : "not paused") : "unknown";
  const bal = data.operatorBalanceEth === null || data.operatorBalanceEth === undefined
    ? "?"
    : `${Number(data.operatorBalanceEth).toFixed(4)} ETH`;
  const when = data.at ? fmtClock(data.at) : "?";
  line.textContent = `Live chain · block ${block} · gas ${gas} · executor ${paused} · operator balance ${bal} · updated ${when}`;
}

// ---------------------------------------------------------------- thread memory (GET /api/thread-memory)
// Ideas, hypotheses, and lessons the agents carry across cycles.
// Open/testing ideas render as hypotheses with their test criteria,
// never as facts; validated/refuted ones show their outcome. The
// endpoint needs a wallet session (same as the discussion read);
// without it the feed stays quiet instead of breaking the tick.
async function loadThreadMemory() {
  const box = $("#threadMemoryLines");
  if (!box) return;
  let data;
  try {
    // The route takes a single ?status= value; fetch all and filter
    // client-side so both open and testing ideas show.
    data = await api("/api/thread-memory");
  } catch {
    return;
  }
  const ideas = (Array.isArray(data.ideas) ? data.ideas : []).filter((idea) => ["open", "testing"].includes(String(idea.status || "")));
  if (!ideas.length) {
    box.innerHTML = '<p class="muted small">No open ideas yet — the agents raise one when a cycle shows a real pattern.</p>';
    return;
  }
  box.innerHTML = ideas.slice(0, 5).map((idea) => {
    const agent = escapeHtml(String(idea.agent || "agent").toUpperCase());
    const kind = escapeHtml(String(idea.kind || "idea"));
    const status = escapeHtml(String(idea.status || "open"));
    const text = escapeHtml(String(idea.text || ""));
    const test = idea.test && (idea.test.proves || idea.test.kills)
      ? `<span class="thread-test">Test: proves — ${escapeHtml(String(idea.test.proves || ""))} · kills — ${escapeHtml(String(idea.test.kills || ""))}</span>`
      : "";
    return `<article class="thread-idea"><div class="thread-idea-meta"><strong>${agent}</strong><span>${kind} · ${status}</span></div><p>${text}</p>${test}</article>`;
  }).join("");
}

function renderManagerCoordination() {
  const box = $("#managerCoordination");
  if (!box) return;

  const labels = {
    user: "YOU",
    manager: "MANAGER",
    monitor: "MONITOR",
    executor: "EXECUTOR"
  };

  const messages = Array.isArray(state.managerRoomMessages)
    ? state.managerRoomMessages.slice(-80)
    : [];

  if (!messages.length) {
    box.innerHTML = '<p class="empty-cell">No worker handoffs or reports recorded yet.</p>';
    return;
  }

  box.innerHTML = messages.map((message) => {
    const speaker = String(message.speaker || "unknown").toLowerCase();
    const label = labels[speaker] || speaker.toUpperCase();
    const kind = escapeHtml(message.kind === "followup" ? "follow-up" : (message.kind || "message"));
    const task = message.taskId
      ? ` · task ${escapeHtml(String(message.taskId).slice(0, 8))}`
      : "";
    const time = message.createdAt ? escapeHtml(fmtClock(message.createdAt)) : "";

    return `<article class="coordination-item" data-speaker="${escapeHtml(speaker)}" data-kind="${escapeHtml(String(message.kind || "message"))}">
      <div class="coordination-meta">
        <strong>${escapeHtml(label)}</strong>
        <span>${kind}${task}</span>
        ${time ? `<time>${time}</time>` : ""}
      </div>
      <p>${escapeHtml(message.text || "")}</p>
    </article>`;
  }).join("");

  box.scrollTop = box.scrollHeight;
}

async function loadManagerMessages() {
  const data = await api("/api/manager/messages");
  state.managerRoomMessages = Array.isArray(data.messages) ? data.messages : [];
  renderManagerCoordination();
  updateFollowupBadge();
  renderFollowupBanner();
}

// ---------------------------------------------------------------- autonomous strategy desk (Phase 9)
// Data: GET /api/strategies (registry statuses + per-strategy Monitor
// snapshots) and GET /api/director (Manager's recommendation +
// history). Both are open GETs, like /api/status. Every number on the
// desk traces to one of those responses or to /api/status — a value
// the backend does not report renders as "Not reported", never as a
// guess. No new POST endpoints exist for desk controls, so discovery
// toggles and the pause control below are rendered disabled with an
// honest note, except the emergency pause, which reuses the existing
// AUTO kill switch (POST /api/executor/auto/disable).
async function loadStrategies() {
  try {
    state.strategiesData = await api("/api/strategies");
    state.strategiesAvailable = true;
  } catch {
    state.strategiesAvailable = false;
  }
  renderStrategyDesk();
}
async function loadDirector() {
  try {
    state.directorData = await api("/api/director");
    state.directorAvailable = true;
  } catch {
    state.directorAvailable = false;
  }
  renderStrategyDesk();
}

// ---------------------------------------------------------------- agent tasks (Phase 5)
// Data: GET /api/manager/tasks (the persistent task store). Refreshed
// on the same cadence as the strategy desk. Every row traces to a
// stored task — status, assignee, objective, progress, report, or
// failure reason. Cancelling needs the operator wallet (the route is
// operator-gated server-side too).
async function loadTasks() {
  try {
    state.tasksData = await api("/api/manager/tasks");
    state.tasksAvailable = true;
  } catch {
    state.tasksAvailable = false;
  }
  renderTasksPanel();
}

const TASK_STATUS_CHIP = {
  queued: "neutral",
  accepted: "neutral",
  in_progress: "success",
  blocked: "warning",
  completed: "success",
  failed: "error",
  cancelled: "neutral"
};

function taskStatusLabel(status) {
  return String(status || "unknown").replace("_", " ").toUpperCase();
}

function renderTaskRow(task) {
  const status = String(task.status || "unknown");
  const chip = TASK_STATUS_CHIP[status] || "neutral";
  const latestProgress = Array.isArray(task.progress) && task.progress.length
    ? task.progress[task.progress.length - 1].text
    : null;
  const outcome = status === "completed" && task.report
    ? task.report
    : (status === "failed" || status === "blocked") && task.failureReason
      ? task.failureReason
      : null;
  const active = !["completed", "failed", "cancelled"].includes(status);
  const cancel = active && isOperatorWallet()
    ? `<button class="btn-ghost task-cancel" type="button" data-task-id="${escapeHtmlStrategies(task.id)}">Cancel task</button>`
    : "";
  return `<div class="task-row">
    <div class="task-row-head"><span class="task-objective">${escapeHtmlStrategies(task.objective || task.type || "Task")}</span><span class="status-chip ${chip}">${escapeHtmlStrategies(taskStatusLabel(status))}</span></div>
    <p class="task-detail">${escapeHtmlStrategies(task.type || "")} · ${escapeHtmlStrategies(task.assignedTo || "")} · priority ${escapeHtmlStrategies(task.priority || "normal")}${task.attempts ? ` · attempt ${escapeHtmlStrategies(String(task.attempts))}` : ""}</p>
    ${latestProgress ? `<p class="task-detail">Latest: ${escapeHtmlStrategies(latestProgress)}</p>` : ""}
    ${outcome ? `<p class="task-detail">${escapeHtmlStrategies(String(outcome).slice(0, 400))}</p>` : ""}
    <p class="task-detail muted tiny">Created ${escapeHtmlStrategies(fmtClock(task.createdAt))} · updated ${escapeHtmlStrategies(fmtClock(task.updatedAt))}</p>
    ${cancel}
  </div>`;
}

// Agent assignments from the real backend task state: each agent's
// card shows its current assignment (latest in_progress task, else
// latest accepted/queued one), or that it has none. A workers.discuss
// task is the Manager directing both workers, so it shows on the
// Manager's card.
function updateAgentAssignments(tasks) {
  const pick = (assignee) => {
    const mine = tasks.filter((t) => t.assignedTo === assignee && !["completed", "failed", "cancelled"].includes(t.status));
    if (!mine.length) return null;
    const rank = { in_progress: 0, accepted: 1, queued: 2, blocked: 3 };
    return mine.sort((a, b) => (rank[a.status] ?? 9) - (rank[b.status] ?? 9) || Date.parse(b.updatedAt) - Date.parse(a.updatedAt))[0];
  };
  const setAssignment = (el, task, idleText) => {
    if (!el) return;
    el.textContent = task
      ? `Current assignment: ${task.objective || task.type} (${taskStatusLabel(task.status).toLowerCase()})`
      : idleText;
  };
  setAssignment($("#monitorAssignment"), pick("monitor"), "No assignment — idle.");
  setAssignment($("#executorAssignment"), pick("executor"), "No assignment — idle.");
  setAssignment($("#managerAssignment"), pick("workers"), "No active direction.");
}

function renderTasksPanel() {
  const el = $("#tasksBody");
  const tasks = Array.isArray(state.tasksData?.tasks) ? state.tasksData.tasks : [];
  updateAgentAssignments(tasks);
  if (!el) return;
  if (state.tasksAvailable === false) {
    el.innerHTML = '<div class="disc-empty"><p>Task data is not available yet — GET /api/manager/tasks did not answer.</p></div>';
    return;
  }
  if (!tasks.length) {
    el.innerHTML = '<div class="disc-empty"><p>No tasks yet. Ask the Manager to check something — arbitrage, Morpho, liquidations, a strategy comparison, or a proposal validation — and the task appears here with its report.</p></div>';
    return;
  }
  const active = tasks.filter((t) => !["completed", "failed", "cancelled"].includes(t.status));
  const done = tasks.filter((t) => ["completed", "failed", "cancelled"].includes(t.status)).slice(-5).reverse();
  el.innerHTML = [...active, ...done].map((t) => renderTaskRow(t)).join("");
}

function renderStrategyDesk() {
  const cardsEl = $("#strategyCards");
  const directorEl = $("#directorBody");
  const historyEl = $("#strategyHistoryBody");
  const summaryEl = $("#strategyHistorySummary");
  const controlsEl = $("#strategyControlsBody");
  const reportEl = $("#strategyReportLines");
  const deskState = $("#strategyDeskState");
  // No early return on a missing cardsEl: the Overview desk has no
  // cards (they live on their tabs) but the Director, controls, and
  // per-tab cards/history below still render from the same models.

  const entries = Array.isArray(state.strategiesData?.strategies) ? state.strategiesData.strategies : [];
  const proposalCounts = countProposalsByStrategy(state.executor?.proposals);
  const models = entries.map((entry) => strategyCardModel(entry, {
    counters: state.snapshot?.counters || {},
    candidates: state.snapshot?.candidates || [],
    proposalCounts,
    lastExecution: state.executor?.lastExecution || null,
  }));
  // The Overview desk is the Director only — the three strategy cards
  // live on their own pages. cardsEl is null here; the per-tab cards
  // render below from the same models.
  if (cardsEl) {
    cardsEl.innerHTML = renderStrategyDeskHtml(models, {
      strategiesAvailable: state.strategiesAvailable,
      directorAvailable: state.directorAvailable,
    });
  }
  if (deskState) {
    deskState.textContent = state.strategiesAvailable === false
      ? "Strategy data unavailable — /api/strategies did not answer."
      : entries.length
        ? `${entries.length} strategies · snapshot cycle ${state.snapshot?.cycleId || "—"} · Director ${state.directorData?.decision?.recommendation ? strategyMeta(state.directorData.decision.recommendation).label : "no decision yet"}`
        : "Waiting for strategy data…";
  }

  // Director panel: recommendation + evidence + scores + history +
  // the strategy comparison table (snapshot numbers + scores).
  if (directorEl) {
    directorEl.innerHTML = state.directorAvailable === false
      ? '<div class="disc-empty"><p>Director data is not available yet — GET /api/director did not answer. Nothing is shown until the backend reports a decision.</p></div>'
      : renderDirectorPanel(
          directorModel(state.directorData),
          strategyComparisonModel(
            Array.isArray(state.strategiesData?.strategies) ? state.strategiesData.strategies : [],
            state.directorData?.decision?.scores || {}
          )
        );
  }

  // Strategy history: Executor proposals (strategyId-tagged) + lastExecution.
  const history = strategyHistoryModel(state.executor?.proposals, state.executor?.lastExecution);
  if (historyEl) historyEl.innerHTML = renderStrategyHistory(history);
  if (summaryEl) {
    summaryEl.textContent = history.rows.length
      ? `${history.rows.length} RECORDED · ${escapeHtmlStrategies(strategyHistorySummaryText(history))}`
      : "0 RECORDED";
  }

  // Per-strategy pages: each tab shows its own live card and its own
  // history, rendered from the same models — never a second data source.
  for (const model of models) {
    const cardSlot = $(`#tabCard-${model.strategyId}`);
    if (cardSlot) cardSlot.innerHTML = renderStrategyCard(model);
  }
  for (const id of STRATEGY_IDS) {
    const s = history.byStrategy[id];
    const rows = history.rows.filter((r) => r.strategyId === id);
    const body = $(`#tabHistory-${id}`);
    if (body) {
      body.innerHTML = rows.length
        ? rows.map(renderStrategyHistoryRow).join("")
        : `<p class="empty-cell">No ${escapeHtmlStrategies(strategyMeta(id).label.toLowerCase())} trades recorded yet.</p>`;
    }
    const summary = $(`#tabHistorySummary-${id}`);
    if (summary) {
      const realized = s.realizedCount > 0 ? fmtUsd(s.realizedUsd) : "no realized USD yet";
      summary.textContent = rows.length
        ? `${rows.length} RECORDED · ${s.verified} verified · ${s.failed} failed · realized ${realized}`
        : "0 RECORDED";
    }
  }

  // Strategy-specific reporting in the transcript area: factual lines
  // computed from the same models, labelled as a dashboard summary —
  // never rendered with an agent speaker label, so no AI report can
  // impersonate an operator or a worker.
  if (reportEl) {
    reportEl.innerHTML = models.length
      ? models.map((m) => `<p>${escapeHtmlStrategies(strategyReportLine(m))}</p>`).join("")
      : '<p class="muted small">No strategy summary yet — waiting for /api/strategies.</p>';
  }

  // Security & controls (read-only views + honestly-disabled controls).
  if (controlsEl) {
    const p = state.policy || {};
    const readiness = models.map((m) => {
      const ready = m.implemented && m.executionEnabled
        ? "READY — execution enabled"
        : m.implemented && m.prepareEnabled
          ? "PREPARE ONLY — execution disabled"
          : !m.implemented
            ? "NOT READY — execution not implemented for this strategy"
            : "NOT READY — execution gates disabled (fixed server policy)";
      return `<div class="strat-row"><span class="strat-row-label">${escapeHtmlStrategies(m.label)} — execution readiness</span><span class="strat-row-value"><span class="strat-value">${escapeHtmlStrategies(ready)}</span>${m.hasProposal ? `<span class="strat-row-note">Proposal pending for this strategy.</span>` : ""}</span></div>`;
    }).join("");
    const discovery = STRATEGY_IDS.map((id) => {
      const meta = strategyMeta(id);
      return `<div class="control-row">
        <span>${escapeHtmlStrategies(meta.label)} — discovery</span>
        <span><button class="btn-ghost" type="button" disabled title="No backend endpoint exists for per-strategy discovery enable/disable">Enable / disable discovery</button>
        <span class="muted tiny">Disabled — no Worker endpoint exposes this; discovery runs per the scanner's own configuration.</span></span>
      </div>`;
    }).join("");
    controlsEl.innerHTML = `
      <div class="strat-rows">
        <div class="strat-row"><span class="strat-row-label">Risk limits (fixed server policy)</span><span class="strat-row-value"><span class="strat-value">Min gross ${fmtUsd(p.minGrossProfitUsd)} · Min net ${fmtUsd(p.minNetProfitUsd)} · Max fee ${p.maxSingleFeeEth != null ? fmtEth(p.maxSingleFeeEth, 5) : "—"} · Max tx/cycle ${p.maxTransactionsPerCycle ?? "—"} · Retained reserve ${p.minRetainedEth != null ? fmtEth(p.minRetainedEth, 5) : "—"}</span><span class="strat-row-note">From /api/status policy. Per-strategy floors are enforced server-side (Aave net ≥ $0.50 · Dex net ≥ $0.50 · Morpho yield ≥ 0.07% APY — $0.50 minimum net profit after fees). Not adjustable here.</span></span></div>
        ${readiness}
        <div class="strat-row"><span class="strat-row-label">Open positions</span><span class="strat-row-value"><span class="strat-empty">No open positions reported</span><span class="strat-row-note">No positions endpoint exists. Morpho has no positions — supply/withdraw execution is not built yet — and Aave/arb hold no inventory between trades.</span></span></div>
        <div class="strat-row"><span class="strat-row-label">Execution permissions</span><span class="strat-row-value"><span class="strat-empty">Not toggleable</span><span class="strat-row-note">Execution permissions are fixed server policy (Worker env gates) and are never toggleable by the AI or by a dashboard visitor. Changes need a deployment, not a button.</span></span></div>
      </div>
      <div class="control-rows">${discovery}</div>
      <p class="muted tiny">Reviewing proposals: the Aave approval panel on the Liquidations page still gates every transaction on the operator wallet's explicit Approve click + wallet signature. Dex/morpho proposals are rejected by the Executor until their execution paths exist (Phases 6–7).</p>`;
  }
}

// Session auth: every desk call carries the wallet session (issued
// at login, after the wallet signs the login challenge) as
// X-Wallet-Address + X-Wallet-Session. There is no operator token and
// no typed phrase anywhere in this UI: the verified operator wallet +
// the explicit click + the wallet signature is the authorization.
// A 401 means the session is gone — drop back to the login screen.
function sessionHeaders() {
  const headers = {};
  if (account.address) headers["x-wallet-address"] = account.address;
  if (account.sessionToken) headers["x-wallet-session"] = account.sessionToken;
  return headers;
}

async function api(path, options = {}) {
  const headers = {
    ...(options.body ? { "content-type": "application/json" } : {}),
    ...sessionHeaders(),
    ...(options.headers || {})
  };

  const response = await fetch(path, {
    credentials: "same-origin",
    ...options,
    headers
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    if (response.status === 401) onSessionExpired();
    throw new Error(data.error || `Request failed (${response.status})`);
  }
  return data;
}

function renderMcpConnector() {
  const panel = $("#mcpConnectorPanel");
  const operator = isOperatorWallet();
  if (panel) panel.classList.toggle("hidden", !operator);
  if (!operator) return;
  const endpoint = $("#mcpEndpoint");
  if (endpoint) endpoint.value = "https://flashloan.click/mcp";
  const credential = state.mcpCredential || { active: false };
  const active = credential.active === true;
  const chip = $("#mcpCredentialChip");
  if (chip) {
    chip.textContent = active ? "TOKEN ACTIVE" : "NOT CONFIGURED";
    chip.className = `status-chip ${active ? "success" : "neutral"}`;
  }
  const label = $("#mcpConnectionLabel");
  if (label && credential.label && document.activeElement !== label) label.value = credential.label;
  const token = $("#mcpTokenOutput");
  if (token) token.value = state.mcpTokenOnce || "";
  const copyToken = $("#mcpCopyTokenButton");
  if (copyToken) copyToken.disabled = !state.mcpTokenOnce;
  const reveal = $("#mcpRevealTokenButton");
  if (reveal) reveal.disabled = !state.mcpTokenOnce;
  const revoke = $("#mcpRevokeButton");
  if (revoke) {
    revoke.classList.toggle("hidden", !active);
    revoke.disabled = state.mcpCredentialBusy;
  }
  const generate = $("#mcpGenerateButton");
  if (generate) {
    generate.textContent = active ? "Rotate access token" : "Generate connection token";
    generate.disabled = state.mcpCredentialBusy;
  }
}

async function loadMcpCredential() {
  const status = $("#mcpCredentialStatus");
  try {
    const data = await api("/api/mcp/credentials");
    state.mcpCredential = data.credential || { active: false };
    renderMcpConnector();
    if (status) {
      status.textContent = state.mcpCredential.active
        ? `A credential is active for this wallet (${state.mcpCredential.tokenPrefix || "flmcp_"}…). The secret itself is not stored in this browser.`
        : "No MCP token is active for this wallet yet.";
    }
  } catch (error) {
    if (status) status.textContent = `Could not load MCP status: ${error.message || "request failed"}`;
  }
}

async function generateMcpCredential() {
  if (state.mcpCredentialBusy) return;
  const status = $("#mcpCredentialStatus");
  state.mcpCredentialBusy = true;
  renderMcpConnector();
  if (status) status.textContent = "Generating a new wallet-scoped MCP token…";
  try {
    const data = await api("/api/mcp/credentials", {
      method: "POST",
      body: JSON.stringify({ label: String($("#mcpConnectionLabel")?.value || "Flashloan.Click").trim() })
    });
    state.mcpCredential = data.credential || { active: true };
    state.mcpTokenOnce = String(data.token || "");
    renderMcpConnector();
    if (status) status.textContent = "New token created. Copy it now: the site stores only its hash and cannot show this token again. Your previous token has been rotated.";
    showToast("MCP connection token generated. Copy it now.");
  } catch (error) {
    if (status) status.textContent = `Could not generate token: ${error.message || "request failed"}`;
  } finally {
    state.mcpCredentialBusy = false;
    renderMcpConnector();
  }
}

async function revokeMcpCredential() {
  if (state.mcpCredentialBusy || !state.mcpCredential?.active) return;
  if (!window.confirm("Revoke the MCP token for this wallet? Connected clients will no longer be able to access Flashloan.Click.")) return;
  const status = $("#mcpCredentialStatus");
  state.mcpCredentialBusy = true;
  renderMcpConnector();
  try {
    await api("/api/mcp/credentials/revoke", { method: "POST", body: "{}" });
    state.mcpCredential = { active: false };
    state.mcpTokenOnce = "";
    const token = $("#mcpTokenOutput");
    if (token) token.value = "";
    if (status) status.textContent = "MCP token revoked. A connected client must use a newly generated token.";
    showToast("MCP access revoked.");
  } catch (error) {
    if (status) status.textContent = `Could not revoke token: ${error.message || "request failed"}`;
  } finally {
    state.mcpCredentialBusy = false;
    renderMcpConnector();
  }
}

async function copyMcpValue(value, description) {
  const text = String(value || "");
  if (!text) return;
  try {
    await navigator.clipboard.writeText(text);
    showToast(`${description} copied.`);
  } catch {
    showToast("Clipboard access was blocked. Select and copy the field manually.");
  }
}

// Busy-state helper: disables a button while its request is in flight (no double-submit).
function setBusy(key, busy, button) {
  if (busy) state.inFlight.add(key); else state.inFlight.delete(key);
  if (button) button.disabled = busy;
}
async function withBusy(key, button, fn) {
  if (state.inFlight.has(key)) return;
  setBusy(key, true, button);
  try { return await fn(); } finally { setBusy(key, false, button); }
}

// ---------------------------------------------------------------- videos


// ---------------------------------------------------------------- tech ambient particles (decorative)
function initTechParticles() {
  const canvas = $("#techParticles");
  if (!canvas || typeof canvas.getContext !== "function") return;
  if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
  const ctx = canvas.getContext("2d");
  let w = 0, h = 0, raf = 0;
  const dots = [];
  const COUNT = 42;

  function resize() {
    w = canvas.width = window.innerWidth * (window.devicePixelRatio > 1 ? 1.25 : 1);
    h = canvas.height = window.innerHeight * (window.devicePixelRatio > 1 ? 1.25 : 1);
    canvas.style.width = "100%";
    canvas.style.height = "100%";
  }
  function seed() {
    dots.length = 0;
    for (let i = 0; i < COUNT; i++) {
      dots.push({
        x: Math.random() * w,
        y: Math.random() * h,
        vx: (Math.random() - 0.5) * 0.25,
        vy: (Math.random() - 0.5) * 0.25,
        r: 0.6 + Math.random() * 1.4
      });
    }
  }
  function frame() {
    ctx.clearRect(0, 0, w, h);
    ctx.fillStyle = "rgba(34, 211, 238, 0.55)";
    for (const d of dots) {
      d.x += d.vx; d.y += d.vy;
      if (d.x < 0) d.x = w; if (d.x > w) d.x = 0;
      if (d.y < 0) d.y = h; if (d.y > h) d.y = 0;
      ctx.beginPath();
      ctx.arc(d.x, d.y, d.r, 0, Math.PI * 2);
      ctx.fill();
    }
    // faint links
    ctx.strokeStyle = "rgba(167, 139, 250, 0.08)";
    ctx.lineWidth = 1;
    for (let i = 0; i < dots.length; i++) {
      for (let j = i + 1; j < dots.length; j++) {
        const a = dots[i], b = dots[j];
        const dx = a.x - b.x, dy = a.y - b.y;
        const dist = Math.hypot(dx, dy);
        if (dist < 120) {
          ctx.globalAlpha = 1 - dist / 120;
          ctx.beginPath();
          ctx.moveTo(a.x, a.y);
          ctx.lineTo(b.x, b.y);
          ctx.stroke();
          ctx.globalAlpha = 1;
        }
      }
    }
    raf = requestAnimationFrame(frame);
  }
  resize();
  seed();
  frame();
  window.addEventListener("resize", () => { resize(); seed(); }, { passive: true });
  document.addEventListener("visibilitychange", () => {
    if (document.hidden) cancelAnimationFrame(raf);
    else raf = requestAnimationFrame(frame);
  });
}

function initVideos() {
  const reduceMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  $$("video").forEach((video) => {
    const onMissing = () => {
      video.classList.add("video-missing");
      video.removeAttribute("src");
      video.load();
    };
    video.addEventListener("error", onMissing);
    // A stalled source that never errors still gets the gradient behind it.
    video.addEventListener("stalled", () => { if (video.readyState === 0) video.classList.add("video-missing"); });
    // Videos on a hidden tab stay paused until their tab opens (syncTabVideos).
    if (video.closest(".tab-panel.hidden")) { video.pause(); return; }
    if (reduceMotion) {
      video.pause();
      video.classList.add("video-paused-motion");
    } else {
      video.play().catch(() => { /* autoplay blocked; poster/gradient remains */ });
    }
  });
  if (reduceMotion) document.body.classList.add("reduced-motion");
}

// ---------------------------------------------------------------- mode
function effectiveMode() {
  const p = state.policy || {};
  const e = state.executor || {};
  const autoOn = p.autoEnabled === true || e.autoEnabled === true || p.mode === "auto" || e.mode === "auto";
  return autoOn ? "auto" : "manual";
}
function renderMode() {
  const mode = effectiveMode();
  const autoOn = mode === "auto";
  const caps = state.policy?.autoCaps || state.executor?.autoCaps || null;
  const capText = caps?.maxPerDay != null ? `Auto cap: ${caps.maxPerDay} execution(s) per day.` : "";
  const today = state.executor?.autoExecutedToday;
  const todayText = today ? ` Auto executed today: ${today.count ?? "—"} (UTC ${today.date ?? "—"}).` : "";
  $("#modePill").textContent = autoOn ? "MODE · AUTO" : "MODE · WALLET SIGN";
  $("#modePill").className = `mode-pill ${autoOn ? "pill-auto" : "pill-manual"}`;
  $("#modeTitle").textContent = autoOn ? "Auto execution" : "Wallet sign";
  $("#modeDetail").textContent = autoOn
    ? "AUTO — qualifying proposals can be approved by a live 1h/4h window and signed by the scanner's local key. Policy floors, fee caps, and the daily auto cap still apply. Kill switch returns you to wallet-sign immediately."
    : "Default production mode. Every transaction requires an explicit Approve in the desk, then sign & send in your connected browser wallet. Fully auto is available only with an operator key handoff plus a timed 1h or 4h approval window.";
  $("#modeCapLine").textContent = autoOn ? `${capText}${todayText}` : capText;
  $("#killAutoButton").classList.toggle("hidden", !autoOn);
  const panel = $("#modePanel");
  if (panel && !panel.classList.contains("hidden")) {
    // No phrase, no token: the operator wallet + the click enables AUTO.
    $("#enableAutoButton").disabled = autoOn || !isOperatorWallet();
  }
  renderAutoWindow();
  renderAutoReadiness();
}

/**
 * Operator-facing AUTO readiness board: four independent gates.
 * All four green = fully armed. Partial = amber. Default wallet-sign = neutral.
 * Does not change policy — display only.
 */
function renderAutoReadiness() {
  const list = $("#autoReadinessList");
  const summary = $("#autoReadinessSummary");
  if (!list) return;

  const executor = state.executor || {};
  const policy = state.policy || {};
  const live = policy.liveExecutionEnabled === true || executor.liveExecutionEnabled === true;
  const modeAuto = effectiveMode() === "auto";
  const keyOk = executor.scannerKeyPresent === true
    || state.autoKeyStatus?.keyClaimed === true
    || state.autoKeyStatus?.keyStored === true;
  const window = executor.autoApprovalWindow || null;
  const windowActive = window && Number(window.expiresAt) > Date.now();

  const checks = {
    live: {
      ready: live,
      label: live ? "ON" : "OFF",
      warn: false
    },
    mode: {
      ready: modeAuto,
      label: modeAuto ? "AUTO" : "WALLET",
      warn: false
    },
    key: {
      ready: keyOk && (executor.scannerKeyPresent === true || state.autoKeyStatus?.keyClaimed === true),
      label: executor.scannerKeyPresent === true
        ? "CLAIMED"
        : (state.autoKeyStatus?.keyStored === true ? "STORED" : "NONE"),
      warn: state.autoKeyStatus?.keyStored === true && executor.scannerKeyPresent !== true
    },
    window: {
      ready: windowActive,
      label: windowActive
        ? (window.durationLabel || "LIVE")
        : "NONE",
      warn: false
    }
  };

  // Key "stored but not claimed" is warn, not ready
  if (checks.key.warn) checks.key.ready = false;

  for (const li of list.querySelectorAll("li[data-check]")) {
    const id = li.getAttribute("data-check");
    const c = checks[id];
    if (!c) continue;
    li.classList.remove("is-ready", "is-warn", "is-off");
    if (c.ready) li.classList.add("is-ready");
    else if (c.warn) li.classList.add("is-warn");
    else li.classList.add("is-off");
    const b = li.querySelector("b");
    if (b) b.textContent = c.label;
  }

  const armed = checks.live.ready && checks.mode.ready && checks.key.ready && checks.window.ready;
  const partial = !armed && (checks.mode.ready || checks.key.ready || checks.window.ready || checks.live.ready);
  if (summary) {
    summary.classList.remove("is-armed", "is-partial");
    if (armed) {
      summary.classList.add("is-armed");
      summary.textContent = "AUTO ARMED — window live, key with scanner, policy gates still apply. Kill switch is one click.";
    } else if (partial) {
      summary.classList.add("is-partial");
      const missing = [];
      if (!checks.live.ready) missing.push("live execution");
      if (!checks.mode.ready) missing.push("AUTO mode");
      if (!checks.key.ready) missing.push("scanner key");
      if (!checks.window.ready) missing.push("1h/4h window");
      summary.textContent = `Almost — still need: ${missing.join(", ")}.`;
    } else {
      summary.textContent = "Wallet-sign default — auto requires all four green.";
    }
  }
}
async function setMode(mode) {
  const errorEl = $("#modePanelError");
  if (errorEl) errorEl.textContent = "";
  try {
    await api("/api/executor/mode", { method: "POST", body: JSON.stringify({ mode }) });
    showToast(mode === "auto" ? "AUTO mode enabled." : "Switched to wallet-sign (manual) mode.");
    $("#modePanel").classList.add("hidden");
    await refreshStatus();
    await loadOpsEvents(true);
  } catch (error) {
    const msg = error.message || "Mode change failed.";
    if (errorEl) errorEl.textContent = msg;
    showToast(msg); // transient, action-time only
  }
}
async function disableAuto() {
  try {
    await api("/api/executor/auto/disable", { method: "POST", body: "{}" });
    showToast("AUTO mode disabled.");
    await refreshStatus();
    await loadOpsEvents(true);
  } catch (error) {
    showToast(error.message || "Could not disable AUTO mode.");
  }
}

// ---------------------------------------------------------------- timed auto-approval windows (1h / 4h)
// Start needs the operator wallet + the click + AUTO mode already on —
// no token, no phrase. Cancel needs the operator wallet only —
// stopping must never be harder than starting. The window itself
// lives in Executor DO state with an explicit expiry; the UI only
// renders what /api/status reports.
function renderAutoWindow() {
  const statusEl = $("#autoWindowStatus");
  const stateEl = $("#autoWindowState");
  const cancelBtn = $("#windowCancelButton");
  if (!statusEl) return;
  const window = state.executor?.autoApprovalWindow || null;
  const active = window && Number(window.expiresAt) > Date.now();
  const autoOn = effectiveMode() === "auto";
  if (active) {
    const remainingMin = Math.max(0, Math.round((Number(window.expiresAt) - Date.now()) / 60000));
    const until = fmtClock(window.expiresAt);
    statusEl.textContent = `Timed window LIVE · ${window.durationLabel || "timed"} · ends ${until} (about ${remainingMin} min left). Auto-approval flows only inside this window.`;
    if (stateEl) stateEl.textContent = "";
  } else {
    statusEl.textContent = autoOn
      ? "No timed window is live — approvals need the operator, one at a time. Start a 1-hour or 4-hour window below."
      : "No timed window is live. Enable AUTO mode first — a window only works on the existing auto-mode signing path.";
  }
  if (cancelBtn) cancelBtn.classList.toggle("hidden", !active);
  // No phrase, no token: the operator wallet + the click starts the window.
  for (const id of ["#window1hButton", "#window4hButton"]) {
    const btn = $(id);
    if (btn) btn.disabled = !autoOn || !isOperatorWallet();
  }
}
async function startAutoWindow(durationMs) {
  const stateEl = $("#autoWindowState");
  if (stateEl) stateEl.textContent = "";
  try {
    const result = await api("/api/executor/auto-window", { method: "POST", body: JSON.stringify({ durationMs }) });
    showToast(`Timed auto-approval started for ${result.window?.durationLabel || "the window"}.`);
    recordAccountActivity("approval_window_started", { durationLabel: result.window?.durationLabel || String(durationMs) });
    await refreshStatus();
    await loadOpsEvents(true);
  } catch (error) {
    const msg = error.message || "Could not start the timed window.";
    if (stateEl) stateEl.textContent = msg;
    showToast(msg);
  }
}
async function cancelAutoWindow() {
  const stateEl = $("#autoWindowState");
  if (stateEl) stateEl.textContent = "";
  try {
    await api("/api/executor/auto-window/cancel", { method: "POST", body: "{}" });
    showToast("Timed window ended early — approvals return to manual.");
    recordAccountActivity("approval_window_cancelled", {});
    await refreshStatus();
    await loadOpsEvents(true);
  } catch (error) {
    const msg = error.message || "Could not end the timed window.";
    if (stateEl) stateEl.textContent = msg;
    showToast(msg);
  }
}

// ---------------------------------------------------------------- auto key
// One-time handoff: the operator's key is sent to the Worker once
// (POST /api/executor/auto-key), stored only in Executor DO state,
// and deleted the moment the scanner claims it once. The key is NEVER
// displayed, never logged, and never appears in /api/status — only
// booleans are shown here. The input is cleared the moment it is read,
// so the key never lingers in the DOM.
async function renderAutoKey() {
  const stateEl = $("#autoKeyState");
  const removeBtn = $("#removeAutoKeyButton");
  if (!stateEl) return;
  let keyStatus = null;
  try { keyStatus = await api("/api/executor/auto-key-status"); } catch { keyStatus = null; }
  state.autoKeyStatus = keyStatus;
  const scannerHoldsKey = state.executor?.scannerKeyPresent === true;
  const stored = keyStatus?.keyStored === true;
  const claimed = keyStatus?.keyClaimed === true;
  if (scannerHoldsKey) {
    stateEl.textContent = "Auto ready — the scanner holds the key.";
  } else if (claimed) {
    stateEl.textContent = "Key claimed by the scanner; waiting for the scanner to report it holds the key.";
  } else if (stored) {
    stateEl.textContent = "Key received — waiting for the scanner to claim it.";
  } else {
    stateEl.textContent = "No auto key stored.";
  }
  if (removeBtn) removeBtn.classList.toggle("hidden", !(stored || scannerHoldsKey));
  renderAutoReadiness();
}
async function submitAutoKey() {
  const input = $("#autoKeyInput");
  const errorEl = $("#autoKeyError");
  if (errorEl) errorEl.textContent = "";
  const key = input ? input.value.trim() : "";
  if (input) input.value = ""; // clear immediately — never linger in the DOM
  if (!/^0x[0-9a-fA-F]{64}$/.test(key)) {
    if (errorEl) errorEl.textContent = "Enter a valid operator private key: 0x followed by 64 hex characters.";
    return;
  }
  try {
    await api("/api/executor/auto-key", { method: "POST", body: JSON.stringify({ key }) });
    showToast("Key received — waiting for the scanner to claim it.");
    await renderAutoKey();
    await loadOpsEvents(true);
  } catch (error) {
    if (errorEl) errorEl.textContent = error.message || "Key handoff failed.";
    showToast(error.message || "Key handoff failed.");
  }
}
async function removeAutoKey() {
  const errorEl = $("#autoKeyError");
  if (errorEl) errorEl.textContent = "";
  try {
    await api("/api/executor/auto-key/remove", { method: "POST", body: "{}" });
    showToast("Auto key removed; the scanner will drop its local copy.");
    await renderAutoKey();
    await refreshStatus();
    await loadOpsEvents(true);
  } catch (error) {
    if (errorEl) errorEl.textContent = error.message || "Could not remove the key.";
    showToast(error.message || "Could not remove the key.");
  }
}

// ---------------------------------------------------------------- manager tuning
// Live control plane (read-only here except reset): the Manager's
// current runtime tuning + recent adjustments, from /api/status.
// Safeguards are fixed constants and are never adjustable in this UI.
function renderTuning() {
  const manager = state.manager || {};
  const tuning = manager.tuning || null;
  const list = $("#tuningList");
  if (list) {
    if (!tuning) {
      list.innerHTML = "<dt>Runtime tuning</dt><dd>Not loaded yet.</dd>";
    } else {
      const row = (label, value) => `<dt>${label}</dt><dd>${value}</dd>`;
      list.innerHTML =
        row("Scan batch size", `${tuning.scanBatchSize} borrower(s) at a time`) +
        row("Cycle interval", `${Math.round(Number(tuning.cycleIntervalMs || 0) / 1000)} s between scans`) +
        row("Prioritize", String(tuning.prioritizeSegments || "all")) +
        row("Watch HF band", `${tuning.watchHfBand?.min ?? "—"} – ${tuning.watchHfBand?.max ?? "—"}`) +
        row("Retry / backoff", `${Math.round(Number(tuning.retryBackoffMs || 0) / 1000)} s after a failed cycle`);
    }
  }
  const healing = $("#tuningHealing");
  if (healing) {
    if (manager.healingActive) {
      healing.textContent = "SELF-HEALING";
      healing.className = "status-chip warning";
    } else {
      healing.textContent = "HEALTHY";
      healing.className = "status-chip neutral";
    }
  }
  const historyEl = $("#tuningHistory");
  if (historyEl) {
    const history = Array.isArray(manager.tuningHistory) ? manager.tuningHistory : [];
    if (!history.length) {
      historyEl.innerHTML = "<li class=\"muted small\">No tuning changes yet — the Manager changes nothing unless the data supports it.</li>";
    } else {
      historyEl.innerHTML = history.slice(0, 5).map((entry) => {
        const when = entry.at ? timeAgo(entry.at) : "—";
        const changes = Array.isArray(entry.changed) && entry.changed.length
          ? entry.changed.map((key) => `${key}: ${JSON.stringify(entry.old?.[key])} → ${JSON.stringify(entry.next?.[key])}`).join("; ")
          : "reset to defaults";
        const reason = entry.reason ? ` — ${entry.reason}` : "";
        return `<li><span class="muted tiny">${when}</span><br>${changes}${reason}</li>`;
      }).join("");
    }
  }
}
async function resetTuning() {
  const stateEl = $("#tuningResetState");
  if (stateEl) stateEl.textContent = "";
  try {
    await api("/api/manager/tuning/reset", { method: "POST", body: "{}" });
    showToast("Tuning reset to defaults.");
    if (stateEl) stateEl.textContent = "Reset to defaults.";
    await refreshStatus();
    await loadOpsEvents(true);
  } catch (error) {
    if (stateEl) stateEl.textContent = error.message || "Reset failed.";
    showToast(error.message || "Reset failed.");
  }
}

// ---------------------------------------------------------------- wallet
function walletVerified() {
  return wallet.status === "verified";
}
// ---------------------------------------------------------------- wallet login (entry flow)
// The desk opens only after wallet login: connect → (entry banner if
// this wallet has no Terms + Privacy acceptance on record) → sign the
// login challenge with personal_sign → session. The session token
// lives in page memory only. A returning wallet with acceptance on
// record signs straight in — no banner, no re-checking.
const ENTRY_DISCLOSURE = "Enter at your own risk. Trading, liquidations, and arbitrage on this desk are risky: you can lose some or all of the funds you commit, and no returns are guaranteed. Flashloan.Click does not promise profits and does not provide financial advice. You are responsible for your own decisions and your own funds — only use funds you can afford to lose.";

const loginState = {
  acceptance: null, // { termsAccepted, privacyAccepted, accepted } once checked
  signing: false
};

function isLoggedIn() {
  return Boolean(account.sessionToken && account.address);
}

function showLoginScreen(message) {
  document.body.classList.add("logged-out");
  const err = $("#loginError");
  if (err && message) err.textContent = message;
  renderLoginScreen();
}
function hideLoginScreen() {
  document.body.classList.remove("logged-out");
}

function renderLoginScreen() {
  const connectBtn = $("#loginConnectButton");
  const signInBtn = $("#loginSignInButton");
  const addrLine = $("#loginAddressLine");
  const checks = $("#loginChecks");
  const acceptedNote = $("#loginAcceptedNote");
  if (!connectBtn) return;
  // The Connect button is never disabled for lack of an injected
  // wallet: on a phone with no browser wallet it opens WalletConnect
  // (or the wallet-app deep links below) instead.
  connectBtn.disabled = loginState.signing;
  connectBtn.textContent = wallet.account ? "Reconnect wallet" : "Connect wallet";
  // On a phone with no injected wallet, show the wallet-app deep
  // links so the site can be opened inside MetaMask / Coinbase Wallet.
  $("#loginMobileLinks")?.classList.toggle("hidden", Boolean(window.ethereum || wallet.provider || wallet.account));
  if (addrLine) addrLine.textContent = wallet.account ? `Connected: ${shortAddress(wallet.account)}` : "No wallet connected yet.";
  const accepted = loginState.acceptance?.accepted === true;
  if (checks) checks.classList.toggle("hidden", !wallet.account || accepted);
  if (acceptedNote) {
    acceptedNote.classList.toggle("hidden", !wallet.account || !accepted);
    if (accepted) acceptedNote.textContent = "Terms of Service and Privacy Policy accepted on record for this wallet — no need to check them again.";
  }
  if (signInBtn) {
    const termsOk = $("#loginTermsCheck")?.checked === true;
    const privacyOk = $("#loginPrivacyCheck")?.checked === true;
    signInBtn.disabled = !wallet.account || loginState.signing || !(accepted || (termsOk && privacyOk));
  }
}

async function checkEntryAcceptance() {
  loginState.acceptance = null;
  if (!wallet.account) return;
  try {
    const res = await fetch(`/api/operations/wallet/acceptance?address=${encodeURIComponent(wallet.account)}`);
    loginState.acceptance = await res.json();
  } catch {
    loginState.acceptance = null;
  }
}

async function signIn() {
  const errEl = $("#loginError");
  if (errEl) errEl.textContent = "";
  if (!wallet.account || !getProvider()) { showLoginScreen("Connect a wallet first."); return; }
  const accepted = loginState.acceptance?.accepted === true;
  const termsAccepted = accepted || $("#loginTermsCheck")?.checked === true;
  const privacyAccepted = accepted || $("#loginPrivacyCheck")?.checked === true;
  if (!termsAccepted || !privacyAccepted) {
    if (errEl) errEl.textContent = "Check both the Terms of Service and Privacy Policy boxes to continue.";
    return;
  }
  if (wallet.chainId !== BASE_CHAIN_HEX) {
    if (errEl) errEl.textContent = "Switch your wallet to Base (8453) before signing in.";
    return;
  }
  loginState.signing = true;
  renderLoginScreen();
  try {
    // Step 1: the server issues a single-use login challenge and logs
    // the connect event itself.
    const challengeRes = await fetch("/api/operations/wallet", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ account: wallet.account, chainId: wallet.chainId, isBase: true })
    });
    const challengeData = await challengeRes.json().catch(() => ({}));
    if (!challengeRes.ok) throw new Error(challengeData.error || `Login challenge failed (${challengeRes.status})`);
    const challenge = challengeData.challenge;
    if (!challenge?.message) throw new Error("Login challenge did not include a message to sign.");
    // Step 2: the wallet signs the exact challenge message (no tx, no gas).
    let signature;
    try {
      signature = await getProvider().request({ method: "personal_sign", params: [challenge.message, wallet.account] });
    } catch (signError) {
      if (signError?.code === 4001) throw new Error("Signature rejected in wallet — no session was created.");
      throw new Error(signError?.message || "Wallet signature failed.");
    }
    // Step 3: the server recovers the signer and issues the session.
    // The acceptance flags ride along; the server refuses (403)
    // without them unless acceptance is already on record.
    const verifyRes = await fetch("/api/operations/wallet/verify", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ address: wallet.account, message: challenge.message, signature, termsAccepted, privacyAccepted })
    });
    const verifyData = await verifyRes.json().catch(() => ({}));
    if (!verifyRes.ok) throw new Error(verifyData.error || `Login failed (${verifyRes.status})`);
    account.address = String(verifyData.account.address || wallet.account).toLowerCase();
    account.sessionToken = verifyData.sessionToken;
    account.data = verifyData.account;
    loginState.acceptance = { accepted: true, termsAccepted: true, privacyAccepted: true };
    await enterDesk();
  } catch (error) {
    if (errEl) errEl.textContent = error.message || "Sign-in failed. Try again.";
    showToast(error.message || "Sign-in failed.");
  } finally {
    loginState.signing = false;
    renderLoginScreen();
  }
}

async function enterDesk() {
  hideLoginScreen();
  wallet.status = "verified";
  renderWallet();
  renderAccount();
  renderMode();
  try {
    await refreshStatus();
    if (isOperatorWallet()) await loadMcpCredential();
    else renderMcpConnector();
    await loadOpsEvents(true);
    await loadDiscussion();
    await loadCommunity();
    await loadManagerMessages();
    await loadStrategies();
    await loadDirector();
    await loadTasks();
    await loadPrices();
    // Prices refresh on their own 30s cadence (the upstreams are
    // rate-limited and the Worker caches for 60s anyway).
    if (!state.priceTimer) state.priceTimer = setInterval(() => { loadPrices().catch(() => {}); }, 30_000);
    $("#autoRefreshLine").textContent = `Auto-refresh on · every ${(Number(state.settings.pollMs) || 5000) / 1000} s`;
    showToast("Signed in — desk open.");
  } catch (error) {
    showToast(error.message || "Could not load status.");
    $("#autoRefreshLine").textContent = "Auto-refresh on (last load failed)";
  }
  restartPolling();
}

function onSessionExpired() {
  if (!isLoggedIn()) return;
  account.address = null;
  account.sessionToken = null;
  account.data = null;
  state.mcpCredential = null;
  state.mcpTokenOnce = "";
  state.mcpCredentialBusy = false;
  const mcpTokenField = $("#mcpTokenOutput");
  if (mcpTokenField) {
    mcpTokenField.value = "";
    mcpTokenField.type = "password";
  }
  const mcpRevealButton = $("#mcpRevealTokenButton");
  if (mcpRevealButton) mcpRevealButton.textContent = "Show token";
  wallet.status = "not-connected";
  stopPolling();
  renderAccount();
  showLoginScreen("Your session ended — sign in again to continue.");
}

async function fetchWalletBalance() {
  if (!getProvider() || !wallet.account) { wallet.balanceEth = null; return; }
  try {
    const hex = await getProvider().request({ method: "eth_getBalance", params: [wallet.account, "latest"] });
    wallet.balanceEth = Number(BigInt(hex)) / 1e18;
  } catch { wallet.balanceEth = null; }
}
function operatorAddress() {
  return state.policy?.operatorAddress || state.executor?.operatorWallet || state.executor?.pendingProposal?.operatorWallet || null;
}
function isOperatorWallet() {
  const op = operatorAddress();
  return Boolean(op && wallet.account && wallet.account.toLowerCase() === String(op).toLowerCase());
}
function feeForChecks() {
  const p = state.executor?.pendingProposal;
  const fee = p?.feeEth;
  if (fee && typeof fee === "object") return Number(fee.aggregate ?? fee.l2 ?? 0) || 0;
  return Number(p?.estimatedFeeEth ?? 0) || 0;
}
function verifyWallet() {
  // Recompute the 4-row verification strip from current wallet + live policy/proposal.
  const rows = { connected: null, network: null, operator: null, reserve: null };
  const op = operatorAddress();
  const maxFee = feeForChecks();
  const reserve = Number(state.policy?.minRetainedEth ?? 0.00015);

  if (wallet.status === "no-wallet") {
    rows.connected = { pass: false, detail: "No EIP-1193 wallet found in this browser" };
    rows.network = { pass: false, detail: "No wallet to check" };
    rows.operator = { pass: false, detail: op ? `Expected operator ${shortAddress(op)}` : "Operator not configured on server" };
    rows.reserve = { pass: false, detail: "No wallet to check" };
  } else if (!wallet.account) {
    rows.connected = { pass: false, detail: "Not connected" };
    rows.network = { pass: null, detail: "Chain 8453 (0x2105) required" };
    rows.operator = { pass: null, detail: op ? `Expected operator ${shortAddress(op)}` : "Operator not configured on server" };
    rows.reserve = { pass: null, detail: "Connect a wallet to check" };
  } else {
    rows.connected = { pass: true, detail: shortAddress(wallet.account) };
    const onBase = wallet.chainId === BASE_CHAIN_HEX;
    rows.network = onBase
      ? { pass: true, detail: "Chain 8453 (0x2105)" }
      : { pass: false, detail: `Wrong network: ${wallet.chainName || wallet.chainId || "unknown"} — switch to Base (8453)` };
    if (!op) {
      rows.operator = { pass: null, detail: "Operator not configured on server — account match cannot be verified" };
    } else {
      const match = wallet.account.toLowerCase() === String(op).toLowerCase();
      rows.operator = match
        ? { pass: true, detail: `Matches configured operator ${shortAddress(op)}` }
        : { pass: false, detail: `This account is not the configured operator (expected ${shortAddress(op)})` };
    }
    if (wallet.balanceEth == null) {
      rows.reserve = { pass: null, detail: "Balance unavailable — could not read eth_getBalance" };
    } else {
      const headroom = wallet.balanceEth - maxFee - reserve;
      rows.reserve = headroom >= 0
        ? { pass: true, detail: `${wallet.balanceEth.toFixed(5)} ETH − fee ${maxFee.toFixed(5)} ETH ≥ retained ${reserve.toFixed(5)} ETH → ${headroom.toFixed(5)} ETH headroom` }
        : { pass: false, detail: `Shortfall ${Math.abs(headroom).toFixed(5)} ETH — balance ${wallet.balanceEth.toFixed(5)} ETH, fee ${maxFee.toFixed(5)} ETH, retained ${reserve.toFixed(5)} ETH` };
    }
  }
  $$("#walletVerify .verify-row").forEach((row) => {
    const check = rows[row.dataset.check];
    const mark = row.querySelector(".verify-mark");
    const detail = row.querySelector(".verify-detail");
    if (!check) return;
    mark.textContent = check.pass === true ? "✓" : check.pass === false ? "✗" : "…";
    row.classList.toggle("pass", check.pass === true);
    row.classList.toggle("fail", check.pass === false);
    row.classList.toggle("pending", check.pass == null);
    detail.textContent = check.detail;
  });
  return rows;
}
function renderWallet() {
  const chip = $("#walletStateChip");
  const addrEl = $("#walletAddress");
  const chainEl = $("#walletChain");
  const balEl = $("#walletBalance");
  const notice = $("#walletNotice");
  const pill = $("#walletPill");
  const connectBtn = $("#walletConnect");
  const switchBtn = $("#walletSwitch");
  const disconnectBtn = $("#walletDisconnect");
  const refreshBtn = $("#walletRefresh");

  const label = {
    "not-connected": "NOT CONNECTED",
    "no-wallet": "NO WALLET",
    connecting: "CONNECTING…",
    verified: "VERIFIED",
    "wrong-network": "WRONG NETWORK",
    disconnected: "NOT CONNECTED",
  }[wallet.status] || "NOT CONNECTED";
  const kind = wallet.status === "verified" ? "success" : wallet.status === "wrong-network" ? "error" : wallet.status === "connecting" ? "warning" : "neutral";
  setChip("#walletStateChip", label, kind);

  if (wallet.status === "no-wallet") {
    addrEl.textContent = "No wallet detected";
    chainEl.textContent = "—";
    balEl.textContent = "—";
    notice.textContent = "No EIP-1193 wallet found in this browser. Install/unlock a browser wallet (e.g. MetaMask, Coinbase Wallet) and reload.";
    connectBtn.disabled = true;
    connectBtn.textContent = "Connect wallet";
  } else if (!wallet.account) {
    addrEl.textContent = "Not connected";
    chainEl.textContent = "Base Mainnet (8453) required";
    balEl.textContent = "—";
    notice.textContent = "Connection is read-only until you approve a transaction. We never ask for your private key or seed phrase.";
    connectBtn.disabled = false;
    connectBtn.textContent = "Connect wallet";
  } else {
    addrEl.innerHTML = `${escapeHtml(shortAddress(wallet.account))} <button class="copy-button" type="button" data-copy="${escapeHtml(wallet.account)}">Copy</button> <a class="mono-link" href="${BASESCAN_ADDR}${escapeHtml(wallet.account)}" target="_blank" rel="noopener">Basescan ↗</a>`;
    chainEl.textContent = wallet.chainId === BASE_CHAIN_HEX
      ? "● Base Mainnet · 8453 · verified"
      : `● Wrong network: ${wallet.chainName || wallet.chainId} — switch to Base (8453)`;
    balEl.textContent = wallet.balanceEth == null ? "Unavailable" : `${wallet.balanceEth.toFixed(5)} ETH`;
    notice.textContent = wallet.status === "verified"
      ? (operatorAddress() && !isOperatorWallet()
        ? "Connected as a viewer: you can view the desk, prompt the workers, and use your own account. Only the configured operator wallet can approve, execute, or change mode."
        : "Verified. Approval is still per-transaction — connecting does not approve anything.")
      : wallet.status === "wrong-network"
        ? "Wrong network. No transaction can be submitted until you switch to Base (8453)."
        : "Wallet connected.";
    connectBtn.textContent = "Reconnect";
  }
  switchBtn.classList.toggle("hidden", wallet.status !== "wrong-network");
  disconnectBtn.classList.toggle("hidden", !wallet.account);
  refreshBtn.classList.toggle("hidden", !wallet.account);
  connectBtn.disabled = wallet.status === "no-wallet" || wallet.status === "connecting";

  // Large hero balance uses only the connected wallet's live Base native balance.
  // It intentionally excludes flash-loan principal and does not infer USD equity or P&L.
  const heroBalance = $("#heroWalletBalance");
  const heroBalanceSmall = $("#heroWalletBalanceSmall");
  const heroAddress = $("#heroWalletAddress");
  const heroNetwork = $("#heroWalletNetwork");
  if (heroBalance) heroBalance.textContent = wallet.balanceEth == null
    ? (wallet.account ? "Balance unavailable" : "Connect wallet to load")
    : wallet.balanceEth.toFixed(5) + " ETH";
  if (heroBalanceSmall) heroBalanceSmall.textContent = wallet.balanceEth == null ? "—" : wallet.balanceEth.toFixed(5) + " ETH";
  if (heroAddress) heroAddress.textContent = wallet.account ? shortAddress(wallet.account) : "No wallet connected";
  if (heroNetwork) heroNetwork.textContent = wallet.chainId === BASE_CHAIN_HEX ? "Base Mainnet · verified" : wallet.account ? "Wrong network · Base required" : "Awaiting Base verification";

  // Topbar wallet pill: live, never a static green dot.
  if (wallet.status === "verified") {
    pill.textContent = `● BASE 8453 · ${shortAddress(wallet.account)}`;
    pill.className = "wallet-pill pill-verified";
  } else if (wallet.status === "wrong-network") {
    pill.textContent = "● WRONG NETWORK";
    pill.className = "wallet-pill pill-wrong";
  } else if (wallet.account) {
    pill.textContent = `● ${shortAddress(wallet.account)}`;
    pill.className = "wallet-pill pill-connected";
  } else {
    pill.textContent = "○ WALLET NOT CONNECTED";
    pill.className = "wallet-pill pill-unknown";
  }
  verifyWallet();
  renderApproval(); // wallet state gates the approval card
}
async function connectWallet() {
  // Desktop / wallet-app browser: use the injected wallet. Mobile
  // (Android/iOS) with no injected wallet: WalletConnect, which opens
  // the user's wallet app to connect and sign.
  if (window.ethereum) return connectInjectedWallet();
  return connectWalletConnect();
}

async function connectInjectedWallet() {
  const notice = $("#walletNotice");
  wallet.status = "connecting";
  renderWallet();
  renderLoginScreen();
  try {
    const accounts = await getProvider().request({ method: "eth_requestAccounts" });
    wallet.account = accounts?.[0] || null;
    wallet.chainId = await getProvider().request({ method: "eth_chainId" });
    await fetchWalletBalance();
    updateWalletStatus();
    // After connect, check whether this wallet already accepted the
    // entry terms: returning wallets sign straight in, fresh wallets
    // see the entry banner first. The session is created by signIn(),
    // never by connecting alone.
    await checkEntryAcceptance();
    renderLoginScreen();
  } catch (error) {
    wallet.status = wallet.account ? wallet.status : "not-connected";
    wallet.account = wallet.account || null;
    if (notice) notice.textContent = error?.code === 4001
      ? "Connection rejected in wallet. No account was shared."
      : (error?.message || "Wallet connection failed. Try again.");
    renderWallet();
    renderLoginScreen();
  }
}

async function connectWalletConnect() {
  const notice = $("#walletNotice");
  if (WALLETCONNECT_PROJECT_ID === "YOUR_WALLETCONNECT_PROJECT_ID") {
    // WalletConnect is not configured yet: the wallet-app deep links
    // on the login screen are the way in for now.
    wallet.status = "no-wallet";
    renderWallet();
    renderLoginScreen();
    showLoginScreen("Mobile wallet connect is not set up yet — open this site in your wallet app's browser using the links below.");
    return;
  }
  wallet.status = "connecting";
  renderWallet();
  renderLoginScreen();
  try {
    // Lazy-load the WalletConnect provider only when a mobile user
    // needs it; desktop users never download it.
    const { default: EthereumProvider } = await import(WALLETCONNECT_PROVIDER_URL);
    const provider = await EthereumProvider.init({
      projectId: WALLETCONNECT_PROJECT_ID,
      chains: [BASE_CHAIN_ID],
      showQrModal: true,
      metadata: {
        name: "Flashloan.Click",
        description: "Agentic finance at its best — AI trading bot on the Base Mainnet blockchain.",
        url: "https://flashloan.click",
        icons: ["https://flashloan.click/favicon.ico"],
      },
    });
    // Opens the WalletConnect modal: on Android it lists the wallet
    // apps to deep-link into; on desktop it shows a QR code.
    await provider.enable();
    wallet.provider = provider;
    wallet.account = provider.accounts?.[0] || null;
    wallet.chainId = await provider.request({ method: "eth_chainId" });
    attachProviderListeners(provider);
    await fetchWalletBalance();
    updateWalletStatus();
    await checkEntryAcceptance();
    renderLoginScreen();
  } catch (error) {
    wallet.provider = null;
    wallet.status = wallet.account ? wallet.status : "not-connected";
    wallet.account = wallet.account || null;
    if (notice) notice.textContent = error?.code === 4001
      ? "Connection rejected in wallet. No account was shared."
      : (error?.message || "Wallet connection failed. Try again.");
    renderWallet();
    renderLoginScreen();
  }
}
function updateWalletStatus() {
  if (!wallet.account) { wallet.status = "not-connected"; renderWallet(); return; }
  if (wallet.chainId !== BASE_CHAIN_HEX) { wallet.status = "wrong-network"; renderWallet(); return; }
  // Any wallet on Base may log in and use the desk. Only the
  // configured operator wallet can approve, execute, or change mode —
  // the server refuses those actions from every other wallet.
  wallet.status = "verified";
  renderWallet();
}
async function switchToBase() {
  if (!getProvider()) return;
  try {
    await getProvider().request({ method: "wallet_switchEthereumChain", params: [{ chainId: BASE_CHAIN_HEX }] });
  } catch (error) {
    if (error?.code === 4902) {
      try {
        await getProvider().request({
          method: "wallet_addEthereumChain",
          params: [{ chainId: BASE_CHAIN_HEX, chainName: "Base Mainnet", nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 }, rpcUrls: ["https://mainnet.base.org"], blockExplorerUrls: ["https://basescan.org"] }],
        });
      } catch (addError) {
        showToast(addError?.message || "Could not add Base network to wallet.");
        return;
      }
    } else if (error?.code === 4001) {
      showToast("Network switch rejected in wallet.");
      return;
    } else {
      showToast(error?.message || "Could not switch network.");
      return;
    }
  }
  wallet.chainId = await getProvider().request({ method: "eth_chainId" }).catch(() => wallet.chainId);
  await fetchWalletBalance();
  updateWalletStatus();
}
async function disconnectWallet() {
  // EIP-1193 has no true disconnect: this app forgets the account and stops
  // treating it as verified. The wallet stays unlocked in the browser.
  // Signing out ends the desk-account session server-side; the account
  // and its history persist, so reconnecting restores them.
  await signOutAccount();
  // A WalletConnect session does disconnect: close it so the wallet
  // app stops showing the site as connected.
  if (wallet.provider) {
    try { await wallet.provider.disconnect(); } catch { /* already closed */ }
    wallet.provider = null;
  }
  wallet.account = null;
  wallet.chainId = null;
  wallet.balanceEth = null;
  wallet.status = "disconnected";
  loginState.acceptance = null;
  invalidateApproval("Wallet disconnected — approval invalidated. Reconnect to review again.");
  renderWallet();
  showLoginScreen();
}
function invalidateApproval(reason) {
  // Any wallet identity change invalidates the pending approval view.
  state.pendingTx = null;
  stopVerifyPolling();
  const err = $("#approvalError");
  if (err && reason) err.textContent = reason;
  if (reason) showToast(reason);
  renderApproval();
}

// ---------------------------------------------------------------- wallet account
// The connected wallet's desk account. The session token is kept in
// page memory ONLY — never localStorage, never a cookie — and is sent
// as X-Wallet-Session on every account call. Without it the server
// refuses, so one wallet can never read another wallet's account.
// The account is an identity, never an authorization: it grants no
// approval, gate, cap, or allowlist change.
const account = {
  address: null,
  sessionToken: null, // page memory only
  data: null
};
const DELETE_ACCOUNT_PHRASE = "DELETE MY ACCOUNT";
const ACCOUNT_ACTIVITY_LABELS = {
  wallet_connected: "Wallet connected",
  proposal_viewed: "Viewed a proposal",
  proposal_approved: "Approved a proposal",
  execution_submitted: "Submitted a transaction",
  execution_verified: "Execution verified on-chain",
  approval_window_started: "Started a timed approval window",
  approval_window_cancelled: "Ended a timed approval window early",
  discussion_posted: "Posted in the discussion",
  wallet_signed_out: "Signed out"
};

function accountHeaders() {
  return sessionHeaders();
}

async function loadAccount() {
  if (!account.address || !account.sessionToken) { renderAccount(); return; }
  try {
    const result = await api(`/api/account?address=${encodeURIComponent(account.address)}`, { headers: accountHeaders() });
    account.data = result.account || null;
  } catch {
    account.data = null;
  }
  renderAccount();
}

function renderAccount() {
  const chip = $("#accountStateChip");
  const addressEl = $("#accountAddress");
  const createdEl = $("#accountCreated");
  const lastSeenEl = $("#accountLastSeen");
  const historyEl = $("#accountHistory");
  const signOutBtn = $("#accountSignOut");
  const deleteBtn = $("#accountDelete");
  if (!chip || !historyEl) return;
  const data = account.data;
  if (!data) {
    chip.textContent = "NO ACCOUNT";
    chip.className = "status-chip neutral";
    if (addressEl) addressEl.textContent = "Not connected";
    if (createdEl) createdEl.textContent = "—";
    if (lastSeenEl) lastSeenEl.textContent = "—";
    historyEl.innerHTML = "<li class=\"muted tiny\">Connect your wallet to see your history.</li>";
    if (signOutBtn) signOutBtn.disabled = true;
    if (deleteBtn) deleteBtn.disabled = true;
    return;
  }
  chip.textContent = "ACCOUNT ACTIVE";
  chip.className = "status-chip ok";
  if (addressEl) addressEl.textContent = data.address;
  if (createdEl) createdEl.textContent = new Date(data.createdAt).toLocaleString();
  if (lastSeenEl) lastSeenEl.textContent = new Date(data.lastSeenAt).toLocaleString();
  const entries = Array.isArray(data.history) ? data.history.slice(0, 20) : [];
  historyEl.innerHTML = entries.length
    ? entries.map((entry) => {
        const label = ACCOUNT_ACTIVITY_LABELS[entry.type] || entry.type;
        const detail = entry.details?.proposalId ? ` · proposal ${escapeHtml(String(entry.details.proposalId).slice(0, 12))}…`
          : entry.details?.strategyId ? ` · ${escapeHtml(entry.details.strategyId)}`
          : entry.details?.txHash ? ` · tx ${escapeHtml(String(entry.details.txHash).slice(0, 10))}…`
          : entry.details?.durationLabel ? ` · ${escapeHtml(entry.details.durationLabel)}` : "";
        return `<li><span class="account-history-label">${escapeHtml(label)}</span><span class="muted tiny">${escapeHtml(new Date(entry.at).toLocaleString())}${detail}</span></li>`;
      }).join("")
    : "<li class=\"muted tiny\">No activity yet — your proposals, approvals, executions, and windows will appear here.</li>";
  if (signOutBtn) signOutBtn.disabled = false;
  if (deleteBtn) deleteBtn.disabled = false;
}

async function recordAccountActivity(type, details = {}) {
  if (!account.address || !account.sessionToken) return;
  try {
    const result = await api("/api/account/activity", {
      method: "POST",
      headers: accountHeaders(),
      body: JSON.stringify({ address: account.address, type, details })
    });
    if (result.account) { account.data = result.account; renderAccount(); }
  } catch { /* history is best-effort; a failed write never blocks the action */ }
}

async function signOutAccount() {
  if (!account.address || !account.sessionToken) return;
  try {
    await api("/api/account/signout", {
      method: "POST",
      headers: accountHeaders(),
      body: JSON.stringify({ address: account.address })
    });
  } catch { /* ending the local session still proceeds */ }
  account.address = null;
  account.sessionToken = null;
  account.data = null;
  state.mcpCredential = null;
  state.mcpTokenOnce = "";
  state.mcpCredentialBusy = false;
  const mcpTokenField = $("#mcpTokenOutput");
  if (mcpTokenField) {
    mcpTokenField.value = "";
    mcpTokenField.type = "password";
  }
  const mcpRevealButton = $("#mcpRevealTokenButton");
  if (mcpRevealButton) mcpRevealButton.textContent = "Show token";
  renderAccount();
}

async function deleteAccount() {
  const phraseEl = $("#accountDeletePhrase");
  const errorEl = $("#accountDeleteError");
  const phrase = phraseEl ? phraseEl.value : "";
  if (phrase !== DELETE_ACCOUNT_PHRASE) {
    if (errorEl) errorEl.textContent = "Type DELETE MY ACCOUNT exactly to confirm.";
    return;
  }
  if (!account.address || !account.sessionToken) return;
  try {
    await api("/api/account/delete", {
      method: "POST",
      headers: accountHeaders(),
      body: JSON.stringify({ address: account.address, confirmation: phrase })
    });
    account.address = null;
    account.sessionToken = null;
    account.data = null;
    const confirmBox = $("#accountDeleteConfirm");
    if (confirmBox) confirmBox.classList.add("hidden");
    if (phraseEl) phraseEl.value = "";
    renderAccount();
    showToast("Account deleted. Reconnecting will start a fresh account.");
  } catch (error) {
    if (errorEl) errorEl.textContent = error?.message || "Could not delete the account.";
  }
}

// ---------------------------------------------------------------- status render
function renderPolicy(policy) {
  // The full live-policy panel lives on the Terms page (/terms.html).
  // This console only keeps the one-line strip under the candidates
  // table, so the dashboard stays lean.
  const p = policy || {};
  const money = (v) => (v == null ? "—" : fmtUsd(v));
  const eth = (v) => (v == null ? "—" : `${Number(v).toFixed(5)} ETH`);
  $("#stripMinGross").textContent = money(p.minGrossProfitUsd);
  $("#stripMinNet").textContent = money(p.minNetProfitUsd);
  $("#stripMaxTx").textContent = p.maxTransactionsPerCycle ?? "—";
  $("#stripMaxFee").textContent = eth(p.maxSingleFeeEth);
  $("#stripReserve").textContent = eth(p.minRetainedEth);
  renderLiveGate(p);
}

function renderHeartbeat(monitor) {
  const m = monitor || {};
  const counters = m.counters || {};
  const has = (k) => (counters[k] != null ? fmtInt(counters[k]) : "—");
  $("#hbStatus").textContent = String(m.status || "UNKNOWN").toUpperCase();
  const ageTs = m.lastRefreshAt || m.updatedAt;
  $("#hbAge").innerHTML = ageTs
    ? `Updated <span class="js-age" data-ts="${escapeHtml(ageTs)}">${escapeHtml(timeAgo(ageTs))}</span>`
    : "No snapshot loaded";
  $("#hbLatest").textContent = m.latestBlock != null ? fmtInt(m.latestBlock) : "—";
  $("#hbIndexed").textContent = m.indexedBlock != null ? fmtInt(m.indexedBlock) : "—";
  const lag = (m.latestBlock != null && m.indexedBlock != null) ? Number(m.latestBlock) - Number(m.indexedBlock) : null;
  $("#hbLag").textContent = lag == null ? "—" : `${fmtInt(lag)} blocks`;
  $("#hbLag").className = lag == null ? "" : lag > STALE_BLOCKS ? "lag-bad" : "lag-good";
  $("#hbLagDetail").textContent = lag == null ? "latest − indexed" : lag > STALE_BLOCKS ? "Stale — lag exceeds 3 blocks" : "Within 3 blocks";
  $("#hbCycle").textContent = m.cycleId != null && m.cycleId !== "" ? String(m.cycleId) : "—";
  $("#hbCycleDetail").textContent = m.cycleId ? "monitor cycle id" : "No cycle id reported";
  const lastScan = state.lastSuccessfulScanAt;
  $("#hbLastScan").textContent = lastScan ? fmtClock(lastScan) : "—";
  $("#hbLastScanDetail").innerHTML = lastScan ? `<span class="js-age" data-ts="${escapeHtml(lastScan)}">${escapeHtml(timeAgo(lastScan))}</span>` : "No successful scan recorded";
  const anyCounters = Object.keys(counters).length > 0;
  $("#hbCounters").textContent = anyCounters
    ? `Indexed ${has("borrowersIndexed")} · Checked ${has("borrowersChecked")} · Liquidatable ${has("liquidatable")} · Near ${has("nearLiquidation")} · Sim ✓ ${has("simulationPassed")} · Sim ✗ ${has("simulationFailed")}`
    : "No counters reported by adapter";
}

function renderCandidates(monitor) {
  const rows = $("#candidateRows");
  const allCandidates = Array.isArray(monitor?.candidates) ? monitor.candidates : [];
  // This table lives on the Liquidations page: only Aave liquidation
  // candidates belong here (strategyId defaults to aave_liquidation
  // when the scanner omits it). Arb and Morpho candidates have their
  // own tables on their own pages (renderStrategyTables).
  const strategyCandidates = allCandidates.filter((c) => String(c?.strategyId || "aave_liquidation") === "aave_liquidation");
  // Near-liquidation watchlist: the scanner sends near borrowers (HF
  // 1.00–1.15) inside candidates with simulationStatus "watch". They are
  // not liquidatable and never executable — split them out of the
  // candidates table so a zero-candidate cycle still shows live work.
  const watchlist = strategyCandidates.filter((c) => c.simulationStatus === "watch");
  const candidates = strategyCandidates.filter((c) => c.simulationStatus !== "watch");
  const latestBlock = Number(monitor?.latestBlock);
  $("#candidateCount").textContent = `${candidates.length} CANDIDATES`;
  $("#candidateSnapshotState").textContent = monitor?.status === "connected"
    ? `Snapshot at block ${fmtInt(monitor.latestBlock)} · cycle ${monitor.cycleId ?? "—"}.`
    : monitor?.status === "error"
      ? `Monitor error: ${monitor.lastError || "unknown"}.`
      : "Monitor adapter not connected.";
  $("#watchlistCount").textContent = String(watchlist.length);
  const wrows = $("#watchlistRows");
  if (!watchlist.length) {
    wrows.innerHTML = '<tr><td colspan="5" class="empty-cell">No borrowers under watch.</td></tr>';
  } else {
    wrows.innerHTML = watchlist.map((w) => {
      const hf = Number(w.healthFactor);
      return `<tr>
      <td><span class="address">${escapeHtml(shortAddress(w.borrower))}</span><br><span class="muted tiny mono">${escapeHtml(w.borrower || "")}</span></td>
      <td>${Number.isFinite(hf) ? hf.toFixed(6) : "—"}</td>
      <td>${fmtUsd(w.debtUsd)}</td>
      <td>${fmtUsd(w.collateralUsd)}</td>
      <td class="mono">${w.sourceBlock != null ? fmtInt(w.sourceBlock) : "—"}</td>
    </tr>`;
    }).join("");
  }
  if (!candidates.length) {
    rows.innerHTML = '<tr><td colspan="13" class="empty-cell">No candidates returned by the connected monitor.</td></tr>';
    return;
  }
  rows.innerHTML = candidates.map((c) => {
    const hf = Number(c.healthFactor);
    const ageBlocks = Number.isFinite(latestBlock) && c.sourceBlock != null ? latestBlock - Number(c.sourceBlock) : null;
    const stale = ageBlocks != null && ageBlocks > STALE_BLOCKS;
    const sim = String(c.simulationStatus || c.simulation || "—");
    const simOk = sim === "passed";
    const repay = c.repayAmountUsd ?? c.repayUsd ?? c.repayAmount;
    const premium = c.flashLoanPremiumUsd ?? c.flashPremiumUsd ?? c.premiumUsd;
    const fees = c.feeEth ?? c.estimatedFeeEth ?? c.gasFeeEth;
    const freshness = ageBlocks == null ? "—" : `${ageBlocks} block${ageBlocks === 1 ? "" : "s"} old`;
    const reason = [
      stale ? `stale (${ageBlocks} blocks)` : null,
      !simOk && sim !== "—" ? `simulation ${sim}` : null,
      Number(c.grossProfitUsd) < Number(state.policy?.minGrossProfitUsd ?? 25) ? "below gross floor" : null,
      Number(c.netProfitUsd) < Number(state.policy?.minNetProfitUsd ?? 1) ? "below net floor" : null,
    ].filter(Boolean).join("; ");
    const highlight = Number(c.netProfitUsd) >= Number(state.settings?.thresholdUsd ?? 50);
    return `<tr data-candidate="${escapeHtml(c.id)}" class="${stale ? "row-stale" : ""}${highlight ? " row-highlight" : ""}">
      <td><span class="address">${escapeHtml(shortAddress(c.borrower))}</span><br><span class="muted tiny mono">${escapeHtml(c.borrower || "")}</span></td>
      <td class="${hf < 1 ? "hf-bad" : ""}">${Number.isFinite(hf) ? hf.toFixed(6) : "—"}</td>
      <td>${fmtUsd(c.collateralUsd)}${c.collateralSymbol ? ` <span class="muted tiny">${escapeHtml(c.collateralSymbol)}</span>` : ""}</td>
      <td>${fmtUsd(c.debtUsd)}${c.debtSymbol ? ` <span class="muted tiny">${escapeHtml(c.debtSymbol)}</span>` : ""}</td>
      <td>${repay != null ? fmtUsd(repay) : "—"}</td>
      <td>${premium != null ? fmtUsd(premium) : "—"}</td>
      <td>${fmtUsd(c.grossProfitUsd)}</td>
      <td class="${Number(c.netProfitUsd) >= 1 ? "profit-good" : ""}">${fmtUsd(c.netProfitUsd)}</td>
      <td>${fees != null ? fmtEth(fees, 5) : "—"}</td>
      <td class="mono">${c.sourceBlock != null ? fmtInt(c.sourceBlock) : "—"}</td>
      <td><span class="sim-chip ${simOk ? "sim-pass" : sim === "—" ? "sim-unknown" : "sim-fail"}">${escapeHtml(sim)}</span></td>
      <td class="${stale ? "fresh-stale" : ""}">${escapeHtml(freshness)}${reason ? `<br><span class="muted tiny">${escapeHtml(reason)}</span>` : ""}</td>
      <td><button class="quiet-button detail-button" type="button" data-detail="${escapeHtml(c.id)}">Detail</button></td>
    </tr>`;
  }).join("");
  rows.querySelectorAll("[data-detail]").forEach((b) => b.addEventListener("click", () => openDrawer(b.dataset.detail)));
  rows.querySelectorAll("tr[data-candidate]").forEach((tr) => tr.addEventListener("click", (e) => {
    if (e.target.closest("button")) return;
    openDrawer(tr.dataset.candidate);
  }));
}

function candidateById(id) {
  return (state.snapshot?.candidates || []).find((c) => String(c.id) === String(id)) || null;
}

// Live Base price comparison: one row per token, one column per
// tracked venue. Every venue row is matched by the exact token address.
// Prices are spot observations from DexScreener, not executable quotes.
const PRICE_VENUE_IDS = ["uniswap", "pancakeswap", "aerodrome_slipstream", "aerodrome_v2"];
const PRICE_VENUE_LABELS = {
  uniswap: "Uniswap V3",
  pancakeswap: "PancakeSwap V3",
  aerodrome_slipstream: "Aerodrome Slipstream",
  aerodrome_v2: "Aerodrome V2"
};
function fmtTokenPrice(value) {
  if (value == null || value === "") return "—";
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return "—";
  if (n >= 1000) return `$${n.toLocaleString("en-US", { maximumFractionDigits: 2 })}`;
  if (n >= 1) return `$${n.toFixed(4)}`;
  if (n >= 0.01) return `$${n.toFixed(6)}`;
  return `$${n.toPrecision(3)}`;
}
function fmtChangePct(value) {
  if (value == null || value === "") return "—";
  const n = Number(value);
  if (!Number.isFinite(n)) return "—";
  return `${n >= 0 ? "+" : ""}${n.toFixed(2)}%`;
}
function fmtVolumeUsd(value) {
  if (value == null || value === "") return "—";
  const n = Number(value);
  if (!Number.isFinite(n)) return "—";
  if (n >= 1e9) return `$${(n / 1e9).toFixed(2)}B`;
  if (n >= 1e6) return `$${(n / 1e6).toFixed(2)}M`;
  if (n >= 1e3) return `$${(n / 1e3).toFixed(1)}K`;
  return `$${n.toFixed(0)}`;
}
// Live cross-DEX price comparison (restored 2026-12-02): the
// loader was dropped by the 2026-12-01 price-board refactor
// (85ea8f4) while its call sites stayed, so the Arbitrage tab's
// price tables never loaded. Same contract as before: fetch the
// session-gated /api/prices payload and render it; a failed load
// renders an honest empty state, never sample data.
async function loadPrices() {
  if (!isLoggedIn()) return;
  try {
    const payload = await api("/api/prices");
    state.prices = payload;
    renderPriceTables(payload);
  } catch {
    // Prices are best-effort market data: a failed load renders an
    // honest empty state, never sample data.
    renderPriceTables({ tokens: [], venues: {} });
  }
}

function renderPriceTables(payload) {
  const tokens = Array.isArray(payload?.tokens) ? payload.tokens : [];
  const venues = payload?.venues && typeof payload.venues === "object" ? payload.venues : {};
  const updated = $("#pricesUpdated");
  if (updated) {
    updated.textContent = payload?.updatedAt
      ? `UPDATED ${new Date(payload.updatedAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" })}${payload.cached ? " · CACHED" : ""}`
      : "PRICES UNAVAILABLE";
  }

  const fmtPx = (value) => {
    const n = Number(value);
    if (!Number.isFinite(n) || n <= 0) return "—";
    if (n >= 1000) return `$${n.toLocaleString(undefined, { maximumFractionDigits: 2 })}`;
    if (n >= 1) return `$${n.toFixed(4)}`;
    if (n >= 0.0001) return `$${n.toFixed(6)}`;
    return `$${n.toExponential(2)}`;
  };
  const fmtLiq = (value) => {
    const n = Number(value);
    if (!Number.isFinite(n) || n <= 0) return "—";
    if (n >= 1e6) return `$${(n / 1e6).toFixed(2)}M`;
    if (n >= 1e3) return `$${(n / 1e3).toFixed(1)}K`;
    return `$${n.toFixed(0)}`;
  };

  // ---- Per-DEX boards (same ~10 popular tokens on each venue) ----
  for (const venueId of PRICE_VENUE_IDS) {
    const tbody = $(`#dexPriceRows-${venueId}`);
    if (!tbody) continue;
    const list = Array.isArray(venues[venueId]) ? venues[venueId] : [];
    const byAddr = new Map(list.map((row) => [String(row?.address || "").toLowerCase(), row]));
    if (!tokens.length) {
      tbody.innerHTML = '<tr><td colspan="5" class="empty-cell">No live prices yet.</td></tr>';
      continue;
    }
    tbody.innerHTML = tokens.map((token) => {
      const address = String(token.address || "").toLowerCase();
      const row = byAddr.get(address) || null;
      const price = row?.priceUsd != null ? fmtPx(row.priceUsd) : "—";
      const liq = row ? fmtLiq(row.liquidityUsd) : "—";
      const vol = row ? fmtLiq(row.volume24h) : "—";
      const pairLabel = row?.quoteSymbol ? `${escapeHtml(token.symbol || "—")}/${escapeHtml(row.quoteSymbol)}` : "—";
      const pairLink = row?.pairAddress
        ? `<a class="mono tiny" href="https://dexscreener.com/base/${escapeHtml(row.pairAddress)}" target="_blank" rel="noopener">${pairLabel}</a>`
        : pairLabel;
      return `<tr>
        <td><strong>${escapeHtml(token.symbol || "—")}</strong><br><span class="muted tiny" title="${escapeHtml(token.address || "")}">${escapeHtml(token.name || shortAddress(token.address || ""))}</span></td>
        <td><strong>${price}</strong></td>
        <td>${liq}</td>
        <td>${vol}</td>
        <td>${pairLink}</td>
      </tr>`;
    }).join("");
  }

  // ---- Cross-venue gap table ----
  const rows = $("#priceComparisonRows");
  if (!rows) return;
  if (!tokens.length) {
    rows.innerHTML = '<tr><td colspan="7" class="empty-cell">No live prices yet — log in and wait for the next refresh.</td></tr>';
    return;
  }
  const rowsByVenue = Object.fromEntries(PRICE_VENUE_IDS.map((venueId) => {
    const list = Array.isArray(venues[venueId]) ? venues[venueId] : [];
    return [venueId, new Map(list.map((row) => [String(row?.address || "").toLowerCase(), row]))];
  }));
  const venueCell = (row) => {
    if (!row || !Number.isFinite(Number(row.priceUsd)) || Number(row.priceUsd) <= 0) {
      return '<span class="muted">—</span>';
    }
    const price = fmtPx(row.priceUsd);
    const liquidity = fmtLiq(row.liquidityUsd);
    const pair = row.pairAddress
      ? `<a class="price-link" href="https://dexscreener.com/base/${escapeHtml(row.pairAddress)}" target="_blank" rel="noopener">${price}</a>`
      : `<strong>${price}</strong>`;
    return `${pair}<small class="price-cell-note">LIQ ${liquidity}</small>`;
  };
  rows.innerHTML = tokens.map((token, index) => {
    const address = String(token.address || "").toLowerCase();
    const quotes = PRICE_VENUE_IDS.map((venueId) => ({ venueId, row: rowsByVenue[venueId].get(address) || null }))
      .filter(({ row }) => Number(row?.priceUsd) > 0);
    const prices = quotes.map(({ row }) => Number(row.priceUsd));
    const gap = prices.length >= 2 ? ((Math.max(...prices) / Math.min(...prices)) - 1) * 100 : null;
    const gapText = gap == null ? "—" : `${gap.toFixed(2)}%`;
    const lowestVenue = prices.length
      ? quotes.find(({ row }) => Number(row.priceUsd) === Math.min(...prices))?.venueId
      : null;
    const lowestLabel = lowestVenue ? PRICE_VENUE_LABELS[lowestVenue] : "";
    return `<tr>
      <td>${index + 1}</td>
      <td><strong>${escapeHtml(token.symbol || "—")}</strong><br><span class="muted tiny" title="${escapeHtml(token.address || "")}">${escapeHtml(token.name || shortAddress(token.address || ""))}</span></td>
      ${PRICE_VENUE_IDS.map((venueId) => `<td class="price-venue-cell">${venueCell(rowsByVenue[venueId].get(address))}</td>`).join("")}
      <td><strong>${gapText}</strong>${lowestLabel ? `<small class="price-cell-note">LOWEST: ${escapeHtml(lowestLabel)}</small>` : '<small class="price-cell-note">NEED 2+ QUOTES</small>'}</td>
    </tr>`;
  }).join("");
}

// Per-strategy data tables: the Arbitrage opportunities table and the
// Morpho markets table, rendered from the same monitor snapshot the
// liquidation candidates table uses — never a second data source.
function renderStrategyTables(monitor) {
  const allCandidates = Array.isArray(monitor?.candidates) ? monitor.candidates : [];
  const quoteAge = (c) => {
    const at = c.observedAt || c.updatedAt || null;
    if (!at) return "—";
    const secs = Math.max(0, Math.round((Date.now() - Date.parse(at)) / 1000));
    if (!Number.isFinite(secs)) return "—";
    return secs < 60 ? `${secs}s ago` : `${Math.floor(secs / 60)}m ago`;
  };
  // Arbitrage opportunities: dex_arbitrage candidates, best net first.
  const arbRows = $("#arbOppsRows");
  const arbCount = $("#arbOppsCount");
  const arb = allCandidates
    .filter((c) => String(c?.strategyId || "") === "dex_arbitrage")
    .sort((a, b) => Number(b.netProfitUsd ?? -Infinity) - Number(a.netProfitUsd ?? -Infinity));
  if (arbRows) {
    arbRows.innerHTML = arb.length
      ? arb.map((c) => {
          const sim = String(c.simulationStatus || c.simulation || "—");
          const simOk = sim === "passed";
          return `<tr>
      <td><strong>${escapeHtml(c.pair || "—")}</strong></td>
      <td>${escapeHtml(c.buyVenue || "—")}</td>
      <td>${escapeHtml(c.sellVenue || "—")}</td>
      <td>${fmtUsd(c.grossProfitUsd)}</td>
      <td class="${Number(c.netProfitUsd) >= 2 ? "profit-good" : ""}">${fmtUsd(c.netProfitUsd)}</td>
      <td><span class="sim-chip ${simOk ? "sim-pass" : sim === "—" ? "sim-unknown" : "sim-fail"}">${escapeHtml(sim)}</span></td>
      <td>${escapeHtml(quoteAge(c))}</td>
    </tr>`;
        }).join("")
      : '<tr><td colspan="7" class="empty-cell">No arbitrage opportunities reported yet.</td></tr>';
  }
  if (arbCount) arbCount.textContent = `${arb.length} OPPORTUNIT${arb.length === 1 ? "Y" : "IES"}`;
  // Morpho markets: morpho_lending candidates, best score first.
  const morphoRows = $("#morphoMarketsRows");
  const morphoCount = $("#morphoMarketsCount");
  const morpho = allCandidates
    .filter((c) => String(c?.strategyId || "") === "morpho_lending")
    .sort((a, b) => Number(b.score ?? -Infinity) - Number(a.score ?? -Infinity));
  if (morphoRows) {
    morphoRows.innerHTML = morpho.length
      ? morpho.map((c) => {
          const market = c.marketId ? shortAddress(c.marketId) : (c.market || "—");
          const net = c.estimatedNetYieldApy != null ? fmtApy(c.estimatedNetYieldApy) : (c.estimatedNetYield != null ? fmtUsd(c.estimatedNetYield) : "—");
          return `<tr>
      <td><span class="address">${escapeHtml(market)}</span><br><span class="muted tiny mono">${escapeHtml(c.marketId || "")}</span></td>
      <td>${c.score != null ? escapeHtml(String(c.score)) : "—"}</td>
      <td>${fmtApy(c.publishedSupplyApy)}</td>
      <td>${fmtApy(c.sustainableSupplyApy)}</td>
      <td>${net}</td>
      <td>${c.qualifies === true ? '<span class="sim-chip sim-pass">QUALIFIES</span>' : c.qualifies === false ? '<span class="sim-chip sim-fail">NO</span>' : "—"}</td>
    </tr>`;
        }).join("")
      : '<tr><td colspan="6" class="empty-cell">No Morpho markets evaluated yet.</td></tr>';
  }
  if (morphoCount) morphoCount.textContent = `${morpho.length} MARKET${morpho.length === 1 ? "" : "S"}`;
}
function openDrawer(candidateId) {
  const c = candidateById(candidateId);
  if (!c) return;
  state.selectedCandidateId = candidateId;
  // The viewing wallet's own history: which proposal it looked at.
  recordAccountActivity("proposal_viewed", { proposalId: String(candidateId), strategyId: "aave_liquidation" });
  const latestBlock = Number(state.snapshot?.latestBlock);
  const ageBlocks = Number.isFinite(latestBlock) && c.sourceBlock != null ? latestBlock - Number(c.sourceBlock) : null;
  const kv = (label, value) => `<div><span>${escapeHtml(label)}</span><strong>${value}</strong></div>`;
  const maybe = (label, v, fmt) => kv(label, v == null ? '<span class="muted">Not provided by adapter</span>' : escapeHtml(fmt ? fmt(v) : String(v)));
  $("#drawerTitle").textContent = `Candidate ${shortAddress(c.borrower)}`;
  $("#drawerBody").innerHTML = `
    <div class="drawer-grid">
      ${maybe("Borrower", c.borrower)}
      ${kv("Health factor", Number.isFinite(Number(c.healthFactor)) ? Number(c.healthFactor).toFixed(6) : "—")}
      ${maybe("Collateral", c.collateralUsd, fmtUsd)} ${c.collateralSymbol ? `(${escapeHtml(c.collateralSymbol)})` : ""}
      ${maybe("Debt", c.debtUsd, fmtUsd)} ${c.debtSymbol ? `(${escapeHtml(c.debtSymbol)})` : ""}
      ${maybe("Repay amount", c.repayAmountUsd ?? c.repayUsd, fmtUsd)}
      ${maybe("Flash-loan premium", c.flashLoanPremiumUsd ?? c.flashPremiumUsd, fmtUsd)}
      ${maybe("Flash-loan amount", c.flashloanAmount ?? c.flashLoanAmountUsd, (v) => (typeof v === "number" && v < 10000 ? fmtUsd(v) : String(v)))}
      ${maybe("Gross profit", c.grossProfitUsd, fmtUsd)}
      ${maybe("Net profit", c.netProfitUsd, fmtUsd)}
      ${maybe("Gas / fees", c.feeEth ?? c.estimatedFeeEth, (v) => fmtEth(v, 5))}
      ${maybe("Source block", c.sourceBlock, fmtInt)}
      ${maybe("Simulation status", c.simulationStatus ?? c.simulation)}
      ${kv("Freshness", ageBlocks == null ? "—" : `${ageBlocks} blocks behind latest (${fmtInt(latestBlock)})`)}
      ${maybe("Close factor", c.closeFactor)}
      ${maybe("Dust / minimum checks", c.dustCheck ?? c.dustChecks)}
      ${maybe("Protocol fee", c.protocolFeeUsd ?? c.protocolFee, (v) => (typeof v === "number" ? fmtUsd(v) : String(v)))}
      ${maybe("Route", c.route ?? c.routeDetails)}
      ${maybe("Simulation trace", c.simulationTrace ?? c.trace)}
      ${maybe("Reason codes", (c.reasons || c.reasonCodes || []).join(", ") || null)}
      ${maybe("Updated", c.updatedAt, fmtClock)}
    </div>
    <p class="muted tiny">Eligibility math: health factor must be below 1, gross ≥ policy floor, net ≥ policy floor, candidate age ≤ ${STALE_BLOCKS} blocks, simulation must be “passed”. Fields the adapter did not provide are shown as not provided — never invented.</p>`;
  $("#candidateDrawer").classList.remove("hidden");
}

// ---------------------------------------------------------------- approval
function proposalChecks(proposal) {
  // Prefer server-provided per-check results when present; otherwise compute.
  if (Array.isArray(proposal.policyChecks) && proposal.policyChecks.length) {
    return proposal.policyChecks.map((c) => ({ label: c.label || c.id || "check", pass: c.pass === true, detail: c.detail || "" }));
  }
  const p = state.policy || {};
  const fee = feeForChecks();
  const agg = proposal.feeEth && typeof proposal.feeEth === "object" ? Number(proposal.feeEth.aggregate ?? NaN) : NaN;
  const balance = Number(proposal.operatorBalanceEth ?? wallet.balanceEth ?? NaN);
  const checks = [];
  checks.push({ label: `Gross profit ≥ ${fmtUsd(p.minGrossProfitUsd ?? 25)}`, pass: Number(proposal.grossProfitUsd) >= Number(p.minGrossProfitUsd ?? 25), detail: fmtUsd(proposal.grossProfitUsd) });
  checks.push({ label: `Net profit ≥ ${fmtUsd(p.minNetProfitUsd ?? 1)}`, pass: Number(proposal.netProfitUsd) >= Number(p.minNetProfitUsd ?? 1), detail: fmtUsd(proposal.netProfitUsd) });
  checks.push({ label: `Fee ≤ ${Number(p.maxSingleFeeEth ?? 0.00008).toFixed(5)} ETH`, pass: fee > 0 && fee <= Number(p.maxSingleFeeEth ?? 0.00008), detail: fee ? fmtEth(fee, 5) : "no fee reported" });
  if (p.maxAggregateFeeEth != null) {
    checks.push({ label: `Aggregate fee ≤ ${Number(p.maxAggregateFeeEth).toFixed(5)} ETH`, pass: Number.isFinite(agg) ? agg <= Number(p.maxAggregateFeeEth) : false, detail: Number.isFinite(agg) ? fmtEth(agg, 5) : "no aggregate fee reported" });
  }
  checks.push({ label: `Balance − fee ≥ ${Number(p.minRetainedEth ?? 0.00015).toFixed(5)} ETH retained`, pass: Number.isFinite(balance) ? balance - fee >= Number(p.minRetainedEth ?? 0.00015) : false, detail: Number.isFinite(balance) ? `${balance.toFixed(5)} ETH balance` : "balance not reported" });
  checks.push({ label: "1 tx / cycle unused", pass: !state.executor?.lastUsedCycleId || state.executor.lastUsedCycleId !== proposal.cycleId, detail: proposal.cycleId ? `cycle ${proposal.cycleId}` : "" });
  checks.push({ label: "Chain 8453", pass: Number(proposal.chainId ?? 8453) === BASE_CHAIN_ID, detail: `chain ${proposal.chainId ?? "—"}` });
  const dest = proposal.transaction?.to || proposal.destination;
  checks.push({ label: "Destination = executor contract", pass: !!dest && String(dest).toLowerCase() === expectedExecutorForProposal(proposal).toLowerCase(), detail: dest ? shortAddress(dest) : "no destination" });
  checks.push({ label: "Proposal unexpired", pass: !proposal.expiresAt || Date.now() <= Number(proposal.expiresAt), detail: proposal.expiresAt ? fmtClock(proposal.expiresAt) : "" });
  const sim = proposal.simulationStatus || proposal.simulation || candidateById(proposal.candidateId)?.simulationStatus;
  checks.push({ label: "Simulation passed (fresh)", pass: sim === "passed", detail: sim ? String(sim) : "not reported" });
  return checks;
}
function approvalBlockedReasons(proposal, checks) {
  const reasons = [];
  if (!walletVerified()) reasons.push(wallet.status === "wrong-network" ? "Wallet is on the wrong network — switch to Base." : !operatorAddress() ? "Operator address is not configured on the server — account match cannot be verified." : "Connect and verify your wallet first.");
  if (walletVerified() && operatorAddress() && !isOperatorWallet()) reasons.push("Connected account is not the configured operator — only the operator wallet can approve.");
  if (proposal.operatorWallet && wallet.account && wallet.account.toLowerCase() !== String(proposal.operatorWallet).toLowerCase()) reasons.push("Connected account does not match the proposal's operator wallet.");
  if (proposal.expiresAt && Date.now() > Number(proposal.expiresAt)) reasons.push("Proposal expired.");
  if (proposal.status && !["AWAITING_HUMAN_APPROVAL", "awaiting_approval"].includes(proposal.status)) reasons.push(`Proposal status is ${proposal.status} — not awaiting approval.`);
  for (const c of checks) if (!c.pass) reasons.push(`Policy check failed: ${c.label}.`);
  return reasons;
}
function getVisibleProposal(executor = state.executor || {}) {
  const reviewable = (proposal) => proposal && [
    "AWAITING_HUMAN_APPROVAL",
    "awaiting_approval",
    "BROWSER_WALLET_APPROVAL_REQUIRED"
  ].includes(String(proposal.status || ""));
  const candidates = [
    executor.pendingProposal,
    ...(Array.isArray(executor.proposals) ? executor.proposals : []),
    ...Object.values(executor.strategyProposals || {})
  ];
  return candidates.find(reviewable) || null;
}

function renderApproval() {
  const executor = state.executor || {};
  const proposal = getVisibleProposal(executor);
  const badge = $("#approvalStatus");
  const body = $("#approvalBody");
  const errEl = $("#approvalError");
  if (!proposal) {
    badge.textContent = "NO PROPOSAL";
    badge.className = "status-chip neutral";
    body.innerHTML = '<div class="approval-empty"><div class="lock-symbol">▣</div><div><strong>No transaction proposal</strong><p>Proposals arrive from the scanner when a candidate passes fresh simulation and exact economics checks. There is no manual prepare step — the scanner pushes proposals to this console.</p></div></div>';
    state.approvalKey = "";
    renderTxHistory();
    return;
  }
  const checks = proposalChecks(proposal);
  const blocked = approvalBlockedReasons(proposal, checks);
  const expired = proposal.expiresAt && Date.now() > Number(proposal.expiresAt);
  const key = [proposal.id, proposal.status, wallet.status, wallet.account, isOperatorWallet(), blocked.join("|"), expired].join("~");
  // Avoid re-rendering on every 5 s refresh: only re-render when the
  // proposal, wallet state, or blocking reasons actually changed.
  if (key === state.approvalKey) return;
  state.approvalKey = key;

  badge.textContent = expired ? "EXPIRED" : proposal.status === "BROWSER_WALLET_APPROVAL_REQUIRED" ? "AWAITING WALLET" : "AWAITING APPROVAL";
  badge.className = `status-chip ${expired ? "error" : "warning"}`;
  const fee = proposal.feeEth && typeof proposal.feeEth === "object" ? proposal.feeEth : null;
  const feeLine = fee
    ? `L2 ${fmtEth(fee.l2, 5)} · L1 ${fmtEth(fee.l1, 5)} · Aggregate ${fmtEth(fee.aggregate, 5)}`
    : fmtEth(proposal.estimatedFeeEth, 5);
  const dataHash = proposal.calldataHash || proposal.transaction?.dataHash || proposal.dataHash || null;
  const tx = proposal.transaction || {};
  const checklist = checks.map((c) => `<div class="check-row ${c.pass ? "pass" : "fail"}"><span class="check-mark">${c.pass ? "✓" : "✗"}</span><span class="check-label">${escapeHtml(c.label)}</span><span class="check-detail">${escapeHtml(c.detail)}</span></div>`).join("");
  const balance = proposal.operatorBalanceEth != null ? fmtEth(proposal.operatorBalanceEth, 5) : (wallet.balanceEth != null ? `${fmtEth(wallet.balanceEth, 5)} (wallet)` : "—");
  body.innerHTML = `
    <div class="approval-proposal">
      <div class="proposal-head">
        <strong>Proposal ${escapeHtml(shortHash(proposal.id))} · Borrower ${addrLink(proposal.borrower)}</strong>
        <span class="countdown ${expired ? "expired" : ""}" data-countdown-to="${escapeHtml(proposal.expiresAt || "")}">${expired ? "EXPIRED" : "Expires in —"}</span>
      </div>
      <div class="proposal-sections">
        <div class="proposal-col">
          <p class="eyebrow">TRANSACTION (WHAT THE WALLET WILL SIGN)</p>
          <div class="kv-list">
            <div><span>Destination (to)</span><strong class="mono">${escapeHtml(tx.to || proposal.destination || expectedExecutorForProposal(proposal) || EXECUTOR_ADDRESS)}</strong> <a class="mono-link" href="${BASESCAN_ADDR}${escapeHtml(tx.to || proposal.destination || expectedExecutorForProposal(proposal) || EXECUTOR_ADDRESS)}" target="_blank" rel="noopener">Basescan ↗</a></div>
            <div><span>Network</span><strong>Base mainnet · 8453</strong></div>
            <div><span>Value</span><strong class="${tx.value && tx.value !== "0" && tx.value !== "0x0" ? "value-flag" : ""}">${escapeHtml(tx.value != null ? String(tx.value) : "0")} ${tx.value && tx.value !== "0" && tx.value !== "0x0" ? "— non-zero value is a red flag" : "ETH (flash loan)"}</strong></div>
            <div><span>Gas limit</span><strong>${escapeHtml(tx.gasLimit != null ? String(tx.gasLimit) : "—")}</strong></div>
            <div><span>Max fee / priority fee</span><strong>${escapeHtml(tx.maxFeePerGas != null ? String(tx.maxFeePerGas) : "—")} / ${escapeHtml(tx.maxPriorityFeePerGas != null ? String(tx.maxPriorityFeePerGas) : "—")}</strong></div>
            <div><span>Nonce</span><strong>${escapeHtml(tx.nonce != null ? String(tx.nonce) : proposal.nonce != null ? String(proposal.nonce) : "assigned by wallet")}</strong></div>
            <div><span>Calldata fingerprint</span><strong class="mono">${dataHash ? escapeHtml(shortHash(dataHash)) : "Not provided"}</strong>${dataHash ? ` <button class="copy-button" type="button" data-copy="${escapeHtml(dataHash)}">Copy full hash</button><details class="hash-details"><summary>Full dataHash</summary><code class="mono">${escapeHtml(dataHash)}</code></details>` : ""}</div>
          </div>
          <p class="muted tiny">The wallet will receive the transaction built by Flashloan.Click for this proposal only. Compare this fingerprint with the data shown in your wallet prompt if your wallet displays it. Raw calldata is never shown here.</p>
        </div>
        <div class="proposal-col">
          <p class="eyebrow">ECONOMICS (VALIDATED PROPOSAL)</p>
          <div class="kv-list">
            <div><span>Health factor</span><strong>${Number.isFinite(Number(proposal.healthFactor)) ? Number(proposal.healthFactor).toFixed(6) : "—"}</strong></div>
            <div><span>Collateral</span><strong>${fmtUsd(proposal.collateralUsd)}${proposal.collateralSymbol ? ` ${escapeHtml(proposal.collateralSymbol)}` : ""}</strong></div>
            <div><span>Debt</span><strong>${fmtUsd(proposal.debtUsd)}${proposal.debtSymbol ? ` ${escapeHtml(proposal.debtSymbol)}` : ""}</strong></div>
            <div><span>Repay amount</span><strong>${proposal.repayAmountUsd != null ? fmtUsd(proposal.repayAmountUsd) : proposal.flashloanAmount != null ? fmtUsd(proposal.flashloanAmount) : "Not provided by adapter"}</strong></div>
            <div><span>Flash-loan premium</span><strong>${proposal.premium != null ? fmtUsd(proposal.premium) : proposal.flashLoanPremiumUsd != null ? fmtUsd(proposal.flashLoanPremiumUsd) : "Not provided by adapter"}</strong></div>
            <div><span>Gross profit</span><strong>${fmtUsd(proposal.grossProfitUsd)}</strong></div>
            <div><span>Gas / fees</span><strong>${escapeHtml(feeLine)}</strong></div>
            <div><span>Net profit</span><strong>${fmtUsd(proposal.netProfitUsd)}</strong></div>
            <div><span>Min required output</span><strong>${proposal.minAmountOut != null ? fmtUsd(proposal.minAmountOut) : "Not provided by adapter"}</strong></div>
            <div><span>Prepared block / cycle</span><strong>${proposal.preparedBlock != null ? fmtInt(proposal.preparedBlock) : "—"} · ${escapeHtml(proposal.cycleId ?? "—")}</strong></div>
            <div><span>Operator balance</span><strong>${escapeHtml(balance)}</strong></div>
            <div><span>Fee / reserve status</span><strong>${checks.find((c) => c.label.startsWith("Balance"))?.pass ? "✓ covers fee + reserve" : "✗ does not cover fee + reserve"}</strong></div>
          </div>
        </div>
      </div>
      <p class="eyebrow">POLICY CHECKLIST</p>
      <div class="checklist">${checklist}</div>
      ${blocked.length ? `<div class="blocked-box"><strong>Approval blocked:</strong><ul>${blocked.map((r) => `<li>${escapeHtml(r)}</li>`).join("")}</ul></div>` : ""}
      <button id="approveProposal" class="primary-button full-button" type="button" ${blocked.length || expired || !isOperatorWallet() ? "disabled" : ""}>Approve &amp; sign in wallet</button>
      <button id="rejectProposal" class="quiet-button" type="button">Reject proposal</button>
      <p class="muted tiny">This approves <strong>this one transaction only</strong>. It does not approve future transactions. You will still confirm in your wallet. No token, no typed phrase — the operator wallet + this click + your wallet signature is the authorization.</p>
      ${isOperatorWallet() ? "" : `<p class="muted tiny">Only the configured operator wallet can approve proposals — this wallet can view, prompt, and use its own account, but the server refuses approval from any other wallet.</p>`}
    </div>`;
  $("#rejectProposal").addEventListener("click", (e) => rejectProposal(proposal.id, e.currentTarget));
  const approveBtn = $("#approveProposal");
  if (approveBtn) approveBtn.addEventListener("click", () => approveProposal(proposal.id, approveBtn));
  if (errEl) errEl.textContent = expired ? "Proposal expired. Wait for the scanner to push a fresh proposal." : "";
  renderTxHistory();
}

async function rejectProposal(proposalId, button) {
  await withBusy("reject", button, async () => {
    try {
      await api("/api/executor/reject", { method: "POST", body: JSON.stringify({ proposalId }) });
      showToast("Proposal rejected.");
      await refreshStatus();
    } catch (error) { showToast(error.message); }
  });
}

async function approveProposal(proposalId, button) {
  if (state.inFlight.has("approve")) return;
  // No phrase, no token: the operator wallet + this click + the wallet
  // signature is the authorization. The server re-checks the operator
  // binding and the deterministic gates before returning the tx.
  if (!walletVerified()) { showToast("Wallet is not verified — approval is blocked."); return; }
  if (!isOperatorWallet()) { showToast("Only the configured operator wallet can approve proposals."); return; }
  const proposal = state.executor?.pendingProposal;
  if (!proposal || proposal.id !== proposalId) { showToast("Proposal is no longer pending."); return; }
  if (proposal.expiresAt && Date.now() > Number(proposal.expiresAt)) { showToast("Proposal expired."); await refreshStatus(); return; }

  setBusy("approve", true, button);
  const errEl = $("#approvalError");
  try {
    if (errEl) errEl.textContent = "";
    // Server re-validates and returns the EXACT transaction object for the wallet.
    const result = await api("/api/executor/approve", { method: "POST", body: JSON.stringify({ proposalId }) });
    const tx = result.transaction;
    if (!tx || typeof tx !== "object" || !tx.to || tx.data == null) {
      throw new Error("Backend did not return a wallet transaction for this proposal (approve endpoint has not returned the exact tx object). Nothing was sent to the wallet.");
    }
    // Safety: Aave retains its original hard-coded sniper destination
    // guard; the other strategy paths are bound to their own allowlisted
    // contract and can never fall back to the Aave contract.
    const strategyId = String(proposal.strategyId || "aave_liquidation");
    if (strategyId === "aave_liquidation" && String(tx.to).toLowerCase() !== EXECUTOR_ADDRESS.toLowerCase()) {
      throw new Error("Approve response destination does not match the Aave sniper contract. Aborted — nothing was sent to the wallet.");
    }
    const expectedDestination = expectedExecutorForProposal(proposal);
    if (!expectedDestination || String(tx.to).toLowerCase() !== expectedDestination.toLowerCase()) {
      throw new Error("Approve response destination does not match the strategy executor contract. Aborted — nothing was sent to the wallet.");
    }
    const approveBtn = $("#approveProposal");
    if (approveBtn) { approveBtn.disabled = true; approveBtn.textContent = "Waiting for wallet confirmation…"; }
    let txHash;
    try {
      txHash = await getProvider().request({ method: "eth_sendTransaction", params: [tx] }); // verbatim, unmodified
    } catch (walletError) {
      if (walletError?.code === 4001) {
        showToast("Rejected in wallet — no transaction was sent. The proposal stays awaiting approval.");
        await refreshStatus();
        return;
      }
      throw new Error(walletError?.message || "Wallet rejected the transaction.");
    }
    if (!txHash) throw new Error("Wallet returned no transaction hash. Outcome unknown — do not retry; reconcile by proposal id before any new attempt.");
    showToast(`Submitted — tx ${shortHash(txHash)}. Waiting for receipt verification…`);
    state.sessionTx.unshift({ proposalId, candidateId: proposal.candidateId, borrower: proposal.borrower, status: "submitted", txHash, createdAt: new Date().toISOString(), mode: effectiveMode() });
    renderTxHistory();
    try {
      await api("/api/executor/submit-tx", { method: "POST", body: JSON.stringify({ proposalId, txHash }) });
    } catch (submitError) {
      showToast(`Wallet broadcast succeeded but submit-tx failed: ${submitError.message}. Keep the hash ${shortHash(txHash)} and reconcile before retrying.`);
    }
    await refreshStatus();
    startVerifyPolling(proposalId, txHash);
  } catch (error) {
    // Live-gating (or any other) errors surface only as transient action-time errors.
    if (errEl) errEl.textContent = error.message;
    showToast(error.message);
  } finally {
    setBusy("approve", false, button);
    renderApproval();
  }
}

function startVerifyPolling(proposalId, txHash) {
  stopVerifyPolling();
  state.verifyingProposalId = proposalId;
  let attempts = 0;
  const tick = async () => {
    attempts += 1;
    try {
      const result = await api("/api/executor/verify", { method: "POST", body: JSON.stringify({ proposalId }) });
      const status = String(result.status || "").toUpperCase();
      const entry = state.sessionTx.find((e) => e.proposalId === proposalId && e.txHash === txHash);
      if (status === "VERIFIED_SUCCESS" || status === "VERIFIED_FAILED") {
        stopVerifyPolling();
        if (entry) {
          entry.status = status === "VERIFIED_SUCCESS" ? "verified" : "reverted";
          entry.receipt = result.receipt || null;
          entry.realizedProfitUsd = result.realizedProfitUsd ?? result.snipeExecuted?.netProfit ?? null;
          entry.snipeExecuted = result.snipeExecuted || null;
          entry.verifiedAt = new Date().toISOString();
        }
        renderTxHistory();
        showToast(status === "VERIFIED_SUCCESS" ? "Receipt verified — liquidation confirmed." : "Receipt verified — transaction failed/reverted. See history.");
        await refreshStatus();
        await loadOpsEvents(true);
        return;
      }
      if (entry) entry.status = "pending";
      renderTxHistory();
    } catch (error) {
      // Verification endpoint may not exist yet on the parallel backend build;
      // keep polling a few times, then mark the outcome unknown rather than guessing.
      if (attempts >= 5 && /not found/i.test(error.message || "")) {
        stopVerifyPolling();
        const entry = state.sessionTx.find((e) => e.proposalId === proposalId && e.txHash === txHash);
        if (entry) entry.status = "unknown";
        renderTxHistory();
        showToast("Receipt verification endpoint is not available yet — outcome unknown. Reconcile by tx hash before any new attempt.");
        return;
      }
    }
    if (attempts >= VERIFY_MAX_ATTEMPTS) {
      stopVerifyPolling();
      const entry = state.sessionTx.find((e) => e.proposalId === proposalId && e.txHash === txHash);
      if (entry) entry.status = "unknown";
      renderTxHistory();
      showToast("No receipt after ~2 minutes — outcome unknown. Do not retry; reconcile by tx hash.");
    }
  };
  state.verifyTimer = setInterval(tick, VERIFY_POLL_MS);
  tick();
}
function stopVerifyPolling() {
  if (state.verifyTimer) clearInterval(state.verifyTimer);
  state.verifyTimer = null;
  state.verifyingProposalId = null;
}

// ---------------------------------------------------------------- tx history
function renderTxHistory() {
  const body = $("#txHistoryBody");
  if (!body) return;
  const entries = [];
  const last = state.executor?.lastExecution;
  if (last) {
    entries.push({
      proposalId: last.proposalId || null,
      borrower: last.borrower || state.executor?.pendingProposal?.borrower || null,
      status: String(last.status || "submitted").toLowerCase(),
      txHash: last.transactionHash || last.txHash || null,
      blockNumber: last.blockNumber ?? null,
      receiptStatus: last.receiptStatus ?? null,
      realizedProfitUsd: last.realizedProfitUsd ?? null,
      createdAt: last.completedAt || null,
      source: "server",
      mode: last.mode || null,
    });
  }
  for (const e of state.sessionTx) {
    if (last && e.txHash && last.transactionHash === e.txHash) continue; // server entry wins
    entries.push({ ...e, source: "session" });
  }
  $("#txHistoryCount").textContent = `${entries.length} RECORDED`;
  if (!entries.length) {
    body.innerHTML = '<p class="empty-cell">No transactions recorded yet.</p>';
    return;
  }
  const statusLabel = (s) => ({
    prepared: "PREPARED", approved: "APPROVED", submitted: "SUBMITTED — NOT YET VERIFIED", pending: "PENDING — AWAITING RECEIPT",
    mined: "MINED", verified: "VERIFIED SUCCESS ✓", reverted: "REVERTED ✗", unknown: "OUTCOME UNKNOWN", failed: "FAILED",
  }[s] || s.toUpperCase());
  const statusKind = (s) => (s === "verified" || s === "mined" ? "success" : s === "reverted" || s === "failed" ? "error" : s === "unknown" ? "error" : "warning");
  body.innerHTML = entries.map((e) => `
    <article class="tx-row">
      <div class="tx-row-head">
        <strong>${e.borrower ? `Borrower ${shortAddress(e.borrower)}` : "Transaction"}</strong>
        <span class="status-chip ${statusKind(e.status)}">${escapeHtml(statusLabel(e.status))}</span>
        ${e.mode === "auto" ? '<span class="auto-badge">AUTO</span>' : ""}
        <span class="muted tiny">${e.createdAt ? fmtClock(e.createdAt) : ""}${e.source === "session" ? " · this session" : ""}</span>
      </div>
      <div class="tx-row-grid">
        <div><span>Tx hash</span><strong>${e.txHash ? txLink(e.txHash) : "—"}</strong></div>
        <div><span>Block</span><strong>${e.blockNumber != null && e.blockNumber !== 0 ? fmtInt(e.blockNumber) : "—"}</strong></div>
        <div><span>Receipt status</span><strong>${e.receiptStatus != null ? String(e.receiptStatus) : e.receipt ? String(e.receipt.status ?? "—") : "Not verified yet"}</strong></div>
        <div><span>Gas used</span><strong>${e.receipt?.gasUsed != null ? fmtInt(e.receipt.gasUsed) : "—"}</strong></div>
        <div><span>Realized profit</span><strong>${e.realizedProfitUsd != null ? fmtUsd(e.realizedProfitUsd) : "— (only shown after verification)"}</strong></div>
        <div><span>SnipeExecuted</span><strong>${e.snipeExecuted ? "Verified — see Ops Room" : "—"}</strong></div>
      </div>
      ${e.status === "submitted" || e.status === "pending" ? '<p class="muted tiny">Submitted is not success. Waiting for receipt verification…</p>' : ""}
      ${e.status === "unknown" ? '<p class="form-error">Outcome unknown — do not retry blindly. Reconcile by tx hash / nonce before any new attempt.</p>' : ""}
    </article>`).join("");
}

// ---------------------------------------------------------------- ops room
function eventCategory(e) {
  const t = String(e.type || "").toLowerCase();
  const msg = String(e.message || "").toLowerCase();
  if (/fail|reject|error|unknown|revert/.test(t) || /fail|reject|error|revert/.test(msg)) return "error";
  if (/mode|auto_/.test(t)) return "mode";
  if (/scan|refresh/.test(t)) return "scan";
  if (/candidate/.test(t)) return "candidate";
  if (/simulat/.test(t) || /simulation/.test(msg)) return "simulation";
  if (/proposal|approv/.test(t)) return "proposal";
  if (/wallet|submit|send|sign/.test(t)) return "wallet";
  if (/receipt|profit|snipe|verif/.test(t)) return "receipt";
  if (/task_assigned|task_reported|handoff|delegat/.test(t)) return "handoff";
  if (e.actor === "manager" && t === "message") return "handoff"; // chat answers stay distinct below
  return "all";
}
function eventSeverity(e) {
  const t = String(e.type || "").toLowerCase();
  if (/fail|revert|unknown|error/.test(t)) return "error";
  if (/reject|block/.test(t)) return "warning";
  return "info";
}
function isChatMessage(e) {
  return e.actor === "manager" && e.type === "message";
}
function redactDetails(details) {
  const out = {};
  for (const [k, v] of Object.entries(details || {})) {
    if (/^(data|calldata|input|privatekey|private_key|seed|secret|password)$/i.test(k)) out[k] = "[withheld — never rendered]";
    else out[k] = v;
  }
  return out;
}
function detailsGrid(details) {
  const clean = redactDetails(details);
  const keys = Object.keys(clean);
  if (!keys.length) return "";
  const known = ["borrower", "block", "latestBlock", "indexedBlock", "candidateId", "proposalId", "txHash", "transactionHash", "healthFactor", "grossProfitUsd", "netProfitUsd", "reason", "reasons", "cycleId", "mode", "error"];
  const rows = keys.filter((k) => known.includes(k) || typeof clean[k] !== "object").slice(0, 10).map((k) => {
    let v = clean[k];
    if ((k === "txHash" || k === "transactionHash") && typeof v === "string") v = `<a class="mono-link" href="${BASESCAN_TX}${escapeHtml(v)}" target="_blank" rel="noopener">${escapeHtml(shortHash(v))}</a>`;
    else if (k === "borrower" && typeof v === "string") v = addrLink(v);
    else if (Array.isArray(v)) v = escapeHtml(v.join(", "));
    else v = escapeHtml(typeof v === "object" ? JSON.stringify(v) : String(v));
    return `<div><span>${escapeHtml(k)}</span><strong>${v}</strong></div>`;
  }).join("");
  const raw = `<details><summary>Raw event JSON</summary><pre>${escapeHtml(JSON.stringify(clean, null, 2))}</pre></details>`;
  return `<div class="ops-details-grid">${rows}</div>${raw}`;
}
function renderOpsEvents() {
  const feed = $("#opsFeed");
  if (!feed) return;
  const q = state.opsSearch.trim().toLowerCase();
  const filtered = state.opsEvents.filter((e) => {
    if (state.opsActor !== "all" && e.actor !== state.opsActor) return false;
    if (state.opsErrorsOnly && eventSeverity(e) !== "error") return false;
    if (state.opsType === "error" && eventSeverity(e) !== "error") return false;
    if (state.opsType !== "all" && state.opsType !== "error" && eventCategory(e) !== state.opsType) return false;
    if (q && !(String(e.message || "").toLowerCase().includes(q) || JSON.stringify(e.details || {}).toLowerCase().includes(q))) return false;
    return true;
  });
  $("#opsFilterCount").textContent = `Showing ${filtered.length} of ${state.opsEvents.length} events`;
  // Per-agent last event (sidebar).
  const lastByActor = {};
  for (const e of state.opsEvents) {
    const t = new Date(e.timestamp).getTime();
    if (!lastByActor[e.actor] || t > lastByActor[e.actor]) lastByActor[e.actor] = t;
  }
  const actorList = $("#opsActorList");
  if (actorList) {
    const actors = [["all", "All activity"], ["manager", "Manager AI"], ["monitor", "Monitor Agent"], ["executor", "Executor Agent"], ["user", "Operator"], ["system", "System events"]];
    actorList.innerHTML = actors.map(([a, label]) => {
      const last = a === "all" ? Math.max(0, ...Object.values(lastByActor)) : lastByActor[a];
      return `<div class="ops-filter ${state.opsActor === a ? "active" : ""}" data-actor="${a}" role="button" tabindex="0">${label} <span class="ops-last-event">${last ? timeAgo(new Date(last).toISOString()) : "—"}</span></div>`;
    }).join("");
    actorList.querySelectorAll("[data-actor]").forEach((el) => el.addEventListener("click", () => { state.opsActor = el.dataset.actor; $("#opsActorFilter").value = state.opsActor; renderOpsEvents(); }));
  }
  if (!filtered.length) {
    feed.innerHTML = '<div class="empty-cell">No recorded activity yet. Events appear only when an agent or operator acts.</div>';
    return;
  }
  // Chronological (oldest → newest), newest at the bottom. Handoffs link by correlationId.
  const byCorrelation = {};
  for (const e of state.opsEvents) {
    const cid = e.details?.correlationId || e.details?.taskId;
    if (cid && !byCorrelation[cid]) byCorrelation[cid] = e;
  }
  const sorted = filtered.slice().sort((a, b) => (Number(a.sequence) || 0) - (Number(b.sequence) || 0));
  feed.innerHTML = sorted.map((e) => {
    const actor = String(e.actor || "system");
    const sev = eventSeverity(e);
    const cid = e.details?.correlationId || e.details?.taskId;
    const parent = cid && byCorrelation[cid] && byCorrelation[cid].id !== e.id ? byCorrelation[cid] : null;
    const isAuto = e.details?.mode === "auto" || /auto/.test(String(e.type || ""));
    const chat = isChatMessage(e);
    return `<article class="ops-event actor-${escapeHtml(actor)} ${chat ? "ops-event-chat" : ""} ${parent ? "ops-event-child" : ""}">
      <div class="ops-event-meta">
        <span class="severity-dot severity-${sev}" title="${sev}"></span>
        <strong>${escapeHtml(actor.toUpperCase())}</strong>
        <span class="event-type-chip">${escapeHtml(e.type)}</span>
        ${isAuto ? '<span class="auto-badge">AUTO</span>' : ""}
        <time title="${escapeHtml(fmtClock(e.timestamp))}">${escapeHtml(timeAgo(e.timestamp))}</time>
        <small>#${Number(e.sequence) || 0}</small>
      </div>
      ${parent ? `<p class="ops-handoff-link">↳ in reply to #${Number(parent.sequence) || 0} (${escapeHtml(parent.actor)} · ${escapeHtml(parent.type)})</p>` : ""}
      <p>${escapeHtml(e.message)}</p>
      ${detailsGrid(e.details)}
    </article>`;
  }).join("");
  if (state.opsNearBottom) feed.scrollTop = feed.scrollHeight;
  $("#opsJumpLatest").classList.toggle("hidden", state.opsNearBottom);
}
async function loadOpsEvents(reset = false) {
  if (reset) state.opsCursor = 0;
  const data = await api(`/api/operations/events?after=${state.opsCursor}&limit=500`);
  if (reset) state.opsEvents = [];
  for (const event of data.events || []) {
    if (!state.opsEvents.some((e) => e.id === event.id)) state.opsEvents.push(event);
    state.opsCursor = Math.max(state.opsCursor, Number(event.sequence) || 0);
  }
  state.opsEvents.sort((a, b) => (Number(a.sequence) || 0) - (Number(b.sequence) || 0));
  renderOpsEvents();
}

// ---------------------------------------------------------------- chat
const CHAT_AGENT_LABELS = { team: "Agent Team", manager: "Manager AI", monitor: "Monitor AI", executor: "Executor AI" };
function chatAgentLabel(agent) {
  return CHAT_AGENT_LABELS[agent] || CHAT_AGENT_LABELS.manager;
}
// Which agent a message is addressed to: an @mention at the start
// wins ("@monitor ..."), otherwise the selector. The @mention is
// left in the text the user sees; the server strips it before the
// agent answers.
function addressedAgent(text) {
  const mention = String(text || "").match(/^\s*@(manager|monitor|executor|team|all|agents)(?:\s+|$)/i);
  if (mention) {
    const alias = mention[1].toLowerCase();
    return ["all", "agents"].includes(alias) ? "team" : alias;
  }
  if (/^\s*(?:hi|hey|hello)\s+(?:(?:to|there)\s+)?(?:all|every)\s+(?:the\s+)?agents\b/i.test(String(text || ""))) return "team";
  const selected = $("#chatAgent")?.value;
  return CHAT_AGENT_LABELS[selected] ? selected : "manager";
}
function appendMessage(role, text, agent = "manager", error = false, note = null) {
  const item = document.createElement("div");
  item.className = `chat-bubble ${role}${error ? " error" : ""}`;
  const label = role === "user" ? "You" : chatAgentLabel(agent);
  const strong = document.createElement("strong");
  strong.textContent = label;
  const paragraph = document.createElement("p");
  paragraph.textContent = text;
  item.append(strong, paragraph);
  if (note) {
    const diagnostic = document.createElement("small");
    diagnostic.className = "chat-diagnostic";
    diagnostic.textContent = note;
    item.append(diagnostic);
  }
  $("#chatMessages").append(item);
  $("#chatMessages").scrollTop = $("#chatMessages").scrollHeight;
}
// A chat reply is bounded: the server's AI call is capped at 25s
// but the Manager also gathers the workers' status first, so the
// whole round-trip can take longer. If it ever hangs, the input
// must come back — a stuck disabled input is what makes the chat
// box feel dead. While waiting the user sees a "thinking" bubble
// so the bot is visibly working, not silent.
// The team request can include two read-only worker assignments plus
// the Manager synthesis. Do not abandon a legitimate roundtable after
// the old 30-second browser timeout; a client abort cannot roll back
// server-side work and invites duplicate submissions.
const CHAT_TIMEOUT_MS = 120000;
function showThinking(agent = "manager") {
  const item = document.createElement("div");
  item.className = "chat-bubble assistant thinking";
  const strong = document.createElement("strong");
  strong.textContent = chatAgentLabel(agent);
  const paragraph = document.createElement("p");
  paragraph.textContent = "Thinking…";
  item.append(strong, paragraph);
  $("#chatMessages").append(item);
  $("#chatMessages").scrollTop = $("#chatMessages").scrollHeight;
  return item;
}
function renderChatThread() {
  const box = $("#chatMessages");
  if (!box) return;
  if (state.chatAgent === "team") {
    box.innerHTML = state.discussionMessages.length
      ? renderDiscussion(state.discussionMessages, { messageCount: state.discussionMessages.length })
      : '<div class="chat-hint"><p>The team room is ready. Address the whole team or choose a specific agent. The Manager, Monitor, and Executor take turns here when a roundtable starts or a new scan cycle completes.</p></div>';
    box.scrollTop = box.scrollHeight;
    return;
  }
  const thread = state.chatThreads[state.chatAgent] || [];
  box.innerHTML = "";
  if (!thread.length) {
    // No canned greeting: a neutral hint, not a message from the agent.
    const hint = document.createElement("div");
    hint.className = "chat-hint";
    const p = document.createElement("p");
    p.textContent = "No messages yet — ask anything. Every answer comes from the live model, grounded in the desk's real data.";
    hint.append(p);
    $("#chatMessages").append(hint);
    renderFollowupBanner();
    return;
  }
  for (const message of thread) {
    appendMessage(message.role, message.content || "", message.agent || state.chatAgent);
  }
  renderFollowupBanner();
}
async function sendChat(message) {
  const text = String(message || "").trim();
  if (!text || state.chatBusy) return;
  const agent = addressedAgent(text);
  const teamMode = agent === "team";
  if (agent !== state.chatAgent) {
    state.chatAgent = agent;
    const select = $("#chatAgent");
    if (select) select.value = agent;
  }
  if (!teamMode) {
    state.chatThreads[agent].push({ role: "user", content: text, agent });
    $("#chatMessages .chat-hint")?.remove();
    appendMessage("user", text, agent);
  }
  state.chatBusy = true;
  $("#chatInput").disabled = true;
  const thinking = showThinking(agent);
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), CHAT_TIMEOUT_MS);
  try {
    const response = await api("/api/chat", { method: "POST", body: JSON.stringify({ message: text, agent }), signal: controller.signal });
    thinking.remove();
    if (teamMode) {
      // User + Manager opening messages are written by the server to
      // OperationsRoom before the three workers take their turns.
      await loadDiscussion();
      if (response.aiAnswered === false) {
        const aiErrorLabels = {
          no_ai_binding: "Diagnosis: the AI service is not connected on the server.",
          timeout: "Diagnosis: the model did not answer within 25 seconds.",
          empty_response: "Diagnosis: the model returned an empty response.",
          error: "Diagnosis: the model call failed."
        };
        appendMessage("assistant", response.answer || "No Manager reply was generated.", "manager", true, aiErrorLabels[response.aiError] || null);
      } else if (response.refusedIntent) {
        await loadDiscussion();
      } else if (response.teamDiscussionStarted) {
        showToast("Agent roundtable started. Monitor, Executor, and Manager will take turns in this chat.");
      }
    } else {
      const replyAgent = CHAT_AGENT_LABELS[response.agent] ? response.agent : agent;
      const replyText = response.answer || "No response text returned.";
      if (response.aiAnswered === false) {
        const aiErrorLabels = {
          no_ai_binding: "Diagnosis: the AI service is not connected on the server.",
          timeout: "Diagnosis: the model did not answer within 25 seconds.",
          empty_response: "Diagnosis: the model returned an empty response.",
          error: "Diagnosis: the model call failed."
        };
        appendMessage("assistant", replyText, replyAgent, true, aiErrorLabels[response.aiError] || null);
      } else {
        state.chatThreads[replyAgent].push({ role: "assistant", content: replyText, agent: replyAgent });
        if (replyAgent !== state.chatAgent) {
          state.chatAgent = replyAgent;
          const select = $("#chatAgent");
          if (select) select.value = replyAgent;
          renderChatThread();
        } else {
          appendMessage("assistant", replyText, replyAgent);
        }
      }
    }
    recordAccountActivity("discussion_posted", {});
    await loadOpsEvents();
    await refreshStatus();
    await loadManagerMessages();
  } catch (error) {
    thinking.remove();
    const message = error?.name === "AbortError"
      ? "That reply took too long. The team may still be processing your request on the server. Refresh the Agent Team thread before resending so you do not accidentally duplicate the assignment."
      : error.message;
    appendMessage("assistant", message, teamMode ? "manager" : agent, true);
  } finally {
    clearTimeout(timeoutId);
    state.chatBusy = false;
    $("#chatInput").disabled = false;
    $("#chatInput").focus();
  }
}

// ---------------------------------------------------------------- help chat (POST /api/help)
// The separate user↔Manager help chat (owner direction 2026-12-02):
// basic help and general guidance, in its own popup and its own
// thread. No task assignment, no worker direction, no plans — the
// server keeps its own helpHistory. Mirrors sendChat: a thinking
// bubble while waiting, the model-unavailable notice shown
// distinctly when the model itself cannot answer, and the input
// always comes back.
function appendHelpMessage(role, text, error = false, note = null) {
  const item = document.createElement("div");
  item.className = `chat-bubble ${role}${error ? " error" : ""}`;
  const label = role === "user" ? "You" : "Manager AI";
  const strong = document.createElement("strong");
  strong.textContent = label;
  const paragraph = document.createElement("p");
  paragraph.textContent = text;
  item.append(strong, paragraph);
  if (note) {
    const diagnostic = document.createElement("small");
    diagnostic.className = "chat-diagnostic";
    diagnostic.textContent = note;
    item.append(diagnostic);
  }
  $("#helpMessages").append(item);
  $("#helpMessages").scrollTop = $("#helpMessages").scrollHeight;
}
async function sendHelp(message) {
  const text = String(message || "").trim();
  if (!text || state.helpBusy) return;
  state.helpThread.push({ role: "user", content: text });
  $("#helpMessages .chat-hint")?.remove();
  appendHelpMessage("user", text);
  state.helpBusy = true;
  $("#helpInput").disabled = true;
  const thinking = document.createElement("div");
  thinking.className = "chat-bubble assistant thinking";
  const strong = document.createElement("strong");
  strong.textContent = "Manager AI";
  const paragraph = document.createElement("p");
  paragraph.textContent = "Thinking…";
  thinking.append(strong, paragraph);
  $("#helpMessages").append(thinking);
  $("#helpMessages").scrollTop = $("#helpMessages").scrollHeight;
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), CHAT_TIMEOUT_MS);
  try {
    const response = await api("/api/help", { method: "POST", body: JSON.stringify({ message: text }), signal: controller.signal });
    thinking.remove();
    const replyText = response.answer || "No response text returned.";
    if (response.aiAnswered === false) {
      const aiErrorLabels = {
        no_ai_binding: "Diagnosis: the AI service is not connected on the server.",
        timeout: "Diagnosis: the model did not answer within 25 seconds.",
        empty_response: "Diagnosis: the model returned an empty response.",
        error: "Diagnosis: the model call failed."
      };
      appendHelpMessage("assistant", replyText, true, aiErrorLabels[response.aiError] || null);
    } else {
      state.helpThread.push({ role: "assistant", content: replyText });
      appendHelpMessage("assistant", replyText);
    }
  } catch (error) {
    thinking.remove();
    const message = error?.name === "AbortError"
      ? "The team is taking longer than expected. Your request may still be processing on the server. Refresh the Agent Team thread before resending so you do not accidentally duplicate the assignment."
      : error.message;
    appendHelpMessage("assistant", message, true);
  } finally {
    clearTimeout(timeoutId);
    state.helpBusy = false;
    $("#helpInput").disabled = false;
    $("#helpInput").focus();
  }
}

// ---------------------------------------------------------------- status
async function refreshStatus() {
  const data = await api("/api/status");
  state.snapshot = data.monitor;
  state.executor = data.executor;
  state.policy = data.policy;
  state.manager = data.manager;
  renderMcpConnector();
  state.lastStatusAt = new Date().toISOString();
  if (data.monitor?.status === "connected") state.lastSuccessfulScanAt = data.monitor.lastRefreshAt || data.monitor.updatedAt || state.lastSuccessfulScanAt;

  if (!state.historyHydrated) {
    // One thread per agent, hydrated once from /api/status. A thread
    // that already has live messages is never clobbered by a late
    // hydrate.
    const hydrate = (agent, history) => {
      if (!Array.isArray(history) || !history.length) return;
      if (state.chatThreads[agent].length) return;
      state.chatThreads[agent] = history.map((message) => ({
        role: message.role === "assistant" ? "assistant" : "user",
        content: message.content || "",
        agent
      }));
    };
    hydrate("manager", data.manager?.history);
    hydrate("monitor", data.monitor?.chatHistory);
    hydrate("executor", data.executor?.chatHistory);
    state.historyHydrated = true;
    renderChatThread();
  }
  const monitor = data.monitor || {};
  const executor = data.executor || {};
  renderPolicy(data.policy);
  renderMode();
  renderTuning();
  renderMcpConnector();
  renderAutoKey().catch(() => {});
  renderHeartbeat(monitor);
  $("#monitorMetric").textContent = String(monitor.status || "UNKNOWN").toUpperCase();
  $("#monitorSub").textContent = monitor.lastError || (monitor.lastRefreshAt ? `Refreshed ${new Date(monitor.lastRefreshAt).toLocaleTimeString()}` : "Scanner adapter not configured");
  $("#blockMetric").textContent = monitor.latestBlock ? fmtInt(monitor.latestBlock) : "—";
  $("#indexSub").textContent = monitor.indexedBlock ? `Indexed through ${fmtInt(monitor.indexedBlock)}` : "Index checkpoint unavailable";
  const candidates = Array.isArray(monitor.candidates) ? monitor.candidates : [];
  $("#candidateMetric").textContent = String(candidates.length);
  $("#candidateSub").textContent = candidates.length ? "Returned by connected monitor adapter" : "No candidate records returned";
  $("#executorMetric").textContent = String(executor.mode || executor.status || "—").toUpperCase();
  const executorReady = executor.liveExecutionEnabled === true && !executor.lastError;
  $("#executorSub").textContent = executor.lastError || (executor.pendingProposal ? "Proposal awaiting operator review" : executorReady ? "Ready — screening opportunities; wallet signature required for every transaction" : "No pending transaction proposal");
  setChip("#monitorStatus", String(monitor.status || "UNKNOWN").toUpperCase(), monitor.status === "connected" ? "success" : monitor.status === "error" ? "error" : "neutral");
  setChip("#executorStatus", executor.status === "awaiting_approval" ? "AWAITING APPROVAL" : executor.status === "error" ? "ERROR" : executorReady ? "READY" : String(executor.status || "—").toUpperCase(), executor.status === "awaiting_approval" ? "warning" : executor.status === "error" ? "error" : executorReady ? "success" : "neutral");
  setChip("#managerStatus", String(data.manager?.status || "READY").toUpperCase(), "success");
  // Agent last-activity lines.
  $("#monitorLastActivity").textContent = `Last activity: ${monitor.lastRefreshAt ? timeAgo(monitor.lastRefreshAt) : "—"}`;
  $("#monitorLastError").textContent = monitor.lastError ? `Error: ${monitor.lastError}` : "";
  $("#executorLastActivity").textContent = `Last activity: ${executor.pendingProposal ? `proposal ${shortHash(executor.pendingProposal.id)}` : executor.lastExecution ? `last tx ${shortHash(executor.lastExecution.transactionHash || "")}` : "—"}`;
  $("#executorLastError").textContent = executor.lastError ? `Error: ${executor.lastError}` : "";
  $("#managerLastActivity").textContent = `Last activity: ${Array.isArray(data.manager?.history) && data.manager.history.length ? "chat history loaded" : "—"}`;
  // Topbar network pill: live, never a static green dot.
  const netPill = $("#networkPill");
  if (monitor.status === "connected") {
    netPill.className = "network-pill pill-live";
    $("#networkPillText").textContent = `BASE MAINNET · 8453 · BLOCK ${fmtInt(monitor.latestBlock)}`;
  } else if (monitor.status === "error") {
    netPill.className = "network-pill pill-error";
    $("#networkPillText").textContent = "BASE MAINNET · 8453 · MONITOR ERROR";
  } else {
    netPill.className = "network-pill pill-unknown";
    $("#networkPillText").textContent = "BASE MAINNET · 8453 · NOT CONNECTED";
  }
  // Server-reported operator balance on the proposal, if present.
  const srvBal = executor.pendingProposal?.operatorBalanceEth;
  $("#walletServerBalance").textContent = srvBal != null ? fmtEth(srvBal, 5) : "—";
  renderCandidates(monitor);
  renderStrategyTables(monitor);
  renderApproval();
  renderWallet();
  renderTxHistory();
  renderJourney();
  renderStrategyDesk();
  maybeProposalAlert(getVisibleProposal(executor));
  const railDot = (id, text, dotClass) => {
    const el = $(id);
    if (!el) return;
    const b = el.querySelector("b");
    if (b) b.textContent = text;
    const dot = el.querySelector(".dot");
    if (dot) dot.className = `dot ${dotClass}`;
  };
  railDot("#railMonitorLink", String(monitor.status || "—").toUpperCase(), monitor.status === "connected" ? "dot-green" : monitor.status === "error" ? "dot-red" : "dot-grey");
  railDot("#railExecutorLink", String(executor.mode || executor.status || "—").toUpperCase(), executor.pendingProposal ? "dot-amber" : "dot-green");
  railDot("#railManagerLink", String(data.manager?.status || "READY").toUpperCase(), "dot-green");
  syncScanFromStatus(monitor);
  $("#lastUpdated").textContent = `UI updated ${new Date().toLocaleTimeString()}`;
}

// 1 s ticker: countdowns + relative ages, without a server round-trip.
function tickClock() {
  const now = Date.now();
  $$("[data-countdown-to]").forEach((el) => {
    const to = Number(el.dataset.countdownTo);
    if (!Number.isFinite(to)) { el.textContent = "Expires —"; return; }
    const s = Math.max(0, Math.floor((to - now) / 1000));
    if (s <= 0) {
      el.textContent = "EXPIRED";
      el.classList.add("expired");
      renderApproval(); // flips the card to EXPIRED without a refresh
      return;
    }
    const mm = String(Math.floor(s / 60)).padStart(2, "0");
    const ss = String(s % 60).padStart(2, "0");
    el.textContent = `Expires in ${mm}:${ss}`;
    el.classList.toggle("urgent", s <= 15);
  });
  $$(".js-age").forEach((el) => { el.textContent = timeAgo(el.dataset.ts); });
}

// ---------------------------------------------------------------- wiring
// Attach the account/network listeners to a provider (injected wallet
// or WalletConnect). Guarded so the same provider is never wired twice.
function attachProviderListeners(provider) {
  if (!provider || provider.__flashloanListeners) return;
  provider.__flashloanListeners = true;
  provider.on?.("accountsChanged", async (accounts) => {
    const next = accounts?.[0] || null;
    if (next === wallet.account) return;
    // The session belongs to the old address: a new address must sign
    // in again. Drop the session and show the login screen.
    wallet.account = next;
    account.address = null;
    account.sessionToken = null;
    account.data = null;
  state.mcpCredential = null;
  state.mcpTokenOnce = "";
  state.mcpCredentialBusy = false;
  const mcpTokenField = $("#mcpTokenOutput");
  if (mcpTokenField) {
    mcpTokenField.value = "";
    mcpTokenField.type = "password";
  }
  const mcpRevealButton = $("#mcpRevealTokenButton");
  if (mcpRevealButton) mcpRevealButton.textContent = "Show token";
    loginState.acceptance = null;
    await fetchWalletBalance();
    invalidateApproval("Wallet account changed — sign in again with the new account.");
    updateWalletStatus();
    if (next) await checkEntryAcceptance();
    renderWallet();
    showLoginScreen();
  });
  provider.on?.("chainChanged", async (chainId) => {
    wallet.chainId = String(chainId);
    await fetchWalletBalance();
    invalidateApproval("Wallet network changed — approval invalidated. Re-verifying…");
    updateWalletStatus();
  });
}

function initWalletListeners() {
  if (!window.ethereum) { wallet.status = "no-wallet"; return; }
  attachProviderListeners(window.ethereum);
}


$("#mcpGenerateButton")?.addEventListener("click", generateMcpCredential);
$("#mcpRevokeButton")?.addEventListener("click", revokeMcpCredential);
$("#mcpCopyEndpointButton")?.addEventListener("click", () => copyMcpValue($("#mcpEndpoint")?.value, "MCP server URL"));
$("#mcpCopyTokenButton")?.addEventListener("click", () => copyMcpValue(state.mcpTokenOnce, "MCP bearer token"));
$("#mcpRevealTokenButton")?.addEventListener("click", (event) => {
  const field = $("#mcpTokenOutput");
  if (!field || !state.mcpTokenOnce) return;
  const currentlyVisible = field.type === "text";
  field.type = currentlyVisible ? "password" : "text";
  event.currentTarget.textContent = currentlyVisible ? "Show token" : "Hide token";
});

$("#refreshButton").addEventListener("click", async (e) => {
  await withBusy("refresh", e.currentTarget, async () => {
    try {
      await api("/api/monitor/refresh", { method: "POST", body: "{}" });
      await refreshStatus();
      showToast("Monitor refresh request completed.");
    } catch (error) {
      showToast(error.message);
      await refreshStatus().catch(() => {});
    }
  });
});
$("#chatForm").addEventListener("submit", (event) => {
  event.preventDefault();
  const input = $("#chatInput");
  const message = input.value;
  input.value = "";
  sendChat(message);
});
// Help chat form: the separate user↔Manager help thread.
$("#helpForm").addEventListener("submit", (event) => {
  event.preventDefault();
  const input = $("#helpInput");
  const message = input.value;
  input.value = "";
  sendHelp(message);
});
// Community chat form: post to the public thread, then the
// Manager's reply lands on the next 5 s poll.
$("#communityForm")?.addEventListener("submit", async (event) => {
  event.preventDefault();
  if (state.communityPromptBusy) return;
  const input = $("#communityInput");
  const status = $("#communityStatus");
  const button = event.currentTarget.querySelector("button");
  const message = String(input.value || "").trim();
  if (!message) return;
  state.communityPromptBusy = true;
  input.disabled = true;
  if (button) button.disabled = true;
  try {
    const response = await api("/api/community/message", {
      method: "POST",
      body: JSON.stringify({ message })
    });
    if (response.message) {
      state.communityMessages = [...state.communityMessages, response.message];
      renderCommunityPanel();
    }
    input.value = "";
    if (status) status.textContent = "Posted — the Manager will answer in the thread shortly.";
    await loadCommunity();
  } catch (error) {
    if (status) status.textContent = `Could not post: ${error.message || "request failed"}`;
  } finally {
    state.communityPromptBusy = false;
    input.disabled = false;
    if (button) button.disabled = false;
  }
});
$("#chatAgent")?.addEventListener("change", (event) => {
  const agent = event.currentTarget.value;
  if (!CHAT_AGENT_LABELS[agent]) return;
  state.chatAgent = agent;
  renderChatThread();
});
document.querySelectorAll("[data-prompt]").forEach((button) => button.addEventListener("click", () => sendChat(button.dataset.prompt)));
// Workers' discussion quick prompts: fill the compose box and send.
document.querySelectorAll("[data-discussion-prompt]").forEach((button) => button.addEventListener("click", () => {
  const input = $("#discussionInput");
  if (!input) return;
  input.value = button.dataset.discussionPrompt;
  input.focus();
  $("#discussionForm")?.requestSubmit();
}));
$("#walletConnect").addEventListener("click", connectWallet);
$("#loginConnectButton").addEventListener("click", (e) => withBusy("login-connect", e.currentTarget, connectWallet));
$("#loginSignInButton").addEventListener("click", (e) => withBusy("login-signin", e.currentTarget, signIn));
$("#loginTermsCheck").addEventListener("change", renderLoginScreen);
$("#loginPrivacyCheck").addEventListener("change", renderLoginScreen);
$("#walletSwitch").addEventListener("click", (e) => withBusy("switch", e.currentTarget, switchToBase));
$("#walletDisconnect").addEventListener("click", disconnectWallet);
$("#accountSignOut").addEventListener("click", disconnectWallet);
$("#accountDelete").addEventListener("click", () => {
  $("#accountDeleteConfirm").classList.remove("hidden");
  $("#accountDeleteError").textContent = "";
  $("#accountDeletePhrase").value = "";
  $("#accountDeleteGo").disabled = true;
  $("#accountDeletePhrase").focus();
});
$("#accountDeleteCancel").addEventListener("click", () => {
  $("#accountDeleteConfirm").classList.add("hidden");
  $("#accountDeletePhrase").value = "";
  $("#accountDeleteError").textContent = "";
});
$("#accountDeletePhrase").addEventListener("input", (e) => {
  $("#accountDeleteGo").disabled = e.target.value !== DELETE_ACCOUNT_PHRASE;
});
$("#accountDeleteGo").addEventListener("click", () => deleteAccount());
$("#walletRefresh").addEventListener("click", async (e) => {
  await withBusy("wallet-refresh", e.currentTarget, async () => {
    await fetchWalletBalance();
    wallet.chainId = await getProvider().request({ method: "eth_chainId" }).catch(() => wallet.chainId);
    updateWalletStatus();
  });
});
document.addEventListener("click", (e) => {
  const copyBtn = e.target.closest("[data-copy]");
  if (copyBtn) {
    navigator.clipboard?.writeText(copyBtn.dataset.copy).then(() => showToast("Copied.")).catch(() => showToast("Copy failed."));
  }
});
$("#drawerClose").addEventListener("click", () => $("#candidateDrawer").classList.add("hidden"));
$("#modeSwitchButton").addEventListener("click", () => {
  setTab("settings");
  $("#modePanel").classList.toggle("hidden");
  $("#modePanelError").textContent = "";
});
$("#modePanelClose").addEventListener("click", () => $("#modePanel").classList.add("hidden"));
$("#enableAutoButton").addEventListener("click", (e) => withBusy("enable-auto", e.currentTarget, () => setMode("auto")));
$("#switchManualButton").addEventListener("click", (e) => withBusy("switch-manual", e.currentTarget, () => setMode("manual")));
$("#killAutoButton").addEventListener("click", (e) => withBusy("kill-auto", e.currentTarget, disableAuto));
$("#window1hButton").addEventListener("click", (e) => withBusy("window-1h", e.currentTarget, () => startAutoWindow(3600000)));
$("#window4hButton").addEventListener("click", (e) => withBusy("window-4h", e.currentTarget, () => startAutoWindow(14400000)));
$("#windowCancelButton").addEventListener("click", (e) => withBusy("window-cancel", e.currentTarget, cancelAutoWindow));
$("#submitAutoKeyButton").addEventListener("click", (e) => withBusy("submit-auto-key", e.currentTarget, submitAutoKey));
$("#removeAutoKeyButton").addEventListener("click", (e) => withBusy("remove-auto-key", e.currentTarget, removeAutoKey));
$("#resetTuningButton").addEventListener("click", (e) => withBusy("reset-tuning", e.currentTarget, resetTuning));
$("#opsRefresh").addEventListener("click", (e) => withBusy("ops-refresh", e.currentTarget, () => loadOpsEvents(true)));
$("#opsActorFilter").addEventListener("change", (e) => { state.opsActor = e.target.value; renderOpsEvents(); });
$("#opsTypeFilter").addEventListener("change", (e) => { state.opsType = e.target.value; renderOpsEvents(); });
$("#opsSearch").addEventListener("input", (e) => { state.opsSearch = e.target.value; renderOpsEvents(); });
$("#opsErrorsOnly").addEventListener("change", (e) => { state.opsErrorsOnly = e.target.checked; renderOpsEvents(); });
$("#opsClearFilters").addEventListener("click", () => {
  state.opsActor = "all"; state.opsType = "all"; state.opsSearch = ""; state.opsErrorsOnly = false;
  $("#opsActorFilter").value = "all"; $("#opsTypeFilter").value = "all"; $("#opsSearch").value = ""; $("#opsErrorsOnly").checked = false;
  renderOpsEvents();
});
$("#opsFeed").addEventListener("scroll", (e) => {
  const feed = e.currentTarget;
  state.opsNearBottom = feed.scrollHeight - feed.scrollTop - feed.clientHeight < 80;
  $("#opsJumpLatest").classList.toggle("hidden", state.opsNearBottom);
});
$("#opsJumpLatest").addEventListener("click", () => {
  const feed = $("#opsFeed");
  feed.scrollTop = feed.scrollHeight;
  state.opsNearBottom = true;
  $("#opsJumpLatest").classList.add("hidden");
});

// Auto-refresh on the user's chosen cadence (default 5 s); Ops feed and the
// workers' discussion thread poll on the same tick.
restartPolling();
setInterval(tickClock, 1000);

$("#rerunScanButton").addEventListener("click", (e) => withBusy("rerun-scan", e.currentTarget, () => requestScan(e.currentTarget)));
$("#rerunScanButtonAgent").addEventListener("click", (e) => withBusy("rerun-scan-agent", e.currentTarget, () => requestScan(e.currentTarget)));
$("#deskRefreshButton").addEventListener("click", (e) => withBusy("desk-refresh", e.currentTarget, async () => {
  await refreshStatus();
  await loadStrategies();
  await loadDirector();
  await loadTasks();
  showToast("Strategy desk refreshed.");
}));
// Task cancel (operator only — the route is operator-gated too).
// Delegated: task rows are re-rendered on every refresh.
$("#tasksBody")?.addEventListener("click", async (e) => {
  const button = e.target.closest?.(".task-cancel");
  if (!button) return;
  const taskId = button.dataset.taskId;
  if (!taskId) return;
  button.disabled = true;
  try {
    await api(`/api/manager/tasks/${encodeURIComponent(taskId)}/cancel`, { method: "POST" });
    await loadTasks();
    showToast("Task cancelled.");
  } catch (error) {
    showToast(`Could not cancel the task: ${error?.message || "unknown error"}`);
    button.disabled = false;
  }
});
// Emergency pause reuses the existing AUTO kill switch — the only
// pause endpoint that exists. It stops AUTO execution; discovery
// keeps running and manual wallet-sign approval is unaffected.
$("#deskEmergencyPause").addEventListener("click", (e) => withBusy("desk-kill-auto", e.currentTarget, disableAuto));
$("#deskReviewProposals").addEventListener("click", () => {
  goToPanel("approvalPanel", "liquidations");
});

// ---------------------------------------------------------------- settings wiring
function syncSettingsForm() {
  const st = state.settings;
  $("#settingDensity").value = st.density;
  $("#settingAccent").value = st.accent;
  $("#settingPoll").value = String(st.pollMs);
  $("#settingThreshold").value = String(st.thresholdUsd);
  $("#settingAlert").checked = st.alerts;
  $("#settingShowDiscussion").checked = st.showDiscussion;
  $("#settingShowOps").checked = st.showOps;
  $("#settingMotion").checked = st.reduceMotion;
}
$("#settingsToggle").addEventListener("click", () => setTab("settings"));
$("#settingsClose").addEventListener("click", () => setTab("team"));
$("#settingDensity").addEventListener("change", (e) => { state.settings.density = e.target.value; saveSettings(); applySettings(); });
$("#settingAccent").addEventListener("change", (e) => { state.settings.accent = e.target.value; saveSettings(); applySettings(); });
$("#settingPoll").addEventListener("change", (e) => { state.settings.pollMs = Number(e.target.value) || 0; saveSettings(); applySettings(); });
$("#settingThreshold").addEventListener("input", (e) => { state.settings.thresholdUsd = Math.max(0, Number(e.target.value) || 0); saveSettings(); renderCandidates(state.snapshot); });
$("#settingAlert").addEventListener("change", (e) => { state.settings.alerts = e.target.checked; saveSettings(); });
$("#settingShowDiscussion").addEventListener("change", (e) => { state.settings.showDiscussion = e.target.checked; saveSettings(); applySettings(); });
$("#settingShowOps").addEventListener("change", (e) => { state.settings.showOps = e.target.checked; saveSettings(); applySettings(); });
$("#settingMotion").addEventListener("change", (e) => { state.settings.reduceMotion = e.target.checked; saveSettings(); applySettings(); });
$("#settingsReset").addEventListener("click", () => {
  state.settings = { ...DEFAULT_SETTINGS };
  saveSettings();
  syncSettingsForm();
  applySettings();
  showToast("Deck settings reset to defaults.");
});
$("#proposalAlertGo").addEventListener("click", () => {
  $("#proposalAlert").classList.add("hidden");
  goToPanel("approvalPanel", "liquidations");
});
$("#proposalAlertDismiss").addEventListener("click", () => $("#proposalAlert").classList.add("hidden"));

// ---------------------------------------------------------------- discussion controls
function setDiscussionFilter(filter, button) {
  state.discussionFilter = filter;
  ["discFilterAll", "discFilterMonitor", "discFilterExecutor"].forEach((id) => $("#" + id).classList.remove("active"));
  if (button) button.classList.add("active");
  renderDiscussionPanel();
}
$("#discFilterAll").addEventListener("click", (e) => setDiscussionFilter("all", e.currentTarget));
$("#discFilterMonitor").addEventListener("click", (e) => setDiscussionFilter("monitor", e.currentTarget));
$("#discFilterExecutor").addEventListener("click", (e) => setDiscussionFilter("executor", e.currentTarget));
$("#discPause").addEventListener("click", (e) => {
  state.discussionPaused = !state.discussionPaused;
  e.currentTarget.textContent = state.discussionPaused ? "Resume thread" : "Pause thread";
  e.currentTarget.setAttribute("aria-pressed", String(state.discussionPaused));
  if (!state.discussionPaused) loadDiscussion().catch(() => {});
});
$("#discLatest").addEventListener("click", () => {
  const box = $("#discussionMessages");
  if (box) box.scrollTop = box.scrollHeight;
});

$("#discussionForm").addEventListener("submit", async (event) => {
  event.preventDefault();
  if (state.discussionPromptBusy) return;

  const input = $("#discussionInput");
  const status = $("#discussionPromptStatus");
  const button = event.currentTarget.querySelector("button");
  const message = String(input.value || "").trim();
  if (!message) return;

  state.discussionPromptBusy = true;
  input.disabled = true;
  button.disabled = true;
  if (status) status.textContent = "Monitor is reviewing the current snapshot…";

  try {
    const response = await api("/api/discussion/message", {
      method: "POST",
      body: JSON.stringify({ message })
    });

    const incoming = Array.isArray(response.messages) ? response.messages : [];
    state.discussionMessages = mergeDiscussionMessages(
      state.discussionMessages,
      incoming
    );
    state.discussionAvailable = true;
    renderDiscussionPanel();
    input.value = "";

    if (status) {
      if (response.started) {
        // The exchange runs in the background: the workers' replies
        // land in the thread on the next poll.
        status.textContent = "Discussion started — Monitor and Executor will reply in the thread as they finish.";
      } else {
        // Count only worker replies, never the user's own message:
        // claiming "completed" when nobody answered hid the silence.
        const workerReplies = incoming.filter((m) => m.agent === "monitor" || m.agent === "executor").length;
        status.textContent = workerReplies > 0
          ? "Monitor and Executor completed their bounded discussion. No execution action was taken."
          : "The workers did not answer — the model was too slow or unavailable. Try again in a moment.";
      }
    }
  } catch (error) {
    if (status) status.textContent = `Prompt failed: ${error.message}`;
  } finally {
    state.discussionPromptBusy = false;
    input.disabled = false;
    button.disabled = false;
    input.focus();
  }
});

// ---------------------------------------------------------------- journey step navigation
document.querySelectorAll("#journeySteps .journey-step").forEach((step) => {
  step.addEventListener("click", () => {
    goToPanel(step.dataset.target, step.dataset.tab);
  });
});

// Boot: the desk stays hidden behind the wallet login screen. No desk
// data is fetched until a wallet signs in and holds a session.
(async () => {
  state.settings = loadSettings();
  syncSettingsForm();
  applySettings();
  organizeWorkspace();
  initTabs();
  initChatPopup();
  initHelpPopup();
  initVideos();
  initWalletListeners();
  renderWallet();
  renderAccount();
  renderMode();
  renderDiscussionPanel();
  renderCommunityPanel();
  renderScanState();
  showLoginScreen();
})();
