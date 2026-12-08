# Flashloan.Click GitHub migration

This branch imports the Flashloan.Click / Base Liquidation command center into this repository under `liquidation/`, preserving the existing Trading Desk prototype at the repository root.

## Imported and verified against the source tree

- Cloudflare Worker entry point, Durable Object agents, MCP endpoint, and domain modules.
- Existing static command-center HTML, JavaScript, styles, privacy and terms pages.
- Scanner runtime, strategy/execution modules, package manifests, lockfiles, and **all 48 Worker/scanner test files and test fixtures**.
- Worker configuration, deployment/security documentation, worker type definitions, and scanner runtime configuration.
- Core execution-validation, operator-wallet authorization, risk, proposal, transaction lifecycle, Solidity contracts, Foundry configuration, scripts, and contract tests.
- A real-data balance showcase bound to the connected wallet's on-chain Base native balance. It intentionally does not invent USD equity, returns, or P&L.
- Animated octopus agent visualization. It is decorative only; actual agent status and transaction states remain sourced from the backend.
- GitHub Actions CI workflow for Worker and scanner tests/checks. It has no deployment job and requires no production secrets.

The source-tree comparison found all **135 relevant text/config/source/test files** in the imported scope. No source, scanner, test, contract, or relevant text-based public files in that scope remain missing.

## Deliberately not copied

- Binary font, image, and video assets from `liquidation/public`. Existing HTML may reference those files, so some media and font treatments will remain unavailable until these assets are migrated.
- Vendored dependencies under `contracts/lib/` and Foundry broadcast artifacts. Solidity source, config, scripts, and tests are imported, but Foundry build/test cannot be considered complete until dependencies are restored.
- The quarantined script under `contracts/quarantine/` and backup Solidity files were intentionally excluded.

## Validation status

- Source-tree comparison: passed for the 135 relevant text/config/source/test files listed above.
- GitHub Actions workflow: added; results are pending the first GitHub-hosted run.
- Local Worker/scanner test execution: not performed in this environment.
- Solidity compilation and Foundry tests: not run because vendored dependencies are intentionally not copied.
- Production deployment: not performed.

## Production safety

- This is a source migration and UI enhancement branch only. It does not deploy, bind the production custom domain, alter Worker secrets, or change Durable Object state.
- Keep the existing production Worker `base-liquidation-command-center` serving `flashloan.click` until the GitHub CI run passes, omitted runtime assets/dependencies are restored, and a separate cutover is reviewed.
- Never commit `.env`, private keys, scanner data, API tokens, or Cloudflare secrets. Configure runtime secrets separately in Cloudflare.
- Preserve wallet-session authentication, operator-wallet authorization, proposal validation, fee/profit checks, idempotency, transaction receipt verification, and the emergency AUTO-disable path.
- Treat `LIVE_EXECUTION_ENABLED` and AUTO mode as separate controls. Do not enable AUTO as part of a UI migration.

## Next steps

1. Restore the omitted public media assets and Foundry dependencies.
2. Review the first GitHub Actions run and fix any failing tests/checks.
3. Integrate or retire the Trading Desk prototype's sample-only panels so production screens consistently consume live Liquidation APIs.
4. Review the deployment configuration and Cloudflare bindings/secrets, then perform a separately approved production cutover.
