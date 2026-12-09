# Deployment: GitLab → Cloudflare Workers preview

## 1. Existing public GitLab project

The source repository is `https://gitlab.com/chadsmineracct/liquidation`. Keep its visibility **public**, as chosen by the project owner.

Never commit `.dev.vars`, `.env`, passwords, session secrets, private keys, RPC credentials, Graph API keys, signer tokens, or production credentials. These stay in local ignored files or Cloudflare Worker secrets.

## 2. Validate source

Use Node.js 22+ and Bun.

```bash
bun install
bun run check
bun run test
bun run types
```

## 3. Local secrets (development only)

No console password or session secret exists anymore — the console is
intentionally open (see §6). For local development, only scanner tokens are
needed when testing the push endpoints; keep them in local ignored files.

```dotenv
SCANNER_PREP_TOKEN=local-test-token
MONITOR_ADAPTER_TOKEN=local-test-token
BASE_RPC_URL=https://mainnet.base.org
```

## 4. Production Worker

The Worker is already deployed as `base-liquidation-command-center` with SQLite Durable Object namespaces for `ManagerAgent`, `MonitorAgent`, and `ExecutorAgent`.

The initial bootstrap kept both `workers.dev` and preview URLs disabled. The Worker is not publicly reachable through those URLs at this stage.

## 5. Production secrets

Set the production secrets from the project directory. Wrangler prompts for
values; do not put them in GitLab source or send them in chat.

```bash
bunx wrangler secret put SCANNER_PREP_TOKEN
bunx wrangler secret put MONITOR_ADAPTER_TOKEN
bunx wrangler secret put BASE_RPC_URL
```

`BASE_RPC_URL` is the Base RPC endpoint used for receipt verification and
fresh balance/pending-transaction checks; it is a secret, never a var. The
old `EXECUTION_ADAPTER_TOKEN` is retired with the signer-adapter model and
must not be set. There is no console password or session secret anymore.

## 6. No sign-in gate, no Cloudflare Access — owner's explicit choice

The console opens directly to the dashboard with no sign-in and no
Cloudflare Access in front of it. Do not reintroduce Access or any login
gate. Anyone with the URL can reach the dashboard and call the API, so treat
the URL as private: do not publish or link it publicly.

Note for the owner to reconcile: an earlier version of this document
described a provisioned owner-only Access app ("Flashloan.Click
Center — Owner Only") and enabled `workers.dev`/preview URLs on the
assumption that Access protected them. That Access app must not be relied
on, and if it is still attached to the Worker it should be removed or
detached by the owner, since the console is now intentionally open and
Access would reintroduce the sign-in blocker the owner removed.

## 7. Deploy

The committed Wrangler configuration enables the Worker's `workers.dev`
hostname and preview URLs. After syncing the latest `main` branch locally
and setting the production secrets, validate and deploy:

```bash
git pull --ff-only origin main
bun run check
bun run test
bunx wrangler deploy --dry-run
bunx wrangler deploy
```

The expected primary URL is:

`https://base-liquidation-command-center.mekajoshua5.workers.dev`

> Execution readiness is a separate document: `docs/EXECUTION-READINESS.md`
> is the canonical record of which strategies are discovery-live vs
> execution-authorized, the preserved gate configuration, the per-strategy
> readiness checklists, and the deployment/enablement steps for the DEX
> arbitrage executor and Morpho (including every step that needs explicit
> operator approval). Do not enable a strategy gate by following this
> runbook alone — follow `docs/EXECUTION-READINESS.md` §3 and §6.

## 8. Runtime expectations and safety

The monitor must report `NOT CONNECTED` until the real Aave scanner adapter is implemented and configured. Do not insert sample or fabricated liquidation candidates.

`LIVE_EXECUTION_ENABLED` is `true` (owner-enabled 2026-11-26): the approve endpoint is live, but execution still requires the owner's browser-wallet signature per transaction. The scanner push integration
remains separate work; this deployment does not constitute a live
liquidation bot. Execution in manual mode still requires the owner's
browser-wallet signature per transaction, and auto mode still requires the
scanner's local key plus Worker approval — neither is possible from the open
console alone.

## 9. Durable Object migrations

The first deploy created migration `v1` for the three SQLite-backed Agent classes. Never edit an already-applied migration. Add a new migration tag when adding Durable Object classes or changing storage migrations.
