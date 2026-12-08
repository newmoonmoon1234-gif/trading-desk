// Supervises the single production scanner process on Cloudflare Containers.
// The Container performs discovery only: preparation and local signing stay off.
// Its filesystem is checkpointed periodically as a Durable Object Container snapshot.
import { DurableObject } from "cloudflare:workers";

const SCANNER_PORT = 8787;
const INACTIVITY_TIMEOUT_MS = 6 * 60 * 60 * 1000; // Cloudflare maximum: 6 hours.
const SNAPSHOT_INTERVAL_MS = 5 * 60 * 1000;
const RETRY_DELAY_MS = 30 * 1000;
const READY_ATTEMPTS = 40;

function safeError(error) {
  return String(error?.message || error || "unknown error").slice(0, 240);
}

export class ScannerContainer extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.env = env;
    this.starting = null;
    this.monitoring = null;

    // A Durable Object can restart while its Container is still running.
    // Reapply the inactivity timeout and reattach the monitor in that case.
    if (ctx.container?.running) {
      void ctx.blockConcurrencyWhile(async () => {
        try {
          await ctx.container.setInactivityTimeout(INACTIVITY_TIMEOUT_MS);
          this.observeExit();
        } catch (error) {
          console.error(JSON.stringify({ message: "scanner inactivity timeout restore failed", error: safeError(error) }));
        }
      });
    }
  }

  runtimeEnv() {
    const required = ["BASE_RPC_URL", "MONITOR_ADAPTER_TOKEN", "SCANNER_PREP_TOKEN"];
    const missing = required.filter((name) => !String(this.env[name] || "").trim());
    if (missing.length) throw new Error(`scanner_container_missing_secrets:${missing.join(",")}`);

    // Deliberately no operator signing credential and no auto-key handoff.
    // Aave proposal preparation is enabled so the Worker can validate
    // an unsigned transaction and present it for the operator's browser-wallet
    // signature. The container has no private signing credential and auto-signing stays off.
    return {
      BASE_RPC_URL: String(this.env.BASE_RPC_URL),
      SOLIDRPC_RPC_URL: String(this.env.SOLIDRPC_RPC_URL || this.env.BASE_RPC_URL || "https://base-rpc.publicnode.com"),
      SOLIDRPC_API_KEY: String(this.env.SOLIDRPC_API_KEY),
      COMMAND_CENTER_URL: String(this.env.COMMAND_CENTER_URL || "https://flashloan.click"),
      MONITOR_ADAPTER_TOKEN: String(this.env.MONITOR_ADAPTER_TOKEN),
      SCANNER_PREP_TOKEN: String(this.env.SCANNER_PREP_TOKEN),
      OPERATOR_ADDRESS: String(this.env.OPERATOR_ADDRESS || "0x6E57597d15E7069e60b2b98F136b1e109C23cBf2"),
      DEX_ARBITRAGE_EXECUTOR_ADDRESS: String(this.env.DEX_ARBITRAGE_EXECUTOR_ADDRESS || "0xd98c528da54284c47c5df4b23879c9516b1945aa"),
      CHAIN_ID: "8453",
      MAX_USERS: "1000",
      SCANNER_CONCURRENCY: "1",
      MAX_INDEX_LAG: "300",
      WATCH_HF: "1.15",
      ADAPTER_HOST: "0.0.0.0",
      ADAPTER_PORT: String(SCANNER_PORT),
      PREPARE_ENABLED: "true",
      AUTO_SIGNING_ENABLED: "false",
      DEX_ARBITRAGE_ENABLED: "true",
      ARB_ALLOW_ANY_PAIR: String(this.env.ARB_ALLOW_ANY_PAIR || "false"),
      ARB_PAIRS: String(this.env.ARB_PAIRS || "WETH/USDC,WETH/USDbC"),
      DEX_ARBITRAGE_PREPARE_ENABLED: "false",
      DEX_ARBITRAGE_EXECUTION_ENABLED: "false",
      MORPHO_ENABLED: "true",
      MORPHO_ALLOW_ANY_MARKET: String(this.env.MORPHO_ALLOW_ANY_MARKET || "false"),
      MORPHO_MARKET_ALLOWLIST: String(this.env.MORPHO_MARKET_ALLOWLIST || ""),
      MORPHO_APPROVED_ASSETS: String(this.env.MORPHO_APPROVED_ASSETS || ""),
      MORPHO_MAX_MARKETS_PER_CYCLE: "5",
      MORPHO_MARKET_REFRESH_MS: "300000",
      MORPHO_MIN_NET_YIELD_BPS: "50",
      MORPHO_MAX_SUPPLY_USD: "10000",
      MORPHO_PREPARE_ENABLED: "false",
      MORPHO_EXECUTION_ENABLED: "false",
      NODE_ENV: "production"
    };
  }

  observeExit() {
    const container = this.ctx.container;
    if (!container || this.monitoring) return;
    const monitored = container.monitor()
      .then(async () => {
        await this.writeRuntime({ status: "stopped", lastError: null });
        await this.ctx.storage.setAlarm(Date.now() + RETRY_DELAY_MS);
      })
      .catch(async (error) => {
        await this.writeRuntime({ status: "failed", lastError: safeError(error) });
        await this.ctx.storage.setAlarm(Date.now() + RETRY_DELAY_MS);
      })
      .finally(() => {
        if (this.monitoring === monitored) this.monitoring = null;
      });
    this.monitoring = monitored;
    this.ctx.waitUntil(monitored);
  }

  async writeRuntime(patch) {
    const previous = await this.ctx.storage.get("scannerRuntime") || {};
    await this.ctx.storage.put("scannerRuntime", {
      ...previous,
      ...patch,
      updatedAt: new Date().toISOString()
    });
  }

  async waitForHealth() {
    const port = this.ctx.container.getTcpPort(SCANNER_PORT);
    for (let attempt = 0; attempt < READY_ATTEMPTS; attempt += 1) {
      try {
        const response = await port.fetch("http://container/v1/health", {
          signal: AbortSignal.timeout(1500)
        });
        if (response.ok) return await response.json();
      } catch {
        // The process may still be starting; retry the health endpoint only.
      }
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
    throw new Error("scanner_container_health_timeout");
  }

  async ensureRunning() {
    if (this.starting) return this.starting;
    this.starting = this.startOrCheck().finally(() => {
      this.starting = null;
    });
    return this.starting;
  }

  async startOrCheck() {
    const container = this.ctx.container;
    if (!container) throw new Error("scanner_container_binding_unavailable");
    const image = container.images?.scanner;
    if (!image) throw new Error("scanner_container_image_unavailable");

    const env = this.runtimeEnv();
    if (container.running) {
      const [current, storedImage] = await Promise.all([
        container.inspect(),
        this.ctx.storage.get("scannerImage")
      ]);
      // inspect().image is empty for containers restored from a filesystem snapshot.
      // The persisted image marker covers that case and makes upgrades deterministic.
      const runningImage = current?.image || storedImage || null;
      if (runningImage && runningImage !== image) {
        await this.writeRuntime({ status: "updating", lastError: null });
        await container.destroy("scanner image updated");
        this.monitoring = null;
      }
    }

    if (!container.running) {
      const snapshot = await this.ctx.storage.get("scannerSnapshot");
      const snapshotImage = await this.ctx.storage.get("scannerSnapshotImage");
      const canRestore = Boolean(snapshot && snapshotImage === image);
      const options = canRestore
        ? { containerSnapshot: snapshot, enableInternet: true, env, instance: "standard-1" }
        : { image, instance: "standard-1", enableInternet: true, env };

      if (!canRestore && snapshot) {
        await this.ctx.storage.delete("scannerSnapshot");
        await this.ctx.storage.delete("scannerSnapshotImage");
      }
      container.start(options);
      await this.ctx.storage.put("scannerImage", image);
      await this.ctx.storage.put("scannerStartedAt", new Date().toISOString());
    }

    await container.setInactivityTimeout(INACTIVITY_TIMEOUT_MS);
    this.observeExit();

    try {
      const health = await this.waitForHealth();
      await this.writeRuntime({
        status: "running",
        scannerStatus: String(health?.status || "unknown"),
        cycleId: health?.cycleId || null,
        latestBlock: Number.isFinite(Number(health?.latestBlock)) ? Number(health.latestBlock) : null,
        indexedBlock: Number.isFinite(Number(health?.indexedBlock)) ? Number(health.indexedBlock) : null,
        lag: Number.isFinite(Number(health?.lag)) ? Number(health.lag) : null,
        uptimeSeconds: Number.isFinite(Number(health?.uptimeSeconds)) ? Number(health.uptimeSeconds) : null,
        lastError: null
      });
      await this.ctx.storage.setAlarm(Date.now() + SNAPSHOT_INTERVAL_MS);
      return await this.getStatus();
    } catch (error) {
      await this.writeRuntime({ status: "unhealthy", lastError: safeError(error) });
      await this.ctx.storage.setAlarm(Date.now() + RETRY_DELAY_MS);
      throw error;
    }
  }

  async getStatus() {
    const runtime = await this.ctx.storage.get("scannerRuntime") || {};
    const container = this.ctx.container;
    return {
      ...runtime,
      running: Boolean(container?.running),
      image: await this.ctx.storage.get("scannerImage") || null,
      startedAt: await this.ctx.storage.get("scannerStartedAt") || null
    };
  }

  async alarm() {
    const container = this.ctx.container;
    if (container?.running) {
      try {
        const snapshot = await container.snapshotContainer({ name: `scanner-checkpoint-${Date.now()}` });
        const image = await this.ctx.storage.get("scannerImage");
        await this.ctx.storage.put("scannerSnapshot", snapshot);
        await this.ctx.storage.put("scannerSnapshotImage", image);
        await this.writeRuntime({ snapshotAt: new Date().toISOString(), snapshotSizeBytes: snapshot.size || null });
      } catch (error) {
        await this.writeRuntime({ snapshotError: safeError(error) });
      }
    }

    try {
      await this.ensureRunning();
    } catch (error) {
      console.error(JSON.stringify({ message: "scanner alarm restart failed", error: safeError(error) }));
      await this.ctx.storage.setAlarm(Date.now() + RETRY_DELAY_MS);
    }
  }
}
