import { useState } from "react";
import { Radio, RefreshCw } from "lucide-react";

type RpcCheck = { name: string; endpoint: string; chain?: string; ok: boolean; message?: string };

export default function PublicRpcStatus() {
  const [checks, setChecks] = useState<RpcCheck[]>([]);
  const [checking, setChecking] = useState(false);
  const [error, setError] = useState("");

  const verify = async () => {
    setChecking(true);
    setError("");
    try {
      const response = await fetch("/api/rpc-status");
      if (!response.ok) throw new Error("The RPC status service is unavailable.");
      setChecks(await response.json() as RpcCheck[]);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "RPC verification failed.");
    } finally {
      setChecking(false);
    }
  };

  return <section className="rounded-xl border border-cyan-300/15 bg-[#0b1013] p-4">
    <div className="flex flex-wrap items-center justify-between gap-3"><div><h2 className="font-mono text-xs font-bold"><Radio size={14} className="mr-2 inline text-cyan-300"/>PUBLIC MAINNET RPCS</h2><p className="mt-1 text-[10px] text-slate-500">Checks live JSON-RPC responses and verifies each chain identity.</p></div><button onClick={() => void verify()} disabled={checking} className="flex items-center gap-2 rounded border border-cyan-300/20 px-3 py-2 font-mono text-[9px] text-cyan-100 disabled:opacity-50"><RefreshCw size={12} className={checking ? "animate-spin" : ""}/>{checking ? "CHECKING…" : "VERIFY RPCS"}</button></div>
    {error && <p role="alert" className="mt-3 font-mono text-[10px] text-rose-200">{error}</p>}
    {checks.length > 0 && <div className="mt-3 grid gap-2 sm:grid-cols-2">{checks.map(check => <div key={check.name} className="rounded border border-white/[.06] bg-white/[.02] p-3"><div className={`font-mono text-[10px] ${check.ok ? "text-emerald-200" : "text-rose-200"}`}>{check.ok ? "● ONLINE" : "● FAILED"} · {check.name}</div><div className="mt-1 font-mono text-[9px] text-slate-400">{check.endpoint}{check.chain ? ` · ${check.chain}` : ""}{check.message ? ` · ${check.message}` : ""}</div></div>)}</div>}
  </section>;
}
