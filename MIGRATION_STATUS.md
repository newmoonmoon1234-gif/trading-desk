# Flashloan.Click GitHub migration

This branch imports the Flashloan.Click / Base Liquidation command center into this repository under `liquidation/`, preserving the existing Trading Desk prototype at the repository root.

## Imported and verified against the source tree

- Cloudflare Worker entry point, Durable Object agents, MCP endpoint, and domain modules.
- Existing static command-center HTML, JavaScript, styles, privacy and terms pages.
- Scanner runtime, strategy/execution modules, package manifests, lockfiles, and **all 64 Worker/scanner test files and test fixtures**.
- Worker configuration, deployment/security documentation, worker type definitions, and scanner runtime configuration.
- Core execution-validation, operator-wallet authorization, risk, proposal, transaction lifecycle, Solidity contracts, Foundry configuration, scripts, and contract tests.
- All 23 original binary public assets (self-hosted font, journey images, video posters, and MP4 clips) restored.
- Animated octopus agent visualization. It is decorative only; actual agent status and transaction states remain sourced from the backend.
- GitHub Actions CI workflow for Worker, scanner, Solidity, and React prototype build checks. It has no deployment job and requires no production secrets.

The source-tree comparison found all **135 relevant text/config/source/test files** plus all **23 binary public assets** in the imported scope. No source, scanner, test, contract, or relevant text-based public files in that scope remain missing.

## Deliberately not copied

- Vendored dependencies under `contracts/lib/` and Foundry broadcast artifacts. The new CI job fetches the five dependency revisions pinned in `foundry.lock` into the ephemeral runner and runs `forge build` / `forge test`; dependencies are not vendored into Git.
- The quarantined script under `contracts/quarantine/` and backup Solidity files were intentionally excluded.

## Trading Desk prototype status

The original React/Vite prototype remains at the repository root for design/reference continuity. Its token prices, route spreads, agent events, and activity feed include hardcoded prototype data and its wallet connection code is not the Flashloan.Click operator/session authorization flow. Do not treat those panels as live trading data or deploy that prototype as the production console. The canonical existing, backend-integrated command center is `liquidation/public/`; the new octopus and verified wallet-balance showcase are in that UI.

## Validation status

- Source-tree comparison: passed for the 135 relevant text/config/source/test files listed above.
- GitHub Actions run **passed** at commit `6846b7434ab7adc8d564131cc2ceea1edd20c48a`.
- Worker tests and static checks: **passed**.
- Scanner tests and syntax checks: **passed**.
- Solidity build and local Foundry unit tests: **passed** using the five exact revisions in `foundry.lock`. Fork tests are intentionally skipped unless a Base RPC URL is supplied.
- React/Vite prototype production build: **passed** (the UI remains clearly labeled sample-only).
- Production deployment: not performed.

## Production safety

- Read-only Cloudflare inspection on 2026-12-08 confirmed `flashloan.click` remains attached to `base-liquidation-command-center`, with the current deployment receiving 100% of traffic. The expected Durable Object classes, asset binding, and secret bindings are present; secret values were not read.
- The live `LIVE_EXECUTION_ENABLED`, DEX prepare/execute, and Morpho prepare/execute flags are currently `true`. This is existing production configuration, not a change from this branch. AUTO mode is separate state and was not inferred from these flags.
- Live Worker logs and traces are enabled, but query-string redaction is currently disabled in production. This branch sets `observability.redact_query_string: true` and adds a static check so a future approved deployment will redact request query strings from logs/traces. This change has **not** been applied to production.
- This is a source migration and UI enhancement branch only. It does not deploy, bind the production custom domain, alter Worker secrets, or change Durable Object state.
- Keep the existing production Worker `base-liquidation-command-center` serving `flashloan.click` until the green GitHub CI checks are reviewed, the React prototype is either integrated with real backend data or excluded from production, and a separate cutover is reviewed.
- Never commit `.env`, private keys, scanner data, API tokens, or Cloudflare secrets. Configure runtime secrets separately in Cloudflare.
- Preserve wallet-session authentication, operator-wallet authorization, proposal validation, fee/profit checks, idempotency, transaction receipt verification, and the emergency AUTO-disable path.
- Treat `LIVE_EXECUTION_ENABLED` and AUTO mode as separate controls. Do not enable AUTO as part of a UI migration.

## Next steps

1. Integrate the React Trading Desk prototype with real Liquidation APIs or keep it out of the production route; its sample-only notice is now visible.
2. Review the deployment configuration and Cloudflare bindings/secrets, then prepare a separate production cutover for approval.
