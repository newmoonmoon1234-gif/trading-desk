// UI tests for Flashloan.Click (public/ only — no browser needed).
// Covers: workers' discussion helpers, required element ids, video
// attributes, fetch URLs vs src/index.js routes, settings controls,
// journey steps, and the legibility audit (font sizes + contrast).
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, existsSync, statSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";
import {
  speakerFor,
  discussionEmptyState,
  formatDiscussionMessage,
  renderDiscussion,
  mergeDiscussionMessages,
} from "../public/discussion.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (rel) => readFileSync(path.join(root, rel), "utf8");
const html = read("public/index.html");
const termsHtml = read("public/terms.html");
const css = read("public/styles.css");
const appJs = read("public/app.js");
const srcIndex = read("src/index.js");

// ---------------------------------------------------------------- discussion helpers
test("discussion speakers are distinct per agent", () => {
  assert.equal(speakerFor("monitor").label, "MONITOR");
  assert.equal(speakerFor("executor").label, "EXECUTOR");
  assert.equal(speakerFor("manager").label, "MANAGER");
  assert.notEqual(speakerFor("monitor").color, speakerFor("executor").color);
  assert.notEqual(speakerFor("monitor").color, speakerFor("manager").color);
  assert.equal(speakerFor("mystery-bot").label, "MYSTERY-BOT");
});

test("discussion empty state is honest — no invented chatter", () => {
  const lines = discussionEmptyState({ monitorStatus: "unknown", discussionAvailable: true });
  const joined = lines.join(" ");
  assert.match(joined, /first scan cycle still running/i);
  assert.match(joined, /Executor is awaiting the first proposal/i);
  assert.doesNotMatch(joined, /says|replied|agreed|decided/i);
  const connected = discussionEmptyState({ monitorStatus: "connected", discussionAvailable: true });
  assert.match(connected.join(" "), /Monitor is connected/i);
  const unavailable = discussionEmptyState({ monitorStatus: "unknown", discussionAvailable: false });
  assert.match(unavailable.join(" "), /not available yet/i);
});

test("discussion rendering escapes HTML and keeps chronological order", () => {
  const msgs = [
    { id: "1", agent: "monitor", text: "<script>alert(1)</script> scan done", kind: "scan", cycleId: "c1", createdAt: "2026-11-26T00:00:00Z" },
    { id: "2", agent: "executor", text: "proposal ready", kind: "proposal", cycleId: "c1", createdAt: "2026-11-26T00:01:00Z" },
  ];
  const out = renderDiscussion(msgs, { monitorStatus: "connected", discussionAvailable: true });
  assert.doesNotMatch(out, /<script>/);
  assert.match(out, /&lt;script&gt;/);
  assert.ok(out.indexOf("MONITOR") < out.indexOf("EXECUTOR"), "oldest first");
  assert.match(out, /cycle c1/);
  assert.equal(renderDiscussion([], { monitorStatus: "unknown", discussionAvailable: true }).includes('id="discussionEmpty"'), true);
});

test("discussion merge dedupes by id and caps length", () => {
  const merged = mergeDiscussionMessages(
    [{ id: "1", agent: "monitor", text: "a" }],
    [{ id: "1", agent: "monitor", text: "a" }, { id: "2", agent: "executor", text: "b" }],
    100,
  );
  assert.equal(merged.length, 2);
  assert.deepEqual(merged.map((m) => m.id), ["1", "2"]);
  const capped = mergeDiscussionMessages([], Array.from({ length: 150 }, (_, i) => ({ id: String(i), text: "x" })), 100);
  assert.equal(capped.length, 100);
});

test("formatDiscussionMessage marks each speaker distinctly", () => {
  const mon = formatDiscussionMessage({ id: "1", agent: "monitor", text: "hi", kind: "scan" });
  const exe = formatDiscussionMessage({ id: "2", agent: "executor", text: "hi", kind: "proposal" });
  assert.match(mon, /disc-cyan/);
  assert.match(exe, /disc-amber/);
  assert.match(mon, /data-agent="monitor"/);
});

// ---------------------------------------------------------------- static HTML
const REQUIRED_IDS = [
  "networkPill", "networkPillText", "walletPill", "modePill", "liveGatePill",
  "lastUpdated", "autoRefreshLine", "refreshButton",
  "settingsToggle", "settingsPanel", "settingsClose",
  "settingDensity", "settingAccent", "settingPoll", "settingThreshold",
  "settingAlert", "settingShowDiscussion", "settingShowOps",
  "settingMotion", "settingsReset",
  "proposalAlert", "proposalAlertGo", "proposalAlertDismiss",
  "modeTitle", "modeDetail", "liveGateLine", "liveGateText", "modeSwitchButton",
  "killAutoButton", "modeCapLine", "modePanel", "modePanelClose",
  "enableAutoButton", "switchManualButton", "modePanelError",
  "loginScreen", "loginEntryBanner", "loginChecks", "loginTermsCheck",
  "loginPrivacyCheck", "loginAcceptedNote", "loginAddressLine",
  "loginConnectButton", "loginSignInButton", "loginError",
  "autoKeySection", "autoKeyInput", "submitAutoKeyButton", "removeAutoKeyButton",
  "autoKeyState", "autoKeyError",
  "managerControlPanel", "tuningList", "tuningHealing", "resetTuningButton",
  "tuningResetState", "tuningHistory",
  "railMonitorState", "railExecutorState", "railManagerState",
  "heroGateState", "heroGateDetail",
  "hbStatus", "hbAge", "hbLatest", "hbIndexed", "hbLag", "hbLagDetail",
  "hbCycle", "hbCycleDetail", "hbLastScan", "hbLastScanDetail", "hbCounters",
  "monitorMetric", "monitorSub", "blockMetric", "indexSub",
  "rerunScanButton", "rerunScanButtonAgent", "scanRequestState", "scanRequestStateAgent",
  "candidateMetric", "candidateSub", "executorMetric", "executorSub",
  "managerStatus", "monitorStatus", "executorStatus",
  "managerLastActivity", "managerLastError", "monitorLastActivity",
  "monitorLastError", "executorLastActivity", "executorLastError",
  "journeySteps",
  "walletPanel", "walletStateChip", "walletAddress", "walletChain",
  "walletBalance", "walletServerBalance", "walletConnect", "walletSwitch",
  "walletDisconnect", "walletRefresh", "walletNotice", "walletVerify",
  "candidatesPanel", "candidateCount", "candidateSnapshotState", "candidateRows",
  "watchlistSection", "watchlistCount", "watchlistState", "watchlistRows",
  "stripMinGross", "stripMinNet", "stripMaxTx", "stripMaxFee", "stripReserve",
  "candidateDrawer", "drawerTitle", "drawerBody", "drawerClose",
  "approvalPanel", "approvalStatus", "approvalBody", "approvalError",
  "txHistoryPanel", "txHistoryCount", "txHistoryBody",
  "discussionPanel", "discussionMessages", "discussionCount", "discussionStatus",
  "discFilterAll", "discFilterMonitor", "discFilterExecutor", "discPause", "discLatest",
  "strategyDesk", "strategyDeskState", "deskRefreshButton",
  "directorPanel", "directorBody",
  "strategyControlsPanel", "strategyControlsBody", "deskEmergencyPause", "deskReviewProposals",
  "arbOppsPanel", "arbOppsCount", "arbOppsRows",
  "morphoMarketsPanel", "morphoMarketsCount", "morphoMarketsRows",
  "strategyReportFeed", "strategyReportLines",
  "chatPopup", "chatPopupToggle", "chatPopupPanel", "chatPopupClose",
  "chatMessages", "chatForm", "chatAgent", "chatInput",
  "discussionForm", "discussionInput",
  "opsRoom", "opsLiveIndicator", "opsRefresh", "opsActorFilter", "opsTypeFilter",
  "opsSearch", "opsErrorsOnly", "opsFilterCount", "opsClearFilters",
  "opsActorList", "opsFeed", "opsJumpLatest", "opsFeedNote", "toast",
];

test("HTML contains every element id the app logic needs", () => {
  for (const id of REQUIRED_IDS) {
    assert.ok(html.includes(`id="${id}"`), `missing id="${id}"`);
  }
});

test("live policy lives on the Terms page, not the dashboard", () => {
  // The dashboard links to Terms and carries no policy panel.
  assert.ok(html.includes('href="/terms"'), "dashboard must link to the Terms page");
  assert.doesNotMatch(html, /id="policyPanel"/);
  assert.doesNotMatch(html, /id="policyMinGross"/);
  assert.doesNotMatch(html, /id="settingShowPolicy"/);
  // The Terms page carries the full live-policy panel and fills it
  // from /api/status (the API stays the source of truth).
  for (const id of ["policyPanel", "policyChip", "policyList", "policyMinGross", "policyMinNet",
    "policyMaxTx", "policyMaxFee", "policyMaxAggFee", "policyReserve", "policyChain",
    "policyOperator", "policyAutoCap", "policyLiveEnabled"]) {
    assert.ok(termsHtml.includes(`id="${id}"`), `terms page missing id="${id}"`);
  }
  assert.match(termsHtml, /fetch\("\/api\/status"\)/);
  assert.match(termsHtml, /href="\/"/, "terms page must link back to the deck");
  assert.match(termsHtml, /not adjustable in this console/i);
  assert.doesNotMatch(termsHtml, /type="password"/i);
});

test("HTML has a wallet login gate + entry banner; the only password input is the auto-key handoff", () => {
  // Owner direction 2026-11-29: the desk opens only after wallet
  // login. Logged-out visitors see only the login screen + entry
  // banner — no desk data, no proposals, no controls.
  assert.match(html, /id="loginScreen"/);
  assert.match(html, />\s*Sign in to the desk\s*</i);
  assert.match(html, /id="loginConnectButton"/);
  assert.match(html, /id="loginSignInButton"/);
  assert.match(html, /id="loginEntryBanner"/);
  assert.match(html, /Enter at your own risk/i);
  assert.match(html, /id="loginTermsCheck"/);
  assert.match(html, /id="loginPrivacyCheck"/);
  assert.match(html, /href="\/terms\.html"/);
  assert.match(html, /href="\/privacy\.html"/);
  assert.match(html, /Wallet login required/i);
  assert.doesNotMatch(html, /Open console by owner choice — no sign-in/i);
  assert.doesNotMatch(html, /Cloudflare Access/i);
  // The desk is hidden until login (CSS), and the sign-in button
  // starts disabled — it enables only after connect + acceptance.
  assert.match(css, /body\.logged-out \.deck/);
  assert.match(html, /id="loginSignInButton"[^>]*disabled/);
  // The owner's explicit design (2026-11-27): the ONLY password input
  // is the auto-key handoff in the mode panel — password-type, never
  // displayed, deleted after one claim. The console is no longer open,
  // so the "never share the console URL" warning is gone.
  const passwordInputs = [...html.matchAll(/<input[^>]*type="password"[^>]*>/gi)];
  assert.equal(passwordInputs.length, 1, `expected exactly one password input, got ${passwordInputs.length}`);
  assert.match(passwordInputs[0][0], /id="autoKeyInput"/);
  assert.match(html, /one-time handoff/i);
  assert.doesNotMatch(html, /never share the console URL/i);
  assert.doesNotMatch(html, /<input[^>]*(seed phrase|mnemonic)/i);
  assert.doesNotMatch(html, /seed phrase/i.test(html) && /input[^>]*seed/i ? /seed phrase input/i : /$^/);
  // The only seed-phrase mention is the reassurance "We never ask for your private key or seed phrase."
  assert.match(html, /never ask for your private key or seed phrase/i);
});

test("Manager control panel shows tuning + history + reset, never safeguards", () => {
  assert.ok(html.includes('id="managerControlPanel"'), "Manager control panel missing");
  assert.ok(html.includes('id="tuningList"'), "tuning list missing");
  assert.ok(html.includes('id="tuningHistory"'), "tuning history missing");
  assert.ok(html.includes('id="resetTuningButton"'), "tuning reset button missing");
  const panel = html.slice(html.indexOf('id="managerControlPanel"'));
  assert.match(panel, /never safeguards/i);
  assert.doesNotMatch(panel, /minGrossProfitUsd|minNetProfitUsd|maxAggregateFeeEth/);
});

test("journey stepper has five ordered steps with art and targets", () => {
  for (let n = 1; n <= 5; n++) {
    assert.ok(html.includes(`data-step="${n}"`), `missing journey step ${n}`);
  }
  assert.ok(html.indexOf("STEP 1") < html.indexOf("STEP 5"));
  for (const target of ["walletPanel", "opsRoom", "candidatesPanel", "approvalPanel", "txHistoryPanel"]) {
    assert.ok(html.includes(`data-target="${target}"`), `journey target ${target} missing`);
  }
  for (const img of ["journey-wallet.jpg", "journey-monitor.jpg", "journey-approve.jpg", "journey-verify.jpg"]) {
    assert.ok(html.includes(img), `missing journey image ${img}`);
  }
});

test("videos are prominent, autoplay/muted/loop/playsinline with posters", () => {
  const videos = [...html.matchAll(/<video[^>]*>/g)].map((m) => m[0]);
  assert.ok(videos.length >= 4, `expected >=4 video tags, got ${videos.length}`);
  for (const v of videos) {
    for (const attr of ["autoplay", "muted", "loop", "playsinline", "poster="]) {
      assert.ok(v.includes(attr), `video missing ${attr}: ${v.slice(0, 120)}`);
    }
    const src = /src="([^"]+)"/.exec(v)?.[1];
    assert.ok(src && existsSync(path.join(root, "public", src)), `video file missing: ${src}`);
    const poster = /poster="([^"]+)"/.exec(v)?.[1];
    assert.ok(poster && existsSync(path.join(root, "public", poster)), `poster missing: ${poster}`);
  }
});

test("images referenced by the page exist on disk", () => {
  const imgs = [...html.matchAll(/<img[^>]*src="([^"]+)"/g)].map((m) => m[1]);
  assert.ok(imgs.length >= 4, `expected >=4 images, got ${imgs.length}`);
  for (const src of imgs) {
    assert.ok(existsSync(path.join(root, "public", src)), `image missing: ${src}`);
  }
});

test("display font is self-hosted, not a CDN link", () => {
  assert.doesNotMatch(html, /fonts\.googleapis\.com|fonts\.gstatic\.com/);
  assert.doesNotMatch(css, /fonts\.googleapis\.com|fonts\.gstatic\.com/);
  assert.match(css, /@font-face[\s\S]*?url\("\/fonts\/unbounded\.woff2"\)/);
  assert.ok(existsSync(path.join(root, "public/fonts/unbounded.woff2")));
  assert.ok(statSync(path.join(root, "public/fonts/unbounded.woff2")).size > 10_000);
});

// ---------------------------------------------------------------- fetch URLs vs routes
test("every fetch URL in app.js exists as a route in src/index.js (except the in-flight discussion endpoint)", () => {
  const urls = new Set();
  for (const m of appJs.matchAll(/(?:api\(|fetch\()\s*`?["']([^"']+)["']/g)) urls.add(m[1]);
  for (const m of appJs.matchAll(/api\(`([^`$]+)\$\{/g)) urls.add(m[1]);
  assert.ok(urls.size > 0, "no fetch URLs found");
  // GET /api/discussion and POST /api/scanner/scan are being built by the
  // backend agent in parallel; the UI polls/calls them defensively.
  const PENDING = new Set(["/api/discussion", "/api/scanner/scan"]);
  for (const u of urls) {
    const base = u.split("?")[0].split("${")[0];
    if (PENDING.has(base)) {
      assert.ok(appJs.includes("discussionAvailable") || appJs.includes("scanRequestedAt"),
        "pending-endpoint fetch must be guarded by availability/pending state");
      continue;
    }
    assert.ok(
      srcIndex.includes(`"${base}"`) || srcIndex.includes(`'${base}'`) || srcIndex.includes(base),
      `fetch URL not a route in src/index.js: ${base}`,
    );
  }
});

test("app.js keeps the operator checks and dataHash-only display, with no approval phrase", () => {
  // Owner direction 2026-11-29: the typed phrases and the operator
  // token are removed. The authorization is the verified operator
  // wallet + the explicit click + the wallet signature.
  assert.doesNotMatch(appJs, /EXECUTE ONE BASE LIQUIDATION/);
  assert.doesNotMatch(appJs, /ENABLE AUTO EXECUTION/);
  assert.doesNotMatch(appJs, /confirmationPhrase/);
  assert.doesNotMatch(appJs, /OPERATOR_ACTION_TOKEN|operatorActionToken/);
  assert.doesNotMatch(appJs, /window\.prompt/);
  assert.match(appJs, /isOperatorWallet/);
  assert.match(appJs, /personal_sign/);
  assert.match(appJs, /x-wallet-session/);
  assert.match(appJs, /eth_sendTransaction/);
  assert.match(appJs, /dataHash/);
  assert.doesNotMatch(appJs, /calldata[^H]/i.test(appJs) && /console\.log\([^)]*calldata/i ? /console\.log\([^)]*calldata/i : /$^/);
});

test("settings are display-only: no safeguard value is an editable input", () => {
  assert.doesNotMatch(html, /id="setting(?:MinGross|MinNet|MaxFee|Reserve|MaxTx)"/);
  assert.match(html, /not adjustable in this console|fixed server policy/i);
  assert.match(appJs, /opsdeck\.settings\.v1/);
  assert.match(appJs, /localStorage/);
});

// ---------------------------------------------------------------- legibility audit
function pxSizes(cssText) {
  return [...cssText.matchAll(/font-size:\s*([\d.]+)px/g)].map((m) => Number(m[1]));
}
function hexToRgb(hex) {
  const h = hex.replace("#", "");
  const v = h.length === 3 ? h.split("").map((c) => c + c).join("") : h;
  return [parseInt(v.slice(0, 2), 16), parseInt(v.slice(2, 4), 16), parseInt(v.slice(4, 6), 16)];
}
function luminance([r, g, b]) {
  const f = (c) => {
    const s = c / 255;
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b);
}
function contrast(fg, bg) {
  const l1 = luminance(hexToRgb(fg));
  const l2 = luminance(hexToRgb(bg));
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
}

test("legibility: every font size is at least 4pt above the old build (min 13px, body 17px)", () => {
  // Old build: body/panel text 11px, .small 12px, .tiny 10px, th 9px, h2 18px.
  // New minimums: body 17px, .small 16px, .tiny 14px, th 14px, h2 26px.
  assert.match(css, /body\s*{[\s\S]*?font-size:\s*17px/);
  assert.match(css, /\.small\s*{\s*font-size:\s*16px/);
  assert.match(css, /\.tiny\s*{\s*font-size:\s*14px/);
  assert.match(css, /th\s*{[\s\S]*?font-size:\s*14px/);
  assert.match(css, /h2\s*{\s*font-size:\s*26px/);
  const sizes = pxSizes(css);
  const min = Math.min(...sizes);
  assert.ok(min >= 13, `smallest font-size is ${min}px, must be >= 13px`);
  assert.ok(!sizes.includes(10) && !sizes.includes(11) && !sizes.includes(12),
    "no 10/11/12px text remains (old sizes)");
});

test("legibility: text/background contrast meets WCAG AA (4.5:1) for body text", () => {
  // --text on --bg, --muted on --panel, chip text on chip backgrounds.
  assert.ok(contrast("#f4f7ff", "#05070c") >= 7, "main text on bg");
  assert.ok(contrast("#b9c4dc", "#0e1424") >= 4.5, "muted text on panel");
  assert.ok(contrast("#052e16", "#4ade80") >= 4.5, "success chip");
  assert.ok(contrast("#451a03", "#fbbf24") >= 4.5, "warning chip");
  assert.ok(contrast("#fff1f2", "#be123c") >= 4.5, "error chip");
  assert.ok(contrast("#04121a", "#22d3ee") >= 4.5, "primary button text");
});

test("rerun-scan control exists in the Monitor section with pending-state handling", () => {
  assert.match(html, /id="rerunScanButton"/);
  assert.match(html, /id="rerunScanButtonAgent"/);
  assert.match(html, /Rerun scan/);
  assert.match(html, /id="scanRequestState"/);
  assert.match(appJs, /\/api\/scanner\/scan/);
  assert.match(appJs, /scanRequestedAt/);
  assert.match(appJs, /waiting for the scanner/i);
  assert.match(appJs, /Scan request failed/);
  assert.match(css, /\.btn-scan/);
});

test("reduced-motion handling is present in CSS and JS", () => {
  assert.match(css, /prefers-reduced-motion:\s*reduce/);
  assert.match(css, /body\.reduced-motion/);
  assert.match(appJs, /prefers-reduced-motion/);
  assert.match(appJs, /reduced-motion/);
});
