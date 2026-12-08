# Execution Readiness & Operational Rollout — Phases 13

**Date:** 2026-11-29
**Status:** readiness documentation only. Nothing in this document deploys
a contract, enables a gate, moves funds, or changes a signing setting.
All new strategy execution gates stay **disabled**. No push to GitLab, no
deploy to Cloudflare in this phase.

**Canonical home:** this file is the single canonical readiness record.
`docs/DEPLOYMENT.md` covers the generic GitLab → Workers deploy runbook
only and links here for anything execution-related; do not duplicate
these steps there.

## 0. The one distinction that governs everything

**Discovery-live is not execution-authorized.** A strategy can be
discovered, evaluated, ranked, simulated, and recommended while every
one of its execution gates is off — and that is the current state of
two of the three strategies. The AI Strategy Director's recommendation
is advisory only and is **never** an execution authorization; the
Executor's deterministic gates decide every transaction on their own
(Phase 4/5).

Concretely, today:

| Strategy | Discovery | Evaluation | Simulation | Execution |
|---|---|---|---|---|
| Aave liquidations | live | live | exact `eth_call` per proposal | authorized (pre-existing, owner-enabled 2026-11-26, manual wallet signature per tx) |
| DEX arbitrage | live (quotes) | live (spread ranking) | fork-tested contract + read-only `eth_call` wiring, executor **undeployed** | **not authorized** — no deployed contract, gates off |
| Morpho lending | live (Read API) | live (ranking, net yield) | exact `eth_call` per proposal (scanner) | **not authorized** — gates off, allowlists empty |

## 1. Preserved configuration (exact, verified 2026-11-29)

### 1.1 Global / pre-existing flags — unchanged by this build

| Setting | Value | Source | Status |
|---|---|---|---|
| `LIVE_EXECUTION_ENABLED` | `"true"` | `wrangler.jsonc` vars | **Preserved, owner-enabled 2026-11-26.** Authorizes the *pre-existing Aave liquidation path only*, through the Executor's per-transaction operator approval. It does **not** authorize unrestricted execution by any newly added strategy — the new strategies have their own gates (below), all off, and their own contract allowlists, and a proposal from any strategy still has to pass the full deterministic validation in `src/domain/execution-validation.js`. |
| `PREPARE_ENABLED` | `false` | `scanner/.env.example` | Preserved. Aave preparation stays off. |
| `AUTO_SIGNING_ENABLED` | `false` | `scanner/.env.example` | Preserved. No automatic signing anywhere. |

### 1.2 New strategy gates — all disabled

| Setting | Value | Where | Status |
|---|---|---|---|
| `DEX_ARBITRAGE_PREPARE_ENABLED` | `"false"` | `wrangler.jsonc` vars + `scanner/.env.example` | Disabled. No arb proposal can be prepared. |
| `DEX_ARBITRAGE_EXECUTION_ENABLED` | `"false"` | `wrangler.jsonc` vars + `scanner/.env.example` | Disabled. No arb proposal can execute. |
| `MORPHO_PREPARE_ENABLED` | `"false"` | `wrangler.jsonc` vars + `scanner/.env.example` | Disabled. No Morpho proposal can be prepared. |
| `MORPHO_EXECUTION_ENABLED` | `"false"` | `wrangler.jsonc` vars + `scanner/.env.example` | Disabled. No Morpho proposal can execute. |

Enforcement is in code, not just config: `getExecutionGates()`
(`src/domain/strategies.js`) reads these flags, and
`validateStrategyExecutionProposal()` rejects with
`strategy_prepare_disabled` / `strategy_execution_disabled` while
either is off. The dex allowlist is additionally empty
(`STRATEGY_CONTRACT_ALLOWLIST.dex_arbitrage = []`), so a dex proposal
is rejected with `no_approved_execution_pathway` even before the gate
check matters.

### 1.2a Open-mode opt-ins — both disabled (operator decision 2026-11-29)

| Setting | Value | Where | Status |
|---|---|---|---|
| `MORPHO_ALLOW_ANY_MARKET` | `"false"` | `wrangler.jsonc` vars + `scanner/.env.example` | Disabled. Morpho stays allowlist-only: an empty `MORPHO_MARKET_ALLOWLIST` blocks every supply. When the operator sets it to `"true"`, any Morpho Blue market may qualify — subject to the full risk checks (oracle present + verified, known-good IRM, LLTV ≤ 0.98, live liquidity/utilization, sustainable APY, approved loan token, caps). The allowlist is then not consulted. Approved loan/collateral tokens (`MORPHO_APPROVED_ASSETS`) are still required in both modes — open mode opens markets, never assets. |
| `ARB_ALLOW_ANY_PAIR` | `"false"` | `wrangler.jsonc` vars + `scanner/.env.example` | Disabled. Only `ARB_PAIRS` (`WETH/USDC`, `WETH/USDbC`) are evaluated. When the operator sets it to `"true"`, any pair of two different verified tokens (`WETH`/`USDC`/`USDbC`, incl. `USDC/USDbC`) may be evaluated and traded. The token set is fixed (a new token is an operator/code action), routers stay the four verified ones, and every trade still enforces per-leg minOut, deadline, per-token loan caps, min net profit, different-router legs, and the risk limits. A newly chosen pair is not tradable until the owner registers it on-chain (see §3a step 5b). |

Both flags are fail-closed by construction: they are only on when
the var is exactly the string `"true"` (case-insensitive); anything
else — including an empty allowlist or a typo like `"yes"` — leaves
them off, and `scripts/check.mjs` fails the build if either var is
missing or not `"true"`/`"false"`. Open mode is never the accidental
result of an empty list. The flags change *which* markets/pairs may
be considered; they never change a gate, a cap, or an authorization —
§3a step 8 / §3b step 5 still govern every flip, and
`AUTO_SIGNING_ENABLED` stays `false` throughout.

### 1.3 Other preserved limits (unchanged)

Chain 8453 (Base); Aave Pool
`0xA238Dd80C259a72e81d7e4664a9801593F98d1c5`; deployed sniper
`0x9caC50F1caFB989E026424feEf8d127F195C3345`; operator
`0x6E57597d15E7069e60b2b98F136b1e109C23cBf2`; $0.50 minimum net profit
after fees (no gross minimum; owner direction 2026-12-01, revised to a $0.50 floor 2026-12-01); fee caps
0.00008 ETH single / 0.00012 ETH aggregate;
retained reserve 0.00015 ETH; max 1 tx/cycle; proposal TTL 180,000 ms;
max 5 auto executions/day. Per-strategy floors: dex min gross $10 /
min net $2 / max trade $5,000; Morpho min net yield 50 bps, max
supply $10,000/market, max total capital $50,000.

## 2. Per-strategy readiness checklist (actual status, 2026-11-29)

Legend: **done** = implemented and tested as stated; **partial** =
implemented but with a stated limitation; **not done** = not built,
not run, or blocked. Nothing here claims "production-ready" on the
strength of discovery alone.

### 2.1 Aave liquidations (pre-existing strategy, extended by this build)

| Item | Status | Evidence / note |
|---|---|---|
| Implementation complete | done | Pre-existing end-to-end flow (scanner → Worker → wallet sign → receipt verify), unchanged in kind by Phases 1–12. |
| Unit tests passing | done | Worker `npm test`: **383 pass, 0 fail** (re-run 2026-11-29, any-market mode); scanner `npm test`: **153 pass, 1 skip, 0 fail**. |
| Contract tests passing | partial | No Foundry unit tests exist for the deployed sniper in this repo; the forge suite (30 pass, 1 skip) covers the new arb executor + the Counter template. The sniper is the pre-existing deployed contract; its validation is the scanner's exact `eth_call` simulation + Worker receipt verification, both unit-tested with mocks. |
| Fork simulation successful | partial | Every Aave proposal is exactly simulated via `eth_call` before preparation (`scanner/prepare.mjs`); no dedicated Foundry fork test exercises the sniper. |
| Protocol addresses/interfaces verified | done | Aave Pool re-verified every scanner cycle against the AddressesProvider; pool/oracle/quoter/sniper addresses swept in Phase 2. |
| Execution + repayment accounting verified | partial | Receipt verification is implemented and unit-tested (status 1, exactly one `SnipeExecuted`, premium = repay × 5/10000 ± 1 wei, `minDebtOut`, `minProfit`). Realized profit in USD stays **null** on verified trades because the event's net profit is denominated in debt-token units — never converted by guessing. No live execution has been reconciled in this build. |
| Operator permissions verified | partial | Operator address configured; per-transaction browser-wallet signature required in manual mode; auto mode gated on `AUTO_SIGNING_ENABLED=false` + 5/day cap + kill switch. Verified in unit tests; no live end-to-end wallet walkthrough has been run in this build. |
| Risk limits configured | done | Any positive net after fees (no gross minimum), fee caps, retained reserve, 1 tx/cycle, 180 s TTL, 5/day auto cap — enforced in `src/domain/risk.js` and pinned by `scripts/check.mjs`. |
| Emergency pause + recovery tested | partial | Kill switch (`POST /api/executor/auto/disable`, token-free) stops auto execution; per-strategy pause endpoint (Phase 10) blocks prepare/approve/auto-approve and never blocks withdrawals, unit-tested. The deployed sniper itself has **no pause function** — that limitation is pre-existing and unchanged. |
| Transaction reconciliation tested | partial | Receipt verification + reconcile flow unit-tested; durable strategy history (Phase 8) records the full lifecycle. No live transaction has been reconciled in this build. |

**Verdict: execution-authorized for the pre-existing Aave path only,
under the existing operator-approval model. The build adds reporting,
history, and Director recommendations around it; it does not change
its authorization.**

### 2.2 DEX arbitrage

| Item | Status | Evidence / note |
|---|---|---|
| Implementation complete | partial | Discovery + evaluation + executor contract + scanner simulation wiring are built. The executor is **not deployed**; the Worker placeholder is the zero address (`DEX_ARBITRAGE_EXECUTOR_ADDRESS = 0x0000…0000`, `deployedDexArbitrageExecutor()` returns `null`); the Worker allowlist for `dex_arbitrage` is empty. |
| Unit tests passing | done | Worker 383 pass; scanner 153 pass + 1 skip (re-run 2026-11-29, any-market mode); forge unit suite 28 executor tests pass (part of the 30-pass non-fork run). |
| Contract tests passing | done | `forge test`: **30 pass, 0 fail, 1 skipped** (fork suite skips without `--fork-url`); the 28 executor tests cover round trips via all four routers, failures, premium, pause, reentrancy, and admin controls. |
| Fork simulation successful | partial | `forge test --match-contract DexArbitrageExecutorForkTest --fork-url https://base.nodely.dev`: **7 pass, 0 fail** (re-run 2026-11-29, read-only fork). Round trips reach the profit/repayment check against live deployments — at test time spreads were unprofitable, so the tests assert the trade either succeeds or reverts **only** at that check. No profitable live round trip has ever executed, and `simulateArbExecutorCall` against a **deployed** address has not run yet because there is no deployed address. |
| Protocol addresses/interfaces verified | done | Four routers verified against official docs + on-chain code + live quotes/fork calls (`docs/DEX-VENUES.md`, Phase 6): Uniswap V3 SwapRouter02, PancakeSwap V3 SmartRouter, Aerodrome Slipstream SwapRouter, Aerodrome V2 Router. **A fifth venue was removed from the strategy entirely on 2026-11-29 (operator decision — not even quotes)**; **Curve has no liquid pool for the allowlisted pairs and is excluded** (adapter ready, allowlist empty). |
| Execution + repayment accounting verified | partial | On-chain: the contract enforces repayment + 5 bps premium + minimum net profit before transferring only the excess to `profitRecipient`, verified in unit + fork tests. Worker-side receipt reconciliation for an arb execution has **not** been exercised end-to-end (no execution exists to reconcile); `ArbitrageExecuted` events are the persisted record. |
| Operator permissions verified | partial | `executeArbitrage` is `onlyOwner`; `profitRecipient` defaults to the deployer; route/token/pair registration is owner-only. No live operator walkthrough has run (nothing deployed). |
| Risk limits configured | done | Policy: min gross $10, min net $2, max trade $5,000; contract caps: 3 WETH / 5,000 USDC / 5,000 USDbC per loan; per-leg minimum output; whole-trade deadline. Configured, not yet exercised live. |
| Emergency pause + recovery tested | partial | Contract `pause()`/`unpause()` + `ReentrancyGuard` unit-tested; per-strategy pause endpoint unit-tested. A live pause → resume → re-prepare drill has not been run. |
| Transaction reconciliation tested | not done | No arb transaction exists. Reconciliation depends on the history pipeline (Phase 8, tested with Aave-shaped receipts) plus `ArbitrageExecuted` events; the arb-specific path is unexercised. |

**Verdict: discovery-live and simulation-verified at the contract
level; NOT execution-ready. Blocked on deployment (§3a) + operator
approval + a successful simulated call against the deployed address.**

**Open mode (2026-11-29):** with `ARB_ALLOW_ANY_PAIR=true` the desk
may discover and propose any pair of verified tokens (incl.
`USDC/USDbC`); the contract needs no change for this — a new pair
becomes tradable only when the owner approves its token + pair,
sets its loan cap, and registers its routes (§3a step 5b). Until
then an execution naming it reverts, and the scanner's
`simulateArbExecutorCall` reports the revert.

### 2.3 Morpho lending

| Item | Status | Evidence / note |
|---|---|---|
| Implementation complete | partial | Discovery + evaluation + supply/withdraw execution adapter are built (Worker + scanner mirror). Direct supply/withdraw need no helper contract. The **flashloan-assisted** path is design-only (§3c). |
| Unit tests passing | done | Worker morpho-execution suite 28 tests + scanner suite 13 tests + 2 Executor-validation tests (Phase 7 counts, included in the re-run totals above: worker 383 pass, scanner 153 pass + 1 skip). |
| Contract tests passing | n/a — no new contract | No contract was built for direct supply/withdraw (single calls to the verified Morpho Blue singleton). Selectors (`supply` `0xa99aad89`, `withdraw` `0x5c2bea49`) and the market-id hash are cross-checked byte-for-byte against ethers' `Interface`; the documented cbBTC/USDC market id `0x9103c3b4e834476c9a62ea009ba2c884ee42e94e6e314a26f04d312434191836` is reproduced. |
| Fork simulation successful | partial | Scanner `simulateMorphoCall` performs the exact `eth_call` simulation; unit-tested with mocked providers/contracts. **No fork test against live Morpho Blue has been run.** |
| Protocol addresses/interfaces verified | partial | Morpho Blue singleton `0xBBBBBbbBBb9cC5e90e3b3Af64bdAF62C37EEFFCb` verified from multiple sources (`docs/MORPHO.md` §2). Per-market oracle/IRM/LLTV/collateral review is still required for **each** allowlist entry — an allowlist entry is a human decision, not an automatic one. |
| Execution + repayment accounting verified | partial | No repayment exists (no borrowing, no leverage). Position recording, monitoring, yield reevaluation, and reconciliation are implemented and unit-tested with mocks; durable positions now live in Executor DO state (Phase 8). Recorded `shares` stays `null` with `sharesUnverified: true` until on-chain reconciliation reports them — and **no endpoint exists yet for the scanner to report verified Morpho shares** (deferred, Phase 8). |
| Operator permissions verified | not done | The adapter never approves an allowance itself; the operator must grant Morpho Blue an ERC20 allowance out-of-band, and every supply still needs operator approval through the Executor flow. Neither step has been performed live. |
| Risk limits configured | done | Max total capital $50,000; max per market $10,000; approved assets **empty**; approved markets **empty** (allowlist-only) — or any market in open mode (`MORPHO_ALLOW_ANY_MARKET=true`, §1.2a), still subject to the oracle/IRM/LLTV/liquidity/yield checks and the approved-assets rule; max utilization 0.95; max LLTV 0.98; min rate stability 0.5; min net yield 50 bps; max tx gas 500,000 units; fee caps; retained 0.00015 ETH. Enforced deterministically in the adapter + re-checked by Executor validation. |
| Emergency pause + recovery tested | partial | `pauseExecution` / `resumeExecution` unit-tested: pause blocks new supplies only, withdrawals always allowed, resume requires both `marketsRevalidated: true` AND `reconciliationClean: true`. Not run against a live position. |
| Transaction reconciliation tested | not done | Reconciliation logic is unit-tested with mocks (1% tolerance, mismatches recorded never silently corrected). No live Morpho position has been reconciled. |

**Verdict: discovery-live and preparation-logic-complete; NOT
execution-ready. Blocked on the allowlist wiring gap (§3b, step 0),
per-market oracle review, the operator's out-of-band allowance, and
operator approval — in that order.**

**Open mode (2026-11-29) answers the "which market?" question:**
the operator chose *any* market, in open mode
(`MORPHO_ALLOW_ANY_MARKET=true`, §1.2a) — the allowlist is then
replaced by the risk checks, not removed. The per-market oracle
review is replaced by the deterministic checks (oracle present +
on-chain code verified, known-good IRM, LLTV ≤ 0.98, live
liquidity/utilization, sustainable APY) plus the still-required
approved loan token. One residual risk the operator accepts by
flipping the flag: open mode verifies the oracle has deployed code,
not its *type* — a market whose oracle is a custom contract with
code (rather than a known Morpho/Chainlink oracle) would still pass
the automated checks. The allowlist path (§3b step 1) remains
available for operators who prefer a human review per market.

## 3. Deployment instructions & exact configuration

No private key, seed phrase, API key, or bearer token appears in this
section or anywhere in the repo. Secrets are supplied at deploy time
only, through forge's `--account` keystore / `--ledger` flags and
shell environment variables, and are never written to a file that is
committed.

### 3a. Deploying the DexArbitrageExecutor contract

**Prerequisites (operator approval required before starting):**
operator key available via a local keystore (`cast wallet import`) or
a hardware wallet; a Base RPC URL; a Basescan API key in the shell
environment only (`ETHERSCAN_API_KEY`); Foundry 1.10.1 (installed at
`~/.foundry/bin` in this environment — verify with
`forge --version`).

**Step 1 — Re-verify the build and tests from a clean checkout.**

```bash
cd contracts
forge build            # must pass; warnings only, pre-existing sniper lint notes
forge test             # expect: 30 pass, 0 fail, 1 skipped (fork suite skips)
forge test --match-contract DexArbitrageExecutorForkTest \
  --fork-url https://base.nodely.dev   # expect: 7 pass, 0 fail (read-only fork)
```

**Step 2 — Dry-run the deploy script (no broadcast).** Run from
`contracts/` (where Step 1 left you):

```bash
forge script script/DeployDexArbitrageExecutor.s.sol \
  --rpc-url https://base.nodely.dev
```

The script (`contracts/script/DeployDexArbitrageExecutor.s.sol`,
committed in Phase 13) deploys `DexArbitrageExecutor` only. The
constructor takes **no arguments**: the four routers, the three
tokens, the four pairs, and the loan caps are hardcoded constants,
and `profitRecipient` defaults to the deployer (the owner key).
The script asserts `block.chainid == 8453` and the constructor
reverts unless all four routers and the Aave Pool have code — so it
can only deploy on Base mainnet (or a fork with those deployments).
Do not "fix" a revert here by deploying elsewhere.

**Step 3 — Deploy (broadcast). Operator approval required.** Run
from `contracts/`:

```bash
forge script script/DeployDexArbitrageExecutor.s.sol \
  --rpc-url https://base.nodely.dev \
  --account <owner-keystore-name> \
  --broadcast --slow
```

Use `--account` (keystore) or `--ledger`. Do **not** pass
`--private-key` on a command line (shell history). Record the
deployed address from the output and confirm it on Basescan before
continuing. The deployer becomes `owner()` and `profitRecipient()` —
confirm both with:

```bash
cast call <EXECUTOR_ADDRESS> "owner()(address)" --rpc-url https://base.nodely.dev
cast call <EXECUTOR_ADDRESS> "profitRecipient()(address)" --rpc-url https://base.nodely.dev
```

**Step 4 — Verify the source on Basescan. Operator approval required
(uses the Basescan API key).**

```bash
forge verify-contract <EXECUTOR_ADDRESS> \
  contracts/src/DexArbitrageExecutor.sol:DexArbitrageExecutor \
  --chain 8453 \
  --etherscan-api-key "$ETHERSCAN_API_KEY" --watch
```

Constructor arguments: none. Compiler settings come from
`contracts/foundry.toml` (optimizer on, 200 runs, `via_ir = true`).
Confirm the Basescan page shows verified source and the same four
router constants before continuing.

**Step 5 — Owner route registration (one `registerRoute` per leg the
desk will trade). Operator approval required.**

Routes are registered by exact hash (`router` + kind + tokens +
`path`/`stable`/`factory`); `minOut` is per-trade slippage and is not
part of the route identity. Kinds: `1` = `CL_NO_DEADLINE` (Uniswap V3
SwapRouter02, PancakeSwap V3 SmartRouter), `2` = `CL_DEADLINE`
(Aerodrome Slipstream SwapRouter, paths carry **tickSpacing**, not
fee), `3` = `AERO_V2` (Aerodrome V2 Router, single hop, `stable` +
`factory` set, `path` empty). Register only routes the scanner
actually quotes — a route for a pair/fee the desk never trades is
attack surface, not optionality. Example (Uniswap V3, WETH → USDC,
fee 500; verify the path bytes against the scanner's
`buildArbExecutorLeg` output before sending — never hand-type an
address from memory):

```bash
cast send <EXECUTOR_ADDRESS> \
  "registerRoute((address,uint8,address,address,bytes,bool,address,uint256))" \
  "(0x2626664c2603336E57B271c5C0b26F421741e481,1,0x4200000000000000000000000000000000000006,0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913,0x42000000000000000000000000000000000000060001f4833589fcd6edb6e08f4c7c32d4f71b54bda02913,false,0x0000000000000000000000000000000000000000,0)" \
  --account <owner-keystore-name> --rpc-url https://base.nodely.dev
```

Verify each registration on-chain before continuing:

```bash
cast call <EXECUTOR_ADDRESS> \
  "routeHash((address,uint8,address,address,bytes,bool,address,uint256))(bytes32)" \
  "(<same-tuple-as-above>)" --rpc-url https://base.nodely.dev
cast call <EXECUTOR_ADDRESS> "approvedRoute(bytes32)(bool)" <ROUTE_HASH> \
  --rpc-url https://base.nodely.dev   # must be true
cast call <EXECUTOR_ADDRESS> "maxLoanAmount(address)(uint256)" \
  0x4200000000000000000000000000000000000006 --rpc-url https://base.nodely.dev
# expect 3000000000000000000 (3 WETH); USDC/USDbC expect 5000000000 each
```

**Step 5b — Registering routes for a NEW pair (open mode,
`ARB_ALLOW_ANY_PAIR=true`).** The contract needs no change and no
redeploy for this: its owner admin functions are the mechanism. For
a new pair (token A ↔ token B) and each venue leg the desk will
trade, the owner sends, in order (each is one on-chain transaction,
all `onlyOwner`; `<EXECUTOR_ADDRESS>` is the deployed address from
step 3, `<owner-keystore-name>` the keystore from step 0):

1. Approve both tokens (skip if already approved — WETH/USDC/USDbC
   are approved at deploy time):
```bash
cast send <EXECUTOR_ADDRESS> "setTokenApproval(address,bool)" <TOKEN_A> true \
  --account <owner-keystore-name> --rpc-url https://base.nodely.dev
cast send <EXECUTOR_ADDRESS> "setTokenApproval(address,bool)" <TOKEN_B> true \
  --account <owner-keystore-name> --rpc-url https://base.nodely.dev
```
2. Approve the pair in both directions (skip if already approved):
```bash
cast send <EXECUTOR_ADDRESS> "setPairApproval(address,address,bool)" <TOKEN_A> <TOKEN_B> true \
  --account <owner-keystore-name> --rpc-url https://base.nodely.dev
cast send <EXECUTOR_ADDRESS> "setPairApproval(address,address,bool)" <TOKEN_B> <TOKEN_A> true \
  --account <owner-keystore-name> --rpc-url https://base.nodely.dev
```
3. Set the per-token loan cap in the token's own smallest units
   (skip if a cap already exists — WETH 3 ether, USDC/USDbC
   5,000,000,000 each at deploy time). A token with no cap has cap
   0 and cannot be borrowed:
```bash
cast send <EXECUTOR_ADDRESS> "setMaxLoanAmount(address,uint256)" <TOKEN_A> <CAP_A> \
  --account <owner-keystore-name> --rpc-url https://base.nodely.dev
```
4. `registerRoute(leg)` for each exact leg, exactly as in step 5
   above — the path bytes come from the scanner's
   `buildArbExecutorLeg` output for that pair/venue, never
   hand-typed. Verify each with `routeHash` + `approvedRoute` as in
   step 5, and confirm `approvedToken` / `maxLoanAmount` read back
   as expected:
```bash
cast call <EXECUTOR_ADDRESS> "approvedToken(address)(bool)" <TOKEN_A> --rpc-url https://base.nodely.dev  # must be true
```
(The pair approval needs no separate read: `registerRoute`
reverts with `"Leg pair not allowlisted"` when the pair is not
approved, so a successful registration is itself the proof.)
Until all four steps are done for a pair, an execution naming it
reverts (`"Leg pair not allowlisted"` / `"Route not approved"` /
`"Loan above maximum"`), and the scanner's
`simulateArbExecutorCall` eth_call (§3a step 7) reports the revert
— the failure is visible before any gate is flipped, never live.
A new *token* (not just a new pair of known tokens) additionally
needs its address + decimals verified and added to `TOKENS`
(`scanner/venues.mjs`) and `ARB_TOKEN_ADDRESSES`
(`src/domain/risk.js`) first — see `docs/DEX-VENUES.md`
"Open mode".

**Step 6 — Record the deployed address (code + config).**

1. `src/domain/execution-validation.js`: set
   `DEX_ARBITRAGE_EXECUTOR_ADDRESS` to the deployed address and add
   it to `STRATEGY_CONTRACT_ALLOWLIST.dex_arbitrage` (which is
   currently `[]`). Do **not** leave the zero address in the file.
2. `wrangler.jsonc` vars: add
   `"DEX_ARBITRAGE_EXECUTOR_ADDRESS": "<deployed address>"` (a public
   address, not a secret — it belongs in vars, not in
   `wrangler secret`).
3. `scanner/.env.example`: set `DEX_ARBITRAGE_EXECUTOR_ADDRESS=` to
   the deployed address as the documented default (the scanner reads
   this env var in `scanner/arbitrage.mjs`; the template line was
   added in Phase 13 with an empty value).
4. Add a `scripts/check.mjs` pin for the deployed address, mirroring
   the existing `EXPECTED_EXECUTOR_ADDRESS` pin, so a later edit
   cannot silently change it.
5. Commit, then run the full verification set (§5) before deploying
   the Worker.

**Step 7 — Run `simulateArbExecutorCall` against the deployed address
BEFORE enabling any prepare path. (Read-only `eth_call`; never signs,
never broadcasts.)**

With the scanner configured with the deployed address
(`DEX_ARBITRAGE_EXECUTOR_ADDRESS` in the scanner's local `.env`),
run a normal discovery cycle and confirm the simulation result for a
real candidate is reported (pass, or a clean revert reason such as
`"Below minimum profit"` / `"Insufficient repayment balance"` —
both prove the full atomic round trip executed against the live
routers). A `skipped` / `executor_not_deployed` result at this step
means the address was not picked up — stop, do not enable anything.
Only a successful simulation run against the deployed address clears
this step.

**Step 8 — Enable the gates, in order, with operator approval at each
flip. Never flip both at once.**

1. `DEX_ARBITRAGE_PREPARE_ENABLED=true` in `wrangler.jsonc` **and**
   in the scanner's local `.env`. Deploy the Worker
   (`wrangler deploy`) and restart the scanner. Observe at least one
   full cycle: an arb proposal must be prepared, pass Worker
   validation, and sit awaiting operator approval — with no execution.
2. Operator reviews the prepared proposal (routers, amounts, min
   outputs, simulation) and approves **one** first execution manually
   through the existing wallet-signature flow.
3. Only after that first manual execution verifies cleanly on receipt
   (see §4) may `DEX_ARBITRAGE_EXECUTION_ENABLED=true` be considered
   — again with explicit operator approval, a Worker deploy, and a
   scanner restart. `AUTO_SIGNING_ENABLED` stays `false` throughout;
   auto execution is not part of this rollout.

### 3b. Enabling Morpho supply preparation / execution

**Step 0 — Worker allowlist wiring gap — FIXED (was a Phase 13
blocker).** `ExecutorAgent.validateProposalForExecution`
(`src/agents.js`) used to pass `morphoAllowlist:
extra.morphoAllowlist || []` to the validator, and no caller ever
supplied it — there was no `MORPHO_MARKET_ALLOWLIST` Worker var and
no Worker code read one, so every Morpho supply failed Worker
validation with `morpho_market_not_allowlisted` even with the scanner
gates on. The fix (committed; full suite re-run green, §5): a
`MORPHO_MARKET_ALLOWLIST` Worker var in `wrangler.jsonc`
(comma-separated Morpho market ids, e.g.
`MORPHO_MARKET_ALLOWLIST=0x9103c3b4e834476c9a62ea009ba2c884ee42e94e6e314a26f04d312434191836`;
default empty — nothing is allowlisted until the operator sets it),
parsed by `parseMorphoMarketAllowlist` in
`src/domain/strategies.js` (split on commas, trim, drop empties,
lowercase) and passed into validation by the Executor when the
caller does not supply an explicit list. Unit tests in
`test/executor-validation.test.js` prove an allowlisted supply
validates, a non-allowlisted one fails with
`morpho_market_not_allowlisted`, an empty/unset var blocks
everything, and malformed entries (whitespace, uppercase, empty
segments) are handled. `scripts/check.mjs` enforces the var exists.
Do not work around this by loosening the validator.

**Step 1 — Choose the mode: allowlist or open mode. Default allowlist is empty, and
empty blocks everything.** The operator chose **any market, in open
mode** (`MORPHO_ALLOW_ANY_MARKET=true`, §1.2a) — set the flag in
`wrangler.jsonc` **and** the scanner's local `.env`. In open mode
the allowlist is not consulted; instead every market must pass the
deterministic risk checks (oracle present + verified on-chain,
known-good IRM, LLTV ≤ 0.98, live liquidity/utilization, sustainable
APY) and the approved-assets rule below. The allowlist path remains
available for operators who prefer a human review per market: for
each market, a human reviews and records oracle address + type
(Chainlink feed checks), IRM (AdaptiveCurveIrm
`0x46415998764C29aB2a25CbeA6254146D50D22687` is the known-good IRM),
LLTV ≤ 0.98, collateral token, loan token, and live
liquidity/utilization from the Read API. Only then add its market id
(a 32-byte hash copied from `GET /v0/blue/markets`, never composed)
to:

- Scanner `.env`: `MORPHO_MARKET_ALLOWLIST=<market-id>` (comma-separated
  for several; the cbBTC/USDC reference market is
  `0x9103c3b4e834476c9a62ea009ba2c884ee42e94e6e314a26f04d312434191836` —
  use it only after the review above, never because it appears in
  the docs).
- Worker var (after the Step 0 fix): `MORPHO_MARKET_ALLOWLIST` with
  the same value.

**Step 2 — Approve the loan token(s).** Scanner `.env`:
`MORPHO_APPROVED_ASSETS=<loan-token address>` (comma-separated;
default empty — no loan token may be supplied until the operator
explicitly approves it; e.g. native USDC
`0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913`). Confirm the limits:
`MORPHO_MAX_TOTAL_CAPITAL_USD=50000`,
`MORPHO_MAX_CAPITAL_PER_MARKET_USD=10000` (mirrors
`MORPHO_MAX_SUPPLY_USD=10000`), `MORPHO_MAX_TX_GAS_UNITS=500000`,
`MORPHO_MIN_NET_YIELD_BPS=50`. These are hard limits, enforced
deterministically — the AI Director cannot change them.

**Step 3 — Operator's out-of-band funding steps (separate wallet
actions, never performed by the adapter or the Worker).** Fund the
operator wallet with the loan token to be supplied plus enough ETH
to cover fees while keeping ≥ 0.00015 ETH retained. Grant Morpho Blue
(`0xBBBBBbbBBb9cC5e90e3b3Af64bdAF62C37EEFFCb`) an ERC20 allowance for
the loan token covering the intended supply (exact amount, from the
operator wallet, as its own transaction). Preparation refuses while
the allowance does not cover the supply — that refusal is the
safety check working, not a bug.

**Step 4 — Deploy with gates still off, verify discovery.** Deploy
the Worker and restart the scanner with `MORPHO_PREPARE_ENABLED`
and `MORPHO_EXECUTION_ENABLED` still `false`. Confirm the chosen
market(s) are discovered, rank, and report as qualifying in
`GET /api/strategies` / the Monitor snapshot, with no proposal
prepared. (In open mode: confirm markets beyond the reference one
appear and qualify only when they pass the risk checks.)

**Step 5 — Flip the gates, in order, with operator approval named at
each flip.** (a) Operator approves enabling preparation.
`MORPHO_PREPARE_ENABLED=true` in `wrangler.jsonc` **and** the
scanner `.env`; deploy the Worker; restart the scanner. Observe a
full cycle: a supply proposal must be prepared, pass Worker
validation (including the market check from Step 0/1 — allowlist in
closed mode, risk checks in open mode), and sit
awaiting operator approval. (b) Operator reviews the prepared
proposal and approves **one** small first supply manually through
the Executor approval flow. Verify receipt, position record, and
on-chain reconciliation (§4) before any further supply. (c) Only
then, with a second explicit operator approval, set
`MORPHO_EXECUTION_ENABLED=true`, deploy, restart. `AUTO_SIGNING_ENABLED`
stays `false`; the adapter's `execute` always returns
`requires_operator_approval` — there is no path that signs on its own.

**Step 6 — Ongoing operation.** Position health runs every 5 minutes
(alerts only, never exits). A paused strategy still allows
withdrawals. Resume after a pause requires both attestations
(`marketsRevalidated: true` + `reconciliationClean: true`) — see
`docs/PHASE-7.md` §6.

### 3c. Morpho flashloan-assisted helper contract — NOT built (future build)

Status: **design-only**. The adapter enforces the invariants and
rejects leveraged attempts; a compliant request returns `not_ready`
("No flashloan-assisted helper contract is built or deployed").
Do not present this path as available.

Requirements for the future build (same treatment as the Phase 6 arb
executor):

1. A dedicated helper contract: Morpho Blue `flashLoan` callback
   (0 fee on the singleton) **or** Aave flash loan as the source;
   allowlisted DEX swap dispatch for the operator's funding asset →
   loan token; `supply` to Morpho; repayment-source check on-chain
   before the supply leg settles.
2. Hard invariants enforced structurally: no Morpho borrow, no
   `supplyCollateral`, no looping; repayment from operator funds /
   the same-tx swap leg only, never from a Morpho debt position;
   flash-loan token equals the loan token; single-transaction
   atomicity.
3. Owner-pausable + reentrancy guard; allowlisted routers/tokens
   only (same verified set as §3a).
4. Full Foundry tests including fork tests against live Morpho Blue
   + live routers, mirroring Phase 6.
5. Deployment, Basescan verification, and Worker/scanner wiring
   following §3a steps 3–8, with its own operator approval at each
   gate flip. Direct supply (§3b) remains the only live Morpho path
   until then.

## 4. First-execution verification (applies to both new strategies)

Before any routine operation, the first execution of each strategy
must be verified end to end, in order:

1. Proposal prepared with a passed exact simulation and a fresh quote.
2. Worker validation passes with no reasons (check the recorded
   `reasons` array is empty — a pass with warnings does not exist;
   validation is boolean).
3. Operator approves manually through the wallet-signature flow
   (auto-signing off).
4. Receipt verifies: status 1, correct target contract, calldata
   matches the proposal, expected event present (`ArbitrageExecuted`
   for arb; Morpho Blue emits no events, so a supply is confirmed by
   an on-chain `position()` read instead).
5. History records the full lifecycle to `confirmed` (or `failed`
   with `failureReason` + actual gas); realized P/L is recorded only
   when known in USD, otherwise left `null` — never guessed.
6. For Morpho: the position record is reconciled on-chain (shares
   filled in from `position()`; until then `sharesUnverified: true`
   must be visible, not hidden).
7. The operator reviews the verified result before any second
   execution is approved.

## 5. Verification commands (re-run before any deploy)

```bash
npm run check            # Worker static safety gate — must PASS
npm test                 # Worker — last verified 2026-11-29: 383 pass, 0 fail (any-market mode)
cd scanner && npm run check && npm test
                         # Scanner — last verified 2026-11-29: 153 pass, 1 skip, 0 fail (any-market mode)
cd contracts && forge build && forge test
                         # last verified 2026-11-29: 30 pass, 0 fail, 1 skipped
forge test --match-contract DexArbitrageExecutorForkTest \
  --fork-url https://base.nodely.dev
                         # last verified 2026-11-29: 7 pass, 0 fail (read-only fork)
git diff --check         # must be clean
```

Also verify the gates are still as §1 records them before deploying:
`grep -E "ENABLED" wrangler.jsonc scanner/.env.example`.

## 6. Remaining manual steps requiring operator approval (in order)

1. Approve the DexArbitrageExecutor deployment (owner key, Base
   mainnet) — §3a step 3.
2. Approve Basescan verification — §3a step 4.
3. Approve each owner route registration — §3a step 5.
4. Approve recording the deployed address in code/config + Worker
   deploy — §3a step 6.
5. Confirm the `simulateArbExecutorCall` run against the deployed
   address (§3a step 7) and approve enabling
   `DEX_ARBITRAGE_PREPARE_ENABLED` — §3a step 8.1.
6. Review and manually approve the first arb execution — §3a step 8.2.
7. Approve enabling `DEX_ARBITRAGE_EXECUTION_ENABLED` — §3a step 8.3.
8. Worker Morpho-allowlist wiring fix — **done** (was a Phase 13
   blocker; fixed — see §3b step 0). No operator approval is still
   needed for this item.
9. Choose the Morpho mode (allowlist per-market review, or open mode `MORPHO_ALLOW_ANY_MARKET=true`) and approve each loan token — §3b steps 1–2.
10. Perform the out-of-band funding + ERC20 allowance to Morpho Blue
    — §3b step 3.
11. Approve enabling `MORPHO_PREPARE_ENABLED` — §3b step 5a.
12. Review and manually approve the first Morpho supply — §3b step 5b.
13. Approve enabling `MORPHO_EXECUTION_ENABLED` — §3b step 5c.
14. (Future) Approve the flashloan-assisted helper contract build,
    deployment, and its own gate flips — §3c.
15. (Ongoing) Live end-to-end wallet walkthroughs, the Google
    sign-in live test, and the exposed GitLab token replacement
    remain the owner's open items from earlier phases and are not
    covered by this document.

No step above may be skipped, reordered to flip a gate before its
prerequisites, or performed by the AI Director, the Manager, or any
automated job. Each flip is a deliberate operator decision, recorded
in the operations log when made.
