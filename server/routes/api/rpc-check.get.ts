import { defineHandler } from "nitro";
import { createError } from "nitro/h3";

const callRpc = async (url: string, method: string) => {
  const response = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params: [] }),
    signal: AbortSignal.timeout(10000),
  });
  if (!response.ok) throw new Error(`RPC returned HTTP ${response.status}`);
  const result = await response.json() as { result?: unknown; error?: unknown };
  if (result.error || result.result === undefined) throw new Error("RPC returned an invalid JSON-RPC response.");
  return result.result;
};

export default defineHandler(async () => {
  const [solana, base] = await Promise.allSettled([
    callRpc("https://api.mainnet-beta.solana.com", "getGenesisHash"),
    callRpc("https://mainnet.base.org", "eth_chainId"),
  ]);
  const solanaOk = solana.status === "fulfilled" && solana.value === "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp";
  const baseOk = base.status === "fulfilled" && base.value === "0x2105";
  return {
    solana: { ok: solanaOk, endpoint: "https://api.mainnet-beta.solana.com", message: solanaOk ? "Solana mainnet verified" : solana.status === "rejected" ? "Solana RPC request failed" : "Unexpected Solana genesis hash" },
    base: { ok: baseOk, endpoint: "https://mainnet.base.org", message: baseOk ? "Base mainnet verified" : base.status === "rejected" ? "Base RPC request failed" : "Unexpected Base chain ID" },
  };
});
