import { useEffect, useState } from "react";
import ConnectionPanel from "@/components/ConnectionPanel";
import { Activity, ArrowDownLeft, ArrowUpRight, Bot, ChevronDown, CircleHelp, Cpu, ExternalLink, Gauge, Layers3, Menu, MessageCircle, Plus, Radio, Send, Settings2, ShieldAlert, Sparkles, Wallet, X, Zap } from "lucide-react";

const tokensByChain = {
  Solana: [
    { symbol: "USDC", name: "USD Coin", address: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v", price: "$1.00", color: "text-sky-300 bg-sky-300/10" },
    { symbol: "USDT", name: "Tether USD", address: "Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB", price: "$1.00", color: "text-emerald-300 bg-emerald-300/10" },
    { symbol: "JUP", name: "Jupiter", address: "JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN", price: "$0.84", color: "text-violet-300 bg-violet-300/10" },
    { symbol: "BONK", name: "Bonk", address: "Verify mint before enabling", price: "—", color: "text-amber-200 bg-amber-200/10" },
    { symbol: "PYTH", name: "Pyth Network", address: "Verify mint before enabling", price: "—", color: "text-cyan-200 bg-cyan-200/10" },
  ],
  Base: [
    { symbol: "USDC", name: "USD Coin", address: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", price: "$1.00", color: "text-sky-300 bg-sky-300/10" },
    { symbol: "USDbC", name: "Bridged USD Coin", address: "0xd9aAEc86B65D86f6A7B5B1b0c42FFA531710b6CA", price: "$1.00", color: "text-blue-200 bg-blue-200/10" },
    { symbol: "USDT", name: "Tether USD", address: "0xfde4C96c8593536E31F229EA8f37b2ADa2699bb2", price: "$1.00", color: "text-emerald-300 bg-emerald-300/10" },
    { symbol: "DAI", name: "Dai Stablecoin", address: "0x50c5725949A6F0c72E6C4a641F24049A917DB0Cb", price: "$1.00", color: "text-amber-200 bg-amber-200/10" },
    { symbol: "cbBTC", name: "Coinbase Wrapped BTC", address: "0xcbB7C0000aB88B473b1f5aFe4a6A2b8CBbb0eE4", price: "—", color: "text-orange-200 bg-orange-200/10" },
  ],
};
const routes = {
  Solana: [["SOL / USDC", "Orca ↔ Raydium", "+0.42%", "0.68%", "HIGH"], ["SOL / JUP", "Meteora ↔ Orca", "+0.28%", "0.51%", "MED"], ["SOL / BONK", "Raydium ↔ Jupiter", "+0.11%", "0.31%", "LOW"]],
  Base: [["WETH / USDC", "Aerodrome ↔ Uniswap", "+0.39%", "0.74%", "HIGH"], ["WETH / DAI", "Uniswap ↔ BaseSwap", "+0.26%", "0.53%", "MED"], ["WETH / cbBTC", "Aerodrome ↔ Uniswap", "+0.14%", "0.36%", "LOW"]],
};
const agents = [
  { name: "MANAGER", role: "ORCHESTRATOR · CLOUDFLARE", icon: Bot, color: "text-emerald-300", activity: "Routing worker instructions" },
  { name: "SCANNER", role: "SOLANA + BASE FEEDS", icon: Radio, color: "text-cyan-300", activity: "Watching liquidity pools" },
  { name: "ASSESSOR", role: "EDGE + COST ANALYSIS", icon: Gauge, color: "text-violet-300", activity: "Evaluating price divergence" },
  { name: "EXECUTOR", role: "JUPITER · AAVE", icon: Zap, color: "text-amber-200", activity: "Mainnet execution disabled" },
];
const initialEvents = [
  { agent: "SCANNER", message: "Solana pools refreshed · 24 venues checked", time: "00:00:02", color: "bg-cyan-300" },
  { agent: "ASSESSOR", message: "SOL / USDC price divergence flagged for review", time: "00:00:11", color: "bg-violet-300" },
  { agent: "MANAGER", message: "Execution remains locked pending protocol integrations", time: "00:00:18", color: "bg-emerald-300" },
];

function Index() {
  const [network, setNetwork] = useState<"Solana" | "Base">("Solana");
  const [tokens, setTokens] = useState(tokensByChain);
  const [showAdd, setShowAdd] = useState(false);
  const [symbol, setSymbol] = useState("");
  const [address, setAddress] = useState("");
  const [events, setEvents] = useState(initialEvents);
  const [chat, setChat] = useState("");
  const [messages, setMessages] = useState<string[]>([]);
  const [running, setRunning] = useState(true);
  const [mobileMenu, setMobileMenu] = useState(false);
  const [activeRoute, setActiveRoute] = useState<string | null>(null);
  const [walletAddress, setWalletAddress] = useState<string | null>(null);
  const [walletError, setWalletError] = useState<string | null>(null);
  useEffect(() => {
    setWalletAddress(null);
    setWalletError(null);
  }, [network]);

  const selectNetwork = (chain: "Solana" | "Base") => {
    setNetwork(chain);
    setWalletAddress(null);
    setWalletError(null);
  };
  const connectWallet = async () => {
    setWalletError(null);
    try {
      if (network === "Base") {
        const ethereum = (window as Window & { ethereum?: { request: (args: { method: string; params?: unknown[] }) => Promise<unknown> } }).ethereum;
        if (!ethereum) throw new Error("No injected EVM wallet found. Install MetaMask or another Base-compatible wallet.");
        let chainId = await ethereum.request({ method: "eth_chainId" }) as string;
        if (chainId !== "0x2105") {
          await ethereum.request({ method: "wallet_switchEthereumChain", params: [{ chainId: "0x2105" }] });
          chainId = await ethereum.request({ method: "eth_chainId" }) as string;
        }
        if (chainId !== "0x2105") throw new Error("Wallet is not connected to Base mainnet.");
        const accounts = await ethereum.request({ method: "eth_requestAccounts" }) as string[];
        if (!accounts[0]) throw new Error("No account was returned by the wallet.");
        setWalletAddress(accounts[0]);
      } else {
        const rpcResponse = await fetch("https://api.mainnet-beta.solana.com", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "getGenesisHash" }),
        });
        if (!rpcResponse.ok) throw new Error("Could not verify the Solana mainnet RPC.");
        const rpcResult = await rpcResponse.json() as { result?: string };
        if (rpcResult.result !== "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp") throw new Error("RPC did not report the Solana mainnet genesis hash.");
        const solanaWindow = window as Window & { phantom?: { solana?: { connect: () => Promise<{ publicKey?: { toString: () => string } }>; publicKey?: { toString: () => string } } }; solana?: { connect: () => Promise<{ publicKey?: { toString: () => string } }>; publicKey?: { toString: () => string } } };
        const provider = solanaWindow.phantom?.solana ?? solanaWindow.solana;
        if (!provider) throw new Error("No injected Solana wallet found. Install Phantom or another Solana Wallet Standard wallet.");
        const result = await provider.connect();
        const publicKey = result.publicKey?.toString() ?? provider.publicKey?.toString();
        if (!publicKey) throw new Error("No public key was returned by the Solana wallet.");
        setWalletAddress(publicKey);
      }
    } catch (error) {
      setWalletError(error instanceof Error ? error.message : "Wallet connection failed.");
    }
  };
  const addToken = (event: React.FormEvent) => {
    event.preventDefault();
    if (!symbol.trim() || !address.trim()) return;
    const newToken = { symbol: symbol.trim().toUpperCase(), name: "Custom token", address: address.trim(), price: "—", color: "text-emerald-300 bg-emerald-300/10" };
    setTokens((current) => ({ ...current, [network]: [...current[network], newToken] }));
    setSymbol(""); setAddress(""); setShowAdd(false);
  };
  const sendMessage = (event: React.FormEvent) => {
    event.preventDefault();
    if (!chat.trim()) return;
    setMessages((items) => [...items, chat.trim()]);
    setEvents((items) => [{ agent: "MANAGER", message: `Directive received: ${chat.trim()}`, time: "JUST NOW", color: "bg-emerald-300" }, ...items]);
    setChat("");
  };
  const directAgent = (name: string) => setEvents((items) => [{ agent: "MANAGER", message: `Worker directive sent to ${name}`, time: "JUST NOW", color: "bg-emerald-300" }, ...items]);

  return <div className="min-h-screen bg-[#070a0d] text-slate-100 selection:bg-emerald-300/30">
    <div role="alert" className="relative z-50 border-b border-amber-300/30 bg-amber-300/10 px-4 py-3 text-center font-mono text-[11px] leading-relaxed text-amber-100">
      PROTOTYPE / SAMPLE DATA ONLY — This React preview is not connected to the Flashloan.Click liquidation backend. Market prices, route spreads and agent activity shown here are illustrative, not live, and cannot execute trades.{" "}
      <a href="https://flashloan.click" className="font-bold text-cyan-200 underline underline-offset-4">Open the backend-integrated Flashloan.Click console</a>.
    </div>
    <div className="pointer-events-none fixed inset-0 bg-[radial-gradient(ellipse_at_50%_0%,rgba(18,80,67,.18),transparent_55%)]" />
    <aside className={`${mobileMenu ? "translate-x-0" : "-translate-x-full"} fixed inset-y-0 left-0 z-40 flex w-[248px] flex-col border-r border-emerald-200/10 bg-[#080d10] px-4 py-5 transition-transform lg:translate-x-0`}>
      <div className="mb-8 flex items-center justify-between px-2"><div className="flex items-center gap-3"><div className="flex h-9 w-9 items-center justify-center rounded-lg border border-emerald-300/50 bg-emerald-300/10 text-emerald-200 shadow-[0_0_22px_rgba(34,201,152,.22)]"><Zap size={19} fill="currentColor"/></div><div><div className="font-mono text-sm font-bold tracking-[.13em]">FLASH<span className="text-emerald-300">EDGE</span></div><div className="mt-0.5 font-mono text-[9px] tracking-[.18em] text-slate-500">AGENTIC TRADING DESK</div></div></div><button className="lg:hidden" onClick={()=>setMobileMenu(false)}><X size={18}/></button></div>
      <div className="mb-2 px-3 font-mono text-[9px] tracking-[.2em] text-slate-600">// OPERATIONS</div>
      <nav className="space-y-1">{[[Activity,"COMMAND CENTER"],[Layers3,"TOKEN UNIVERSE"],[Bot,"AGENT CONTROL"],[Cpu,"ACTIVITY LOG"]].map(([Icon,label]:any,i)=><button key={label} onClick={()=>{const id=i===1?"watchlist":i===2?"agents":i===3?"activity":"top";document.getElementById(id)?.scrollIntoView({behavior:"smooth"});}} className={`flex w-full items-center gap-3 rounded-lg border px-3 py-2.5 text-left font-mono text-[10px] tracking-[.08em] ${i===0?"border-emerald-300/20 bg-emerald-300/[.07] text-emerald-100":"border-transparent text-slate-500 hover:border-white/10 hover:text-white"}`}><Icon size={15} className={i===0?"text-emerald-300":""}/>{label}</button>)}</nav>
      <div className="mb-2 mt-8 px-3 font-mono text-[9px] tracking-[.2em] text-slate-600">// MAINNET NETWORKS</div>
      <div className="space-y-2">{(["Solana","Base"] as const).map((chain)=><button key={chain} onClick={()=>selectNetwork(chain)} className={`flex w-full items-center gap-3 rounded-lg border px-3 py-2.5 font-mono text-[10px] tracking-widest ${network===chain?"border-emerald-300/25 bg-emerald-300/[.06] text-emerald-100":"border-transparent text-slate-500 hover:bg-white/[.03]"}`}><span className={`flex h-6 w-6 items-center justify-center rounded-md ${chain==="Solana"?"bg-violet-400/10 text-violet-300":"bg-blue-400/10 text-blue-300"}`}>{chain==="Solana"?"◎":"B"}</span><span className="flex-1 text-left">{chain.toUpperCase()}</span><span className="h-1.5 w-1.5 rounded-full bg-emerald-300 shadow-[0_0_8px_#22c998]"/></button>)}</div>
      <div className="mt-auto rounded-xl border border-amber-300/20 bg-amber-300/[.04] p-3"><div className="mb-2 flex items-center gap-2 font-mono text-[10px] text-amber-200"><ShieldAlert size={13}/> MAINNET · SETUP REQUIRED</div><p className="text-[10px] leading-relaxed text-slate-500">Wallet signing and tested, audited execution routes must be configured before live transactions.</p></div><button className="mt-3 flex items-center gap-3 rounded-lg px-3 py-3 text-left font-mono text-[10px] text-slate-500 hover:text-white"><Settings2 size={15}/> DESK SETTINGS <Wallet size={15} className="ml-auto"/></button>
    </aside>
    {mobileMenu&&<button aria-label="Close menu" onClick={()=>setMobileMenu(false)} className="fixed inset-0 z-30 bg-black/70 lg:hidden"/>}
    <main id="top" className="relative min-h-screen lg:pl-[248px]">
      <header className="sticky top-0 z-20 flex h-[58px] items-center justify-between border-b border-emerald-200/[.08] bg-[#070a0d]/90 px-4 backdrop-blur-xl sm:px-7"><div className="flex items-center gap-3"><button onClick={()=>setMobileMenu(true)} className="lg:hidden"><Menu size={18}/></button><span className="font-mono text-[10px] tracking-[.14em] text-slate-500">FEED</span><span className="text-slate-700">/</span><span className="font-mono text-[10px] tracking-[.14em]">OVERVIEW</span><span className="ml-2 hidden items-center gap-1.5 rounded border border-emerald-300/15 px-2 py-1 font-mono text-[9px] text-emerald-300 sm:flex"><span className="h-1.5 w-1.5 animate-pulse rounded-full bg-emerald-300"/> SYSTEM ONLINE</span></div><button onClick={connectWallet} className="flex items-center gap-2 rounded-md border border-white/10 bg-white/[.03] px-3 py-2 font-mono text-[9px] tracking-wider text-slate-300 hover:border-emerald-300/30"><Wallet size={13} className="text-emerald-300"/> {walletAddress ? `${walletAddress.slice(0, 6)}…${walletAddress.slice(-4)}` : `CONNECT ${network.toUpperCase()} WALLET`} <ChevronDown size={12}/></button></header>
      <div className="mx-auto max-w-[1500px] space-y-4 p-3 sm:p-5 lg:p-6">{walletError&&<div role="alert" className="rounded-lg border border-rose-300/20 bg-rose-300/[.05] px-4 py-2 font-mono text-[10px] text-rose-200">{walletError}</div>}<ConnectionPanel />
        <section className="relative overflow-hidden rounded-xl border border-emerald-300/20 bg-[#0b1114] p-5 shadow-[0_0_35px_rgba(12,117,90,.06)] sm:p-7"><div className="absolute inset-0 opacity-[.16]" style={{backgroundImage:"linear-gradient(rgba(105,242,196,.12) 1px,transparent 1px),linear-gradient(90deg,rgba(105,242,196,.12) 1px,transparent 1px)",backgroundSize:"28px 28px"}}/><div className="absolute -right-16 -top-24 h-72 w-72 rounded-full border border-emerald-300/10 shadow-[0_0_90px_rgba(18,190,145,.08)]"/><div className="relative flex flex-col justify-between gap-5 md:flex-row md:items-end"><div><div className="mb-2 flex items-center gap-2 font-mono text-[9px] tracking-[.22em] text-emerald-300"><span className="h-px w-5 bg-emerald-300"/> DUAL-CHAIN MARKET INTELLIGENCE</div><h1 className="font-mono text-2xl font-semibold tracking-[-.05em] sm:text-3xl">THE ARBITRAGE <span className="text-emerald-300">ENGINE</span></h1><p className="mt-3 max-w-xl text-xs leading-relaxed text-slate-400">Four specialized agents map liquidity, detect pricing dislocations, and assess atomic route economics across Solana and Base.</p></div><div className="flex items-center gap-3 rounded-lg border border-amber-300/20 bg-amber-300/[.045] px-4 py-3"><ShieldAlert size={17} className="text-amber-200"/><div><div className="font-mono text-[10px] font-bold tracking-wider text-amber-100">MAINNET PREP · SIGNING REQUIRED</div><div className="mt-1 text-[10px] text-slate-500">Configure and validate execution routes</div></div></div></div></section>
        <section className="grid grid-cols-2 gap-3 xl:grid-cols-4">{[{label:"REALIZED P&L · 24H",value:"$0.00",detail:"No executed trades",icon:ArrowUpRight,color:"text-emerald-300"},{label:"ROUTES FLAGGED",value:"03",detail:"Indicative · not executable",icon:Activity,color:"text-cyan-300"},{label:"FLASHLOAN ROUTES",value:"LOCKED",detail:"Protocol adapters not connected",icon:Zap,color:"text-amber-200"},{label:"AGENT UPTIME",value:running?"04 / 04":"PAUSED",detail:"Worker status · local display",icon:Cpu,color:"text-violet-300"}].map((item)=><div key={item.label} className="rounded-lg border border-white/[.08] bg-[#0b1013] p-4"><div className="flex items-center justify-between"><span className="font-mono text-[9px] tracking-[.12em] text-slate-500">{item.label}</span><item.icon size={14} className={item.color}/></div><div className={`mt-3 font-mono text-xl font-semibold tracking-tight ${item.value==="LOCKED"?"text-amber-100":"text-slate-100"}`}>{item.value}</div><div className="mt-1 text-[10px] text-slate-600">{item.detail}</div></div>)}</section>
        <section className="grid gap-4 xl:grid-cols-[1.65fr_1fr]">
          <div className="space-y-4">
            <div className="overflow-hidden rounded-xl border border-violet-300/20 bg-[#0b0e13] shadow-[0_0_28px_rgba(139,92,246,.045)]"><div className="flex flex-wrap items-center justify-between gap-3 border-b border-white/[.07] px-4 py-3"><div><div className="flex items-center gap-2 font-mono text-xs font-bold tracking-wider"><Activity size={15} className="text-emerald-300"/> ROUTE SCANNER <span className="rounded bg-emerald-300/10 px-1.5 py-1 text-[8px] text-emerald-200">LIVE FEEDS NOT CONNECTED</span></div><div className="mt-1 font-mono text-[9px] text-slate-600">Indicative sample data · actual quotes require RPC + DEX adapters</div></div><div className="flex rounded-md border border-white/[.08] p-0.5">{(["Solana","Base"] as const).map((chain)=><button key={chain} onClick={()=>{setNetwork(chain);setActiveRoute(null)}} className={`rounded px-3 py-1.5 font-mono text-[9px] tracking-wider ${network===chain?"bg-emerald-300/15 text-emerald-100":"text-slate-500"}`}>{chain.toUpperCase()}</button>)}</div></div>
              <div className="overflow-x-auto"><table className="w-full min-w-[580px] text-left"><thead><tr className="border-b border-white/[.05] font-mono text-[8px] tracking-[.16em] text-slate-600"><th className="px-4 py-3 font-normal">PAIR / VENUE</th><th className="px-3 py-3 font-normal">GROSS EDGE</th><th className="px-3 py-3 font-normal">NET EST.</th><th className="px-3 py-3 font-normal">SIGNAL</th><th className="px-4 py-3"></th></tr></thead><tbody>{routes[network].map((route,index)=><tr key={route[0]} className="border-b border-white/[.04] last:border-0 hover:bg-white/[.018]"><td className="px-4 py-3"><div className="font-mono text-[11px] font-bold">{route[0]}</div><div className="mt-1 text-[9px] text-slate-600">{route[1]} <span className="text-slate-700">·</span> {network==="Solana"?"Jupiter Lend SDK · adapter not connected":"Aave route · adapter not connected"}</div></td><td className="px-3 py-3 font-mono text-[10px] text-slate-300">{route[3]}</td><td className="px-3 py-3 font-mono text-[10px] font-bold text-emerald-300">{route[2]}</td><td className="px-3 py-3"><span className={`font-mono text-[8px] tracking-wider ${index===0?"text-emerald-300":index===1?"text-amber-200":"text-slate-500"}`}>◆ {route[4]}</span></td><td className="px-4 py-3 text-right"><button onClick={()=>setActiveRoute(activeRoute===route[0]?null:route[0])} className="rounded border border-violet-300/20 px-2 py-1.5 font-mono text-[8px] text-violet-200 hover:bg-violet-300/10">DETAILS</button></td></tr>)}</tbody></table></div>
              {activeRoute&&<div className="border-t border-amber-200/10 bg-amber-200/[.035] px-4 py-3 font-mono text-[9px] leading-relaxed text-amber-100/80"><ShieldAlert size={13} className="mr-2 inline text-amber-200"/>{activeRoute}: informational sample only. Live quotes, route construction and signing are not connected; no mainnet transaction can be sent from this desk.</div>}
              <div className="flex items-center gap-2 border-t border-white/[.06] px-4 py-2.5 font-mono text-[8px] text-slate-600"><CircleHelp size={12}/> Sample numbers are illustrative, not live market data or profit guarantees.</div>
            </div>
            <div id="watchlist" className="rounded-xl border border-cyan-300/15 bg-[#0b0e13]"><div className="flex flex-wrap items-center justify-between gap-3 border-b border-white/[.07] px-4 py-3"><div><div className="font-mono text-xs font-bold tracking-wider"><Layers3 size={14} className="mr-2 inline text-cyan-300"/>TOKEN UNIVERSE <span className="text-slate-600">/ {network.toUpperCase()}</span></div><div className="mt-1 font-mono text-[9px] text-slate-600">Base asset: {network==="Solana"?"SOL":"WETH"} · quote assets curated</div></div><button onClick={()=>setShowAdd(!showAdd)} className="flex items-center gap-1 rounded border border-white/10 px-2.5 py-1.5 font-mono text-[9px] text-slate-300 hover:border-cyan-300/30"><Plus size={12}/> ADD MINT</button></div>
              {showAdd&&<form onSubmit={addToken} className="grid gap-2 border-b border-white/[.07] bg-white/[.015] p-3 sm:grid-cols-[.6fr_1.4fr_auto]"><input required value={symbol} onChange={e=>setSymbol(e.target.value)} placeholder="SYMBOL" className="rounded border border-white/10 bg-[#070a0d] px-3 py-2 font-mono text-[10px] outline-none focus:border-cyan-300/40"/><input required value={address} onChange={e=>setAddress(e.target.value)} placeholder={network==="Solana"?"Solana mint address":"Base contract address"} className="rounded border border-white/10 bg-[#070a0d] px-3 py-2 font-mono text-[10px] outline-none focus:border-cyan-300/40"/><button className="rounded bg-cyan-300 px-3 py-2 font-mono text-[9px] font-bold text-[#07100f]">ADD TOKEN</button></form>}
              <div className="grid gap-2 p-3 sm:grid-cols-2">{tokens[network].map((token)=><div key={`${network}-${token.symbol}`} className="flex min-w-0 items-center gap-3 rounded-lg border border-white/[.05] bg-white/[.015] p-3"><span className={`flex h-8 w-8 shrink-0 items-center justify-center rounded-md font-mono text-[10px] font-bold ${token.color}`}>{token.symbol.slice(0,2)}</span><div className="min-w-0 flex-1"><div className="flex items-baseline justify-between gap-2"><span className="font-mono text-[10px] font-bold">{token.symbol}</span><span className="font-mono text-[10px] text-slate-300">{token.price}</span></div><div className="mt-1 truncate font-mono text-[8px] text-slate-600" title={token.address}>{token.name} · {token.address}</div></div></div>)}</div>
              <div className="border-t border-white/[.06] px-4 py-2 font-mono text-[8px] text-amber-100/70">Verify every mint/contract against the official issuer before enabling a mainnet route. USDbC is bridged legacy USDC.</div>
            </div>
          </div>
          <div className="space-y-4">
            <div id="agents" className="rounded-xl border border-emerald-300/15 bg-[#0b0e13]"><div className="flex items-center justify-between border-b border-white/[.07] px-4 py-3"><div><div className="font-mono text-xs font-bold tracking-wider"><Bot size={15} className="mr-2 inline text-emerald-300"/>AGENT MATRIX</div><div className="mt-1 font-mono text-[9px] text-slate-600">Cloudflare Workers · connection status unverified</div></div><button onClick={()=>setRunning(!running)} className={`rounded border px-2.5 py-1.5 font-mono text-[8px] ${running?"border-emerald-300/20 text-emerald-300":"border-amber-200/20 text-amber-200"}`}>{running?"● ACTIVE":"Ⅱ PAUSED"}</button></div><div className="divide-y divide-white/[.045]">{agents.map((agent)=><div key={agent.name} className="flex items-center gap-3 px-4 py-3"><div className={`flex h-8 w-8 items-center justify-center rounded-md border border-white/[.06] bg-white/[.02] ${agent.color}`}><agent.icon size={15}/></div><div className="min-w-0 flex-1"><div className="font-mono text-[9px] font-bold tracking-widest">{agent.name}</div><div className="mt-1 truncate font-mono text-[8px] text-slate-600">{agent.activity}</div></div><button onClick={()=>directAgent(agent.name)} title={`Direct ${agent.name}`} className="rounded p-1.5 text-slate-600 hover:bg-white/[.06] hover:text-white"><Settings2 size={13}/></button></div>)}</div><div className="border-t border-white/[.06] p-3"><form onSubmit={sendMessage} className="flex items-center gap-2 rounded-lg border border-white/[.08] bg-black/20 px-3 py-2"><MessageCircle size={13} className="shrink-0 text-emerald-300"/><input value={chat} onChange={e=>setChat(e.target.value)} placeholder="DIRECT MANAGER AGENT..." className="min-w-0 flex-1 bg-transparent font-mono text-[9px] outline-none placeholder:text-slate-700"/><button type="submit" className="text-slate-500 hover:text-emerald-300"><Send size={13}/></button></form>{messages.slice(-2).map((message,index)=><div key={`${message}-${index}`} className="mt-2 rounded bg-emerald-300/[.06] px-2 py-1.5 font-mono text-[9px] text-slate-300"><span className="text-emerald-300">YOU → MANAGER</span> {message}</div>)}</div></div>
            <div id="activity" className="rounded-xl border border-fuchsia-300/15 bg-[#0b0e13]"><div className="flex items-center justify-between border-b border-white/[.07] px-4 py-3"><div><div className="font-mono text-xs font-bold tracking-wider"><Radio size={14} className="mr-2 inline text-fuchsia-300"/>SIGNAL TAPE</div><div className="mt-1 font-mono text-[9px] text-slate-600">Local illustrative activity</div></div><button onClick={()=>setEvents([])} className="font-mono text-[8px] text-slate-600 hover:text-white">CLEAR</button></div><div className="space-y-3 p-4">{events.length?events.slice(0,5).map((event,index)=><div key={`${event.time}-${index}`} className="flex gap-2.5"><span className={`mt-1 h-1.5 w-1.5 shrink-0 rounded-full ${event.color} shadow-[0_0_7px_currentColor]`}/><div className="min-w-0 flex-1"><div className="font-mono text-[9px] leading-relaxed text-slate-300">{event.message}</div><div className="mt-1 font-mono text-[8px] text-slate-600">{event.agent} · {event.time}</div></div></div>):<div className="font-mono text-[9px] text-slate-600">NO RECENT SIGNALS</div>}</div></div>
            <div className="rounded-xl border border-violet-300/15 bg-violet-300/[.025] p-4"><div className="flex gap-3"><Sparkles size={15} className="mt-0.5 shrink-0 text-violet-200"/><div><div className="font-mono text-[10px] font-bold tracking-wider">ATOMICITY ≠ PROFIT</div><p className="mt-1.5 text-[10px] leading-relaxed text-slate-500">Flashloans require borrow, strategy, and repayment instructions in one atomic transaction. Jupiter Lend provides Solana flashloan instructions; Aave provides Base flashloans. Both still need tested swap instructions and an audited execution route.</p><button className="mt-2 font-mono text-[8px] text-violet-200">PROTOCOL NOTES <ExternalLink size={10} className="ml-1 inline"/></button></div></div></div>
          </div>
        </section>
        <footer className="flex flex-col justify-between gap-2 border-t border-white/[.07] py-3 font-mono text-[8px] tracking-wider text-slate-700 sm:flex-row"><span>FLASHEDGE · MAINNET CONNECTIONS</span><span>LIVE EXECUTION REQUIRES VALIDATED WALLET + AUDITED ROUTES</span></footer>
      </div>
    </main>
  </div>;
}

export default Index;
