# Free-plan runtime and scanner setup

## Why the scanner moved out of Cloudflare

The previous deployment used Cloudflare Containers with a continuously running scanner. Cloudflare Containers have no Workers Free allocation and require Workers Paid. The scanner now runs as a short-lived GitHub Actions job every five minutes; the Cloudflare Worker receives the same scanner snapshots and proposals over HTTPS.

The repository is public, so GitHub-hosted standard runners are free for this workflow. This removes the Cloudflare Container compute, memory, and disk charges. It does not remove external RPC-provider quotas or any gas paid for an actual on-chain transaction.

## Required GitHub Actions secrets

In GitHub: **Settings → Secrets and variables → Actions → New repository secret**.

For manual Worker deployment, also add `CLOUDFLARE_API_TOKEN` with permission to edit Workers scripts and Durable Object bindings/migrations for this account. The deployment workflow is manual only; it never deploys automatically on every commit.

Add:
- `MONITOR_ADAPTER_TOKEN` — same value as the Cloudflare Worker secret.
- `SCANNER_PREP_TOKEN` — same value as the Cloudflare Worker secret.
- `BASE_RPC_URL` — optional; omit to use the public Base RPC default.
- `SOLIDRPC_API_KEY` — optional; needed only if the indexer endpoint requires it.
- `SOLIDRPC_RPC_URL` — optional; defaults to the SolidRPC Base endpoint.

Cloudflare does not allow reading secret values back through its API. If the original token values are no longer available, generate new random values and set each one in both Cloudflare Worker secrets and GitHub Actions secrets. Never paste secrets into source files or chat.

The workflow is in `.github/workflows/scanner.yml`. It runs every five minutes and can also be started manually from the Actions tab. It performs one scan and exits; it does not keep a runner alive.

## Execution safety

- `PREPARE_ENABLED=true`: Aave candidates can be prepared and shown in the dashboard for manual approval.
- `AUTO_SIGNING_ENABLED=false`: the GitHub runner cannot sign or broadcast automatically.
- DEX and Morpho preparation/execution remain disabled in the scanner workflow.
- Customer smart-wallet session-key automation is not yet implemented. The old private-key handoff is disabled and the dashboard no longer asks users to paste a private key.

## Cloudflare plan notes

The remaining Durable Objects are SQLite-backed. Cloudflare documents a Free allowance of 100,000 DO requests/day, 13,000 GB-seconds/day, 5 million SQL rows read/day, 100,000 rows written/day, and 5 GB stored data. Free-tier overages fail closed rather than becoming usage overages.

The Worker uses one Cron Trigger (one-minute cadence), within the Free account limit of five triggers. Workers Free includes 100,000 requests/day and 10 ms CPU per invocation. The AI binding uses GLM-4.7-Flash, which is eligible on Free; Workers AI includes 10,000 Neurons/day. On Workers Paid, usage beyond the AI allocation can be billed. If zero Cloudflare usage overages are a hard requirement, use the Workers Free plan after checking that other Workers in the same account do not depend on Paid-only features.

Cloudflare's account-wide plan and billing settings are not changed by this repository. Check the Cloudflare Billing and Workers AI usage dashboards before downgrading.

## Deploy the Worker UI

After adding `CLOUDFLARE_API_TOKEN` to GitHub Actions secrets, open **Actions → Deploy Worker (manual) → Run workflow**. The workflow runs the Worker checks and tests before calling `wrangler deploy`. The deployment applies migration v4, which deletes the retired ScannerContainer Durable Object namespace. The deploy workflow then separately deletes the exact Cloudflare Container application named base-liquidation-command-center-scannercontainer; removing a Container binding alone does not delete the application. The old namespace/container filesystem checkpoint is not migrated, so the GitHub Actions scanner performs its initial historical index build and persists progress in the rotating GitHub Actions cache.

The Worker deployment is intentionally manual. Do not enable automatic deploys until the PR checks and the GitHub Actions scanner are verified.
