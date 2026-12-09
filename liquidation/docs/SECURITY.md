# Security model and limits

## The console requires wallet login

Per the owner's explicit direction (2026-11-29), the Command Center has a
**wallet login gate**: logged-out visitors see only the wallet-connect/login
screen and the entry banner (risk disclosure + Terms of Service and Privacy
Policy checkboxes, both required before the first sign-in). No desk data is
served without a valid per-wallet session — the server refuses desk reads
and actions (401) without one, so hiding in the UI alone is never the
protection. There is no console password, no session cookie, and no
Cloudflare Access in front of it. **Treat the URL as private.** Do not
publish it, do not link it publicly, and rotate it (redeploy under a new
route/hostname) if it ever leaks.

Entry acceptance (Terms + Privacy) is recorded per wallet/account at login
and the server refuses to create a session without it (unless acceptance is
already on record for that wallet).

## What still protects execution

- **Master live gate.** `LIVE_EXECUTION_ENABLED` is `"true"` (owner-enabled
  2026-11-26, commit 8831b7f3). When it is off, approve and auto transitions return
  `{ "error": "live_execution_disabled" }` and nothing executes. The UI
  surfaces that only as an action-time error, not a persistent warning.
- **Per-transaction wallet approval (manual mode, default).** A proposal
  becomes executable only after the operator — the configured operator
  wallet, verified server-side — clicks Approve in the UI. There is no
  operator token and no typed approval phrase (removed by owner direction
  2026-11-29): the verified operator wallet + the explicit click + the
  wallet signature is the authorization. The Worker then returns the exact
  validated transaction, and the owner's browser wallet must sign it. The
  Worker never holds a signing key and cannot sign or broadcast anything
  itself — so no one without the owner's wallet can move funds through the
  manual flow.
- **Auto mode is opt-in and off by default.** Enabling it requires the
  operator wallet + an explicit click plus a UI warning, and it can be killed
  instantly with `POST /api/executor/auto/disable` (any logged-in wallet may
  hit the kill switch — stopping must never be harder than starting). In
  auto mode the scanner's **local** process signs with its locally held key
  only after a Worker approval for that exact proposal. The operator may
  hand the key to the Worker once through the console's password-type
  auto-key field (owner's explicit design, 2026-11-27): the Worker stores
  it only in Executor DO state until the scanner claims it once, then
  deletes its copy. The key is never logged, never displayed, never
  returned by any endpoint, and never appears in `/api/status`, events,
  discussion, or error messages. The Worker itself cannot sign.
- **Scanner bearer-token auth.** All `/api/scanner/*` endpoints require a
  bearer token (`SCANNER_PREP_TOKEN` for prepare/submit-tx/proposal,
  `MONITOR_ADAPTER_TOKEN` for snapshot push), compared in constant time.
  Missing token → 401, wrong token → 403.
- **Same-origin checks on mutations.** All `POST /api/executor/*` and
  `POST /api/scanner/*` requests are rejected cross-origin, as CSRF defense.
- **Full Worker-side validation.** Every scanner preparation is validated
  against the current monitor snapshot and policy before a proposal exists:
  candidate/cycle match, chain 8453, health factor in (0, 1), $25 gross / $1
  net floors, fee breakdown with aggregate cap 0.00012 ETH and L2 cap
  0.00008 ETH, retained reserve 0.00015 ETH, sniper contract as the only
  destination, zero value, and a server-side-computed `keccak256` calldata
  hash (never trusted from the scanner). Approvals re-validate against
  policy and fresh RPC balance/pending-transaction data, and bind the
  session wallet (checked against `OPERATOR_ADDRESS`).
- **Receipt + SnipeExecuted verification.** Submission is never recorded as
  success. A liquidation counts only after the Worker fetches the receipt
  over `BASE_RPC_URL` and verifies status 1, sniper as recipient, operator
  as sender, mined input hashing to the stored calldata hash, and exactly
  one `SnipeExecuted` event with matching borrower and economics
  (flash-loan amount, premium, minimums, net profit).
- **One transaction per cycle, cycle burned at submission.** An
  approved-but-never-signed proposal expiring does not burn its cycle; a
  submitted transaction does, even if it later fails.
- **Idempotency.** Scanner preparations dedupe on `idempotencyKey` (409 on
  duplicate); approve/submit dedupe on `Idempotency-Key`.

## Remaining limits

- All three agents are SQLite-backed Durable Objects. The browser does not
  receive direct access to Agent WebSocket/RPC routes; the Worker exposes
  authenticated (scanner) or open (operator) HTTP endpoints only.
- The Manager Agent can read Monitor and Executor status and ask Workers AI
  to summarize it. It is explicitly instructed not to approve or execute
  transactions. Its live control plane adjusts **only** allow-listed
  operational tuning (scan batch size, cycle interval, prioritization,
  watch HF band, retry/backoff); it can **never** change safeguards,
  addresses, chain, execution gating, `LIVE_EXECUTION_ENABLED`, or code —
  any such attempt is rejected and logged, and code changes are only ever
  proposed (to the discussion + operations log) for dev agents to build.
- The Monitor Agent is read-only. It consumes scanner pushes (or, as a
  legacy fallback, a scanner adapter) and validates chain ID, borrower
  addresses, block numbers, and candidate data.
- The Executor Agent requires a validated scanner preparation and exact
  simulation, checks chain/profit/fee/reserve thresholds, checks the
  configured deployed contract target, and creates a 180-second proposal.
- This repository intentionally does not contain a wallet private key,
  transaction signing library, or direct RPC broadcaster in the Worker.
  Never add a wallet private key to the Manager Agent, this Worker, a
  prompt, the browser, or GitLab — except the one-time auto-key handoff
  above (Executor DO state only, deleted after a single scanner claim).
  In auto mode the key otherwise lives only in the local scanner process
  environment, never in the Worker.
- The old remote signer adapter is retired. Do not connect one; there is no
  `/v1/execute` endpoint anymore.
- Worker logs must not include auth cookies, secrets, raw signed
  transactions, private keys, or full calldata.
- The operator address (`OPERATOR_ADDRESS`) and sniper contract address are
  public identifiers, not secrets. `BASE_RPC_URL`, `SCANNER_PREP_TOKEN`,
  and `MONITOR_ADAPTER_TOKEN` are secrets: set them with
  `wrangler secret put`, never commit them.

This starter is not audited and is not production-ready for live trading.
The sample adapter contract is a specification, not an implemented or
connected bridge.
