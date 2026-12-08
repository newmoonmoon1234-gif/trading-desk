import { defineHandler } from "nitro";

const publicRpcs = [
  { name: "Solana Mainnet", url: "https://api.mainnet-beta.solana.com", request: { jsonrpc: "2.0", id: 1, method: "getGenesisHash" }, expected: "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp" },
  { name: "Base Mainnet", url: "https://mainnet.base.org", request: { jsonrpc: "2.0", id: 1, method: "eth_chainId", params: [] }, expected: "0x2105" },
];

export default defineHandler(async () => {
  const checks = await Promise.all(publicRpcs.map(async (rpc) => {
    const started = Date.now();
    try {
      const response = await fetch(rpc.url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(rpc.request),
        signal: AbortSignal.timeout(8000),
      });
      if (!response.ok) return { name: rpc.name, ok: false, detail: `HTTP ${response.status}` };
      const result = await response.json() as { result?: string; error?: { message?: string } };
      if (result.error) return { name: rpc.name, ok: false, detail: result.error.message ?? "RPC returned an error" };
      const ok = result.result === rpc.expected;
      return { name: rpc.name, ok, latencyMs: Date.now() - started, detail: ok ? "Mainnet verified" : "Unexpected network response" };
    } catch {
      return { name: rpc.name, ok: false, detail: "Request failed or timed out" };
    }
  }));
  return { checkedAt: new Date().toISOString(), checks };
});
