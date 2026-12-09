# DEX Venues — Verified Base Deployments (Phase 2)

**Verified:** 2026-11-29, Base mainnet (chain 8453), at block ~63,667,700
via public RPC (`https://base.nodely.dev`).
**Change 2026-11-29 (operator decision):** a fifth venue that
previously quoted here was removed from the strategy entirely — it
no longer quotes and has no venue entry in `scanner/venues.mjs`.
The strategy now runs on the four venues below; Curve stays
excluded (empty allowlist).

**Rule:** no address in this file is from memory. Every address below
was confirmed by at least one authoritative source (official docs or
the venue's own contract responses) AND by an on-chain check
(`eth_getCode` / `factory()` / `WETH9()` / a live `eth_call` quote).
An address that fails either leg is not used for quoting or trading.

**Liveness check:** the scanner re-verifies every quoting-critical
address with `getCode` each cycle (`verifyVenueDeployments` in
`scanner/venues.mjs`, mirroring the existing Uniswap router/quoter
check in `scanner/index.mjs`). A venue whose quoter or factory has no
code is skipped for that cycle, never quoted from stale config.

**Point-in-time quote evidence** (0.1 WETH → USDC, block ~63,667,700;
these are observations, not persistent spreads — spreads open and
close block to block):

| Venue | Best live quote (0.1 WETH → USDC) |
|---|---|
| Uniswap V3 (fee 500) | 164.063697 |
| PancakeSwap V3 (fee 100) | 164.164726 |
| Aerodrome V2 volatile | 164.071866 |
| Aerodrome Slipstream (tickSpacing 1) | 162.634773 |

## Tokens

| Token | Address | Decimals | Source |
|---|---|---|---|
| WETH | `0x4200000000000000000000000000000000000006` | 18 | Canonical Base WETH; returned as `WETH9()` by the Uniswap, PancakeSwap and Aerodrome Slipstream quoters on-chain 2026-11-29; also listed in Coinbase CDP Aerodrome docs (`docs.cdp.coinbase.com/coinbase-for-agents/wallet-mcp/plugins/aerodrome`). On-chain `symbol()`/`decimals()` confirmed. |
| USDC (native, Circle) | `0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913` | 6 | Circle official: `https://developers.circle.com/stablecoins/usdc-contract-addresses` (Base row) and `https://www.circle.com/blog/need-to-know-native-usdc-on-base`. Matches the repo's existing `scanner/index.mjs` constant. On-chain `symbol()`/`decimals()` confirmed 2026-11-29. |
| USDbC (bridged USDC) | `0xd9aAEc86B65D86f6A7B5B1b0c42FFA531710b6CA` | 6 | Circle official blog above (bridged USDC from Ethereum, token address listed). Matches the repo's existing `scanner/index.mjs` constant. On-chain `symbol()`/`decimals()` confirmed 2026-11-29. Also appears as a coin in Curve's Base `factory-stable-ng-8` pool (`api.curve.finance`). |

Do NOT use any other USDC address on Base. A USDC-looking address
typed from memory in an earlier message
(`0x833589fCD6eDb6E08f4c7D8B7f9Bf140E9c0b2f8c1d9e2c0d1f8e3b4c5d6e7f8`)
is NOT verified and is NOT used anywhere in this repo (confirmed by
grep 2026-11-29).

## Open mode — any pair of verified tokens (operator decision 2026-11-29)

By default the strategy evaluates only `ARB_PAIRS`
(`WETH/USDC`, `WETH/USDbC`). With the explicit operator opt-in
`ARB_ALLOW_ANY_PAIR=true` (scanner env `scanner/.env.example`,
Worker var `wrangler.jsonc`, default `false`), the scanner
evaluates **every pair of two different tokens from the table
above** — currently `WETH/USDC`, `WETH/USDbC`, and `USDC/USDbC`
(both directions of each). The Director may then recommend any of
them, and the Worker validator accepts any of them.

What open mode does NOT change:

- **The token set is fixed.** A new token (e.g. DAI, cbETH) is an
  operator/code action, never an agent choice: verify its address
  and decimals against official sources, add it to `TOKENS`
  (`scanner/venues.mjs`) and `ARB_TOKEN_ADDRESSES`
  (`src/domain/risk.js`), approve it on-chain
  (`setTokenApproval`), set its loan cap (`setMaxLoanAmount`),
  and register its routes (below). An unlisted token is rejected
  by the scanner (`evaluateRoundTrip` requires a `TOKENS` entry),
  by the Worker validator
  (`arbitrage_token_in/out_not_allowlisted`), and on-chain
  (`"Token not allowlisted"`).
- **Routers are still only the four verified ones** in the venue
  table above. A leg naming any other router is rejected by the
  Worker validator and reverts on-chain (`"Router not allowlisted"`).
- **Every trade still enforces** per-leg `minOut`, the whole-trade
  deadline, the per-token loan cap, the minimum net profit, the
  different-router legs rule, and the risk limits (min gross $10 /
  min net $2 / max trade $5,000 / max slippage 50 bps). Open mode
  changes which pairs may be *considered*, never what a trade
  must *prove*.
- **A newly chosen pair is not tradable until the owner registers
  it on-chain.** The executor contract needs no change for this:
  its owner admin functions are the mechanism. For a new pair
  (token A ↔ token B) and each venue leg the desk will trade, the
  owner sends, in order (each is one on-chain transaction, all
  `onlyOwner`):
  1. `setTokenApproval(A, true)` and `setTokenApproval(B, true)`
     — unless the token is already approved (WETH/USDC/USDbC are
     approved at deploy time).
  2. `setPairApproval(A, B, true)` and `setPairApproval(B, A, true)`
     — both directions, unless already approved.
  3. `setMaxLoanAmount(A, <cap>)` / `setMaxLoanAmount(B, <cap>)`
     — in the token's own smallest units, unless a cap already
     exists (WETH 3, USDC/USDbC 5,000 each at deploy time). A token
     with no cap has cap 0 and cannot be borrowed.
  4. `registerRoute(leg)` for each exact leg (router + kind +
     tokens + path/stable/factory) — the path bytes come from the
     scanner's `buildArbExecutorLeg` output for that pair/venue,
     never hand-typed. Verify each registration with `routeHash` +
     `approvedRoute` (see `docs/EXECUTION-READINESS.md` §3a step 5).
  Until all four steps are done for a pair, an execution naming it
  reverts (`"Leg pair not allowlisted"` / `"Route not approved"` /
  `"Loan above maximum"`), and the scanner's
  `simulateArbExecutorCall` eth_call reports the revert — the
  failure is visible before any gate is flipped, never live.

## Flash-loan source (shared with the liquidation path)

| Contract | Address | Source |
|---|---|---|
| Aave V3 Pool (Base) | `0xA238Dd80C259a72e81d7e4664a9801593F98d1c5` | Repo-wide constant; re-verified every scanner cycle via `AddressesProvider.getPool()` in `scanner/index.mjs`. Flash-loan premium 5 bps (`FLASHLOAN_PREMIUM_TOTAL() = 5`, read on-chain). |

## Uniswap V3 — QUOTING ENABLED

| Contract | Address | Source |
|---|---|---|
| QuoterV2 | `0x3d4e44Eb1374240CE5F1B871ab261CD16335B76a` | `docs.uniswap.org` Base deployments; Eco docs `docs.eco.com/.../uniswap-v3` (Base `quoterV2` row); repo's existing constant. On-chain: code 16,548 bytes; `factory()` returns `0x33128a8fC17869897dcE68Ed026d694621f6FDfD`; live `quoteExactInput` quotes confirmed (see table above). |
| SwapRouter02 | `0x2626664c2603336E57B271c5C0b26F421741e481` | Same sources (Base `swapRouter02` row); repo's existing constant; on-chain code 48,996 bytes; `getCode`-checked every scanner cycle already. |
| V3 Factory | `0x33128a8fC17869897dcE68Ed026d694621f6FDfD` | Same sources (Base `factory` row); on-chain code 49,072 bytes; `getPool` returns live WETH/USDC and WETH/USDbC pools at fees 100/500/3000/10000 with non-zero liquidity. |

Fee tiers on Base: 100 / 500 / 3000 / 10000. Quote ABI:
`quoteExactInput(bytes path, uint256 amountIn)` (path = token, fee,
token, …), called via `staticCall` — the same pattern the liquidation
scanner already uses.

## Aerodrome — QUOTING ENABLED (two pool systems, different quote math)

Aerodrome has TWO independent pool systems on Base. They must not be
confused: V2 constant-product pools quote via the Router's
`getAmountsOut`; Slipstream concentrated-liquidity pools quote via the
Slipstream QuoterV2 with **tickSpacing** (not fee) in the path.

### Aerodrome V2 (constant-product, stable/volatile)

| Contract | Address | Source |
|---|---|---|
| Router | `0xcF77a3Ba9A5CA399B7c97c74d54e5b1Beb874E43` | Aerodrome docs / Eco docs `docs.eco.com/.../aerodrome` (Base `router` row); Coinbase CDP Aerodrome plugin docs. On-chain: code 47,164 bytes; `getAmountsOut` live quotes confirmed (0.1 WETH → 164.071866 USDC volatile, 158.291344 stable). **The directive's address is CONFIRMED — it was unverified in Phase 0, it is verified now.** |
| PoolFactory (V2) | `0x420DD381b31aEf6683db6B902084cB0FFECe40Da` | Same sources (Base `poolFactory` row). On-chain: code 7,034 bytes; `allPoolsLength()` = 30,052; `getPool(WETH, USDC, false)` = `0xcDAC0d6c6C59727a65F871236188350531885C43` (volatile), `getPool(WETH, USDC, true)` = `0x3548029694fbB241D45FB24Ba0cd9c9d4E745f16` (stable) — both match the pools named in the CDP docs. |
| FactoryRegistry | `0x5C3F18F06CC09CA1910767A34a20F771039E37C0` | Aerodrome builder reference (`builddaily.io/resources/aerodrome`). On-chain code present (5,300 bytes). |

Route struct for `getAmountsOut`: `{ from, to, stable, factory }`
per hop. Note: the Router has NO `factory()` view function — do not
call it (it reverts); the V2 factory is the address above.

### Aerodrome Slipstream (concentrated liquidity, Uniswap V3 fork)

| Contract | Address | Source |
|---|---|---|
| CLFactory | `0x5e7BB104d84c7CB9B682AaC2F3d509f5F406809A` | `aerodrome-finance/slipstream` repo README (Base deployment table); DeepWiki slipstream deployment page. On-chain: code 9,918 bytes; the Slipstream QuoterV2's `factory()` returns exactly this address; `getPool(WETH, USDC, tickSpacing)` returns live pools (tickSpacing 1: `0xdbc6998296caA1652A810dc8D3BaF4A8294330f1`, liquidity 443,168,825,697,412). |
| QuoterV2 | `0x254cF9E1E6e233aa1AC962CB9B05b2cfeAaE15b0` | Same repo README. On-chain: code 13,870 bytes; `factory()` = CLFactory above; `WETH9()` = WETH. Live `quoteExactInput` confirmed **only with tickSpacing path encoding** (path = token, tickSpacing, token): tickSpacing 1 → 162.634773 USDC for 0.1 WETH. A fee-encoded path (500) reverts — Slipstream paths carry tickSpacing, not fee. `quoteExactInputSingle` with tickSpacing reverts on the public RPC used; the scanner uses path-based `quoteExactInput` only. |
| SwapRouter (CL) | `0xBE6D8f0d05cC4be24d5167a3eF062215bE6D18a5` | Same repo README. On-chain code present (19,818 bytes). Execution router — not used for quoting; Phase 6 must re-verify before routing a trade through it. |
| NonfungiblePositionManager | `0x827922686190790b37229fd06084350E74485b72` | Same repo README; CDP docs. On-chain code present. Not used by the scanner. |

Conflicting addresses seen in secondary sources, recorded not used:
a second CLFactory `0xf8f2eB4940CFE7d13603DDDD87f123820Fc061Ef` and a
second CL SwapRouter `0x698Cb2b6dd822994581fEa6eA4Fc755d1363A92F`
(both have code on-chain and return pools, per the Gauges V3
deployment notes) and `MixedQuoterV3`
`0xCd2A7D98e82D6107eac1828ce8DeAA6acB65b555` (code present, but its
`quoteExactInputSingle` call reverted in verification — interface
unconfirmed, not used). The scanner uses only the QuoterV2-verified
CLFactory above. If Aerodrome ships a newer CL factory, resolve it
via `FactoryRegistry` at runtime in a later phase — do not hardcode
the alternates.

Tick spacings with live WETH/USDC pools: 1, 10, 200 (60: no pool).
No WETH/USDbC Slipstream pools exist at any tick spacing.

## PancakeSwap V3 — QUOTING ENABLED

| Contract | Address | Source |
|---|---|---|
| V3 Factory (PoolDeployer) | `0x0BFbCF9fa4f9C56B0F40a671Ad40E0805A091865` | Eco docs `docs.eco.com/.../pancakeswap-v3` (Base `factory` row; same CREATE2 address on all chains). On-chain: code 10,304 bytes; `getPool` returns live WETH/USDC and WETH/USDbC pools at fees 100/500/2500/10000 (3000: no pool). |
| QuoterV2 | `0xB048Bbc1Ee6b733FFfCFb9e9CeF7375518e25997` | BSC QuoterV2 address published on BscScan (contract `0xB048Bbc1Ee6b733FFfCFb9e9CeF7375518e25997`, verified QuoterV2); PancakeSwap V3 uses deterministic CREATE2 deploys, so the same address is deployed on Base. **Verified on Base on-chain 2026-11-29:** code 8,331 bytes; `factory()` returns the PancakeSwap factory above; `WETH9()` = WETH; live `quoteExactInput` confirmed (0.1 WETH → 164.164726 USDC at fee 100, 164.054127 at fee 500). Same `quoteExactInput(bytes,uint256)` ABI as Uniswap V3. |
| SmartRouter | `0x678Aa4bF4E210cf2166753e054d5b7c31cc7fa86` | Eco docs (Base `smartRouter` row). On-chain code present (48,634 bytes). Execution router — not used for quoting. **Phase 6 note:** PancakeSwap's SmartRouter and SwapRouter take *different* `exactInputSingle` structs (per PancakeSwap integration notes) — the executor must use the SmartRouter struct for this address. |
| NonfungiblePositionManager | `0x46A15B0b27311cedF172AB29E4f4766fbE7F4364` | Eco docs (Base row). On-chain code present. Not used by the scanner. |

Fee tiers on Base: 100 / 500 / 2500 / 10000 (3000: no pool).
The 2500 tier (0.25%) is PancakeSwap-specific — Uniswap does
not have it.

## Curve — VERIFIED, BUT NO TRADABLE POOL FOR CURRENT PAIRS (excluded from live quoting)

| Contract | Address | Source |
|---|---|---|
| Stableswap-NG Factory | `0x6A8cbed756804B16E05E741eDaBd5cB544AE21bf` | Curve docs `https://docs.curve.finance/developer/integration/stableswap-ng` (Factory address). On-chain: code 8,858 bytes; `pool_count()` = 276; `pool_list(0)` returns a pool. |
| MetaRegistry / Views | not allowlisted | Curve docs name a Views contract `0xFF53042865dF617de4bB871bD0988E7B93439cCF` for quoting by pool address; it was not independently verified on Base and is not used. Pool-scoped `get_dy` is the quoting path. |

Pool verification via the official Curve API
(`https://api.curve.finance/api/getPools/base/factory-stable-ng`,
`.../factory-tricrypto`, `.../main`, read 2026-11-29):

- **USDC/USDbC stableswap-ng pool**
  `0xD4e59bfd7bCe4A5Bc1Ee12Ea930C7495831D6aeF` (coins USDbC/USDC,
  A=100, fee 0.4%, admin fee 50%) — **TVL ~$2.00**. Live `get_dy`
  confirmed on-chain (1000 USDbC → 0.945496 USDC: the pool is
  effectively empty; a 1000-unit quote already moves the price ~5%).
  **Not tradable — excluded.**
- **USDC/USDM pool** `0x63Eb7846642630456707C3efBb50A03c79B89D81` —
  TVL ~$1,407. Too thin and USDM is not an allowlisted token.
  Excluded.
- **Tricrypto pool** `0x6e53131F68a034873b6bFA15502aF094Ef0c5854`
  (crvUSD/tBTC/WETH, TVL ~$178,873) — holds WETH but has no USDC or
  USDbC leg, so it cannot price the allowlisted pairs. Excluded.
- **Main registry** (`.../main`): zero pools on Base.
- No other Base Curve pool holds a liquid USDC/USDbC/WETH pair.

The Curve adapter in `scanner/venues.mjs` implements pool-scoped
`get_dy(i, j, dx)` pricing (stableswap-ng, `int128` coin indices,
`exchange` for trading) but ships with an **empty pool allowlist**,
so Curve contributes no quotes until a pool with real liquidity for
an allowlisted pair is verified and added. Pricing is per-pool, never
venue-global — Curve has no single quoter or router.

## Repo address sweep (2026-11-29, follow-up)

Every other protocol address in the repo's own code was swept
(`scanner/*.mjs`, `src/`, `contracts/src/*.sol`, `wrangler.jsonc`):
the only addresses are the Aave Pool / AddressesProvider
(`0xe20fCBdBfFC4Dd138cE8b2E6FBb6CB49777ad64D`) / Oracle
(`0x2Cc0Fc26eD4563A5ce5e8bdcfe1A2878676Ae156`), the deployed sniper,
the operator, WETH/USDC/USDbC, the Base L1-fee predeploy
(`0x420000000000000000000000000000000000000F`), and the Uniswap
addresses above — all consistent with the live Base deployments, and
the scanner re-checks the Aave Pool address against the
AddressesProvider every cycle. **No Morpho contract addresses exist
anywhere in the repo yet** (Phase 3 must verify them from Morpho's
official Base deployments before use — none are recorded here).
The one wrong-address hazard found was `contracts/write_sniper.py`
(wrong Aave Pool + wrong USDC); it is quarantined in
`contracts/quarantine/` with a README — see that directory.

## Status summary

| Venue | Quoting | Trading (executor, Phase 6) | Notes |
|---|---|---|---|
| Uniswap V3 | enabled | router verified; executor built, not deployed (Phase 6) | |
| Aerodrome V2 | enabled | router verified; executor built, not deployed (Phase 6) | stable + volatile pools |
| Aerodrome Slipstream | enabled | Slipstream `exactInput` (deadline struct, tickSpacing paths) verified on fork; executor built, not deployed (Phase 6) | tickSpacing paths |
| PancakeSwap V3 | enabled | SmartRouter `exactInput` verified on fork; executor built, not deployed (Phase 6) | 2500 tier |
| Curve | **excluded — no liquid pool** | excluded | adapter ready, allowlist empty |
