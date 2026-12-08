import { useState } from "react";
import { Radio, RefreshCw } from "lucide-react";

type RpcCheck = { ok: boolean; endpoint: string; message: string };
type CheckResult = { solana: RpcCheck; base: RpcCheck };

export default function RpcHealthCheck() {
  const [result, setResult] = useState<CheckResult | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");

  const check = async () => {
    setLoading(true);
    setError("");
    try {
      const response = await fetch("/api/rpc-check");
      if (!response.ok) throw new Error("RPC health check failed.");
      setResult(await response.json() as CheckResult);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "RPC health check failed.");
    } finally {
      setLoading(false);
    }
  };

  return <section className="rounded-xl border border-cyan-300/15 bg-[#0b0e13] p-4">
    <div className="flex flex-wrap items-center justify-between gap-3"><div><div className="font-mono text-xs font-bold tracking-wider"><Radio size={14} className="mr-2 inline text-cyan-300"/>PUBLIC MAINNET RPC</div><p className="mt-1 font-mono text-[9px] text-slate-500">Solana + Base · request verification via server</p></div><button onClick={() => void check()} disabled={loading} className="flex items-center gap-2 rounded border border-cyan-300/20 px-3 py-2 font-mono text-[9px] text-cyan-100 disabled:opacity-50"><RefreshCw size={12} className={loading ? "animate-spin" : ""}/>{loading ? "TESTING…" : "TEST RPCS"}</button></div>
    {result && <div className="mt-3 grid gap-2 sm:grid-cols-2">{([result.solana, result.base]).map((rpc) => <div key={rpc.endpoint} className="rounded-lg border border-white/[.06] bg-white/[.02] p-3"><div className={`font-mono text-[10px] ${rpc.ok ? "text-emerald-300" : "text-rose-300"}`}>{rpc.ok ? "●" : "●"} {rpc.message}</div><div className="mt-1 break-all font-mono text-[8px] text-slate-500">{rpc.endpoint}</div></div>)}</div>}
    {error && <p role="alert" className="mt-3 font-mono text-[10px] text-rose-300">{error}</p>}
  </section>;
}
