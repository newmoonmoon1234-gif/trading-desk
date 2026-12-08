import { useState } from "react";
import { Activity, RefreshCw } from "lucide-react";

type RpcCheck = { name: string; ok: boolean; detail: string; latencyMs?: number };

export default function RpcStatus() {
  const [checks, setChecks] = useState<RpcCheck[]>([]);
  const [checkedAt, setCheckedAt] = useState("");
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");

  const runCheck = async () => {
    setLoading(true);
    setError("");
    try {
      const response = await fetch("/api/rpc-check");
      if (!response.ok) throw new Error("RPC check service is unavailable.");
      const data = await response.json() as { checks: RpcCheck[]; checkedAt: string };
      setChecks(data.checks);
      setCheckedAt(data.checkedAt);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "RPC check failed.");
    } finally {
      setLoading(false);
    }
  };

  return <section className="rounded-xl border border-cyan-300/15 bg-[#0b1013] p-4">
    <div className="flex flex-wrap items-center justify-between gap-3"><div><h2 className="font-mono text-xs font-bold tracking-wider"><Activity size={14} className="mr-2 inline text-cyan-300"/>PUBLIC MAINNET RPC</h2><p className="mt-1 text-[10px] text-slate-500">Solana · api.mainnet-beta.solana.com &nbsp;|&nbsp; Base · mainnet.base.org</p></div><button onClick={() => void runCheck()} disabled={loading} className="flex items-center gap-2 rounded border border-cyan-300/20 px-3 py-2 font-mono text-[9px] text-cyan-100 disabled:opacity-50"><RefreshCw size={12} className={loading ? "animate-spin" : ""}/>{loading ? "CHECKING…" : "TEST RPCS"}</button></div>
    {checks.length > 0 && <div className="mt-3 grid gap-2 sm:grid-cols-2">{checks.map(check => <div key={check.name} className="flex items-center justify-between rounded-lg border border-white/[.06] bg-white/[.02] px-3 py-2"><div><div className="font-mono text-[10px]">{check.name}</div><div className="mt-1 text-[9px] text-slate-500">{check.detail}</div></div><div className={`font-mono text-[9px] ${check.ok ? "text-emerald-300" : "text-rose-300"}`}>{check.ok ? `ONLINE · ${check.latencyMs} ms` : "OFFLINE"}</div></div>)}</div>}
    {error && <p role="alert" className="mt-3 text-[10px] text-rose-300">{error}</p>}
    {checkedAt && <p className="mt-2 font-mono text-[8px] text-slate-600">Last checked {new Date(checkedAt).toLocaleTimeString()}</p>}
  </section>;
}
