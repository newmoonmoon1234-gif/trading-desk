# Flashloan.Click GitHub migration

This branch brings the existing Flashloan.Click / Base Liquidation command center into this repository under `liquidation/`, while preserving the Trading Desk prototype at the repository root.

## Imported

- Cloudflare Worker entry point, Durable Object agents, MCP endpoint, and domain modules.
- Existing static command-center HTML, JavaScript, styles, privacy and terms pages.
- Scanner runtime, strategy/execution modules, package manifests, lockfiles, and scanner tests.
- Worker configuration and deployment/security documentation.
- Core execution-validation, operator-wallet authorization, risk, proposal, and transaction lifecycle code.

## Deliberately not copied in this pass

- GitLab CI configuration (GitHub Actions needs a separately reviewed workflow).
- Binary font, image, and video assets from `liquidation/public`; the legacy dashboard may reference these assets until they are copied.
- Vendored dependencies under `contracts/lib/` and Foundry broadcast artifacts. Contract source/config files are present, but Foundry dependencies need to be restored with the documented dependency process before compiling contracts.
- The full Worker test suite under `liquidation/test/`; the highest-impact executor validation, operator auth, risk, and route tests are included. Scanner tests are included.

## Production safety

- This is a source migration branch only. It does not deploy, bind the production custom domain, alter Worker secrets, or change Durable Object state.
- Keep the existing production Worker `base-liquidation-command-center` serving `flashloan.click` until a reviewed GitHub build and a separate cutover plan are ready.
- Never commit `.env`, private keys, scanner data, API tokens, or Cloudflare secrets. Configure runtime secrets separately in Cloudflare.
- Preserve wallet-session authentication, operator-wallet authorization, proposal validation, fee/profit checks, idempotency, transaction receipt verification, and the emergency AUTO-disable path.
- Treat `LIVE_EXECUTION_ENABLED` and AUTO mode as separate controls. Do not enable AUTO as part of a UI migration.

## Next steps

1. Restore omitted static assets and Foundry dependencies, then compare the imported source tree against the GitLab project.
2. Run Worker and scanner test suites in a clean Node.js 22 environment.
3. Add GitHub Actions checks that validate but do not deploy.
4. Integrate the Trading Desk presentation with live `/api/status`, strategy, performance, and account APIs; never show sample balances as real account values.
5. Review the deployment configuration and secrets, then plan an explicitly approved Cloudflare cutover.