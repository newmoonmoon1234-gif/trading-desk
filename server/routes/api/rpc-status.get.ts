import { defineHandler } from "nitro";

const timeout = (ms: number) => AbortSignal.timeout(ms);

export default defineHandler(async () => {
  const [solana, base] = await Promise.allSettled([
    fetch("https://api.mainnet-beta.solana.com", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "getGenesisHash" }),
      signal: timeout(8000),
    }).then(async (response) => {
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const data = await response.json() as { result?: string; error?: unknown };
      if (data.result !== "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp" || data.error) throw new Error("Unexpected genesis hash");
      return { name: "Solana", endpoint: "api.mainnet-beta.solana.com", chain: "Mainnet-beta", ok: true };
    }),
    fetch("https://mainnet.base.org", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_chainId", params: [] }),
      signal: timeout(8000),
    }).then(async (response) => {
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const data = await response.json() as { result?: string; error?: unknown };
      if (data.result?.toLowerCase() !== "0x2105" || data.error) throw new Error("Unexpected chain ID");
      return { name: "Base", endpoint: "mainnet.base.org", chain: "Base mainnet (8453)", ok: true };
    }),
  ]);

  return [solana, base].map((result, index) => result.status === "fulfilled"
    ? result.value
    : { name: index === 0 ? "Solana" : "Base", endpoint: index === 0 ? "api.mainnet-beta.solana.com" : "mainnet.base.org", ok: false, message: result.reason instanceof Error ? result.reason.message : "RPC check failed." });
});
