"use client";

import { useCallback, useEffect, useState } from "react";

// v27: one-click "Repair PC". The PC-side Repair Agent polls the site and
// runs a fixed repair script when asked — see /api/host/repair.

type Step = { name: string; ok: boolean; note?: string };
type RepairStatus = {
  paired: boolean;
  pairedByYou: boolean;
  agentLastSeenAt: string | null;
  request: { id: string; at: string } | null;
  result: { id: string; at: string; ok: boolean; steps: Step[] } | null;
  progress?: { id: string; at: string; steps: Step[]; current: string | null } | null;
};

function ago(iso: string | null | undefined): string {
  if (!iso) return "never";
  const s = Math.max(0, Math.round((Date.now() - Date.parse(iso)) / 1000));
  if (s < 60) return `${s}s ago`;
  if (s < 3600) return `${Math.round(s / 60)} min ago`;
  return new Date(iso).toLocaleString();
}

export default function RepairBox({ hostOnline }: { hostOnline: boolean }) {
  const [st, setSt] = useState<RepairStatus | null>(null);
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState("");
  const [newKey, setNewKey] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);

  const load = useCallback(async () => {
    try {
      const r = await fetch("/api/host/repair", { cache: "no-store" });
      if (r.ok) setSt(await r.json());
    } catch { /* keep last */ }
  }, []);

  const waiting = !!st?.request && (!st.result || st.result.id !== st.request.id);
  useEffect(() => {
    load();
    const t = setInterval(load, waiting ? 3000 : 30000);
    return () => clearInterval(t);
  }, [load, waiting]);

  async function requestRepair() {
    setBusy(true); setNote("");
    try {
      const r = await fetch("/api/host/repair", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ action: "request" }) });
      const j = await r.json().catch(() => ({}));
      setNote(r.ok ? (j.note || "Repair requested. Your PC picks it up within a minute.") : (j.error || "Repair could not be requested."));
    } catch { setNote("Repair could not be requested — check your internet."); }
    setBusy(false);
    load();
  }

  async function pair() {
    setBusy(true); setNote(""); setNewKey(null);
    try {
      const r = await fetch("/api/host/repair", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ action: "pair" }) });
      const j = await r.json().catch(() => ({}));
      if (r.ok && j.key) setNewKey(j.key); else setNote(j.error || "Pairing failed.");
    } catch { setNote("Pairing failed — check your internet."); }
    setBusy(false);
    load();
  }

  if (!st) return null;
  const agentAlive = !!st.agentLastSeenAt && Date.now() - Date.parse(st.agentLastSeenAt) < 3 * 60_000;

  return (
    <div className={`mt-4 rounded-2xl border px-4 py-3 ${hostOnline ? "border-white/10 bg-white/[0.03]" : "border-rose-400/30 bg-rose-400/[0.06]"}`}>
      <div className="flex flex-wrap items-center gap-3">
        <div className="min-w-0 flex-1">
          <p className="text-sm font-medium text-white">{hostOnline ? "PC repair" : "PC is offline — repair it from here"}</p>
          <p className="mt-0.5 text-xs text-[#8F99B5]">
            {!st.paired
              ? "Set up once: the Repair Agent on your PC lets this button restart WSL, the host and the tunnel."
              : agentAlive
                ? `Repair Agent online (checked in ${ago(st.agentLastSeenAt)}).`
                : `Repair Agent not answering (last seen ${ago(st.agentLastSeenAt)}) — the PC may be off, asleep or logged out.`}
          </p>
        </div>
        {st.paired ? (
          <button onClick={requestRepair} disabled={busy || waiting} className="btn btn-primary disabled:opacity-50">
            {waiting ? "Repairing…" : busy ? "Sending…" : "Repair PC"}
          </button>
        ) : (
          <button onClick={pair} disabled={busy} className="btn btn-light disabled:opacity-50">
            {busy ? "Working…" : "Set up repair"}
          </button>
        )}
      </div>

      {newKey && (
        <div className="mt-3 rounded-xl border border-amber-400/30 bg-amber-400/5 px-3 py-3">
          <p className="text-xs leading-relaxed text-amber-100">
            Your repair key — shown only once. Run <strong>SCB-Repair-Agent-Setup.bat</strong> on your PC and paste it when asked. Don&apos;t share it.
          </p>
          <div className="mt-2 flex flex-wrap items-center gap-2">
            <code className="min-w-0 flex-1 select-all break-all rounded-lg bg-black/40 px-3 py-2 font-mono text-xs text-amber-100">{newKey}</code>
            <button
              onClick={async () => { try { await navigator.clipboard.writeText(newKey); setCopied(true); setTimeout(() => setCopied(false), 2000); } catch { /* select manually */ } }}
              className="btn btn-ghost"
            >
              {copied ? "Copied" : "Copy"}
            </button>
          </div>
        </div>
      )}

      {waiting && st.request && (
        <div className="mt-2 text-xs">
          <p className="text-[#FFC764]">
            Requested {ago(st.request.at)}
            {st.progress ? " — your PC is repairing:" : " — waiting for your PC to pick it up (up to 1 minute)…"}
          </p>
          {st.progress && (
            <ul className="mt-1 space-y-0.5 text-[#B7C0D8]">
              {st.progress.steps.map((s, i) => (
                <li key={i}>{s.ok ? "✓" : "✗"} {s.name}{s.note ? ` — ${s.note}` : ""}</li>
              ))}
              {st.progress.current && (
                <li className="text-[#6FA8FF]"><span className="inline-block animate-pulse">●</span> {st.progress.current}</li>
              )}
            </ul>
          )}
        </div>
      )}
      {st.result && !waiting && (
        <div className="mt-2 text-xs">
          <p className={st.result.ok ? "text-[#7DEBC8]" : "text-rose-300"}>
            Last repair {ago(st.result.at)}: {st.result.ok ? "done, PC is back" : "finished with problems"}
          </p>
          <ul className="mt-1 space-y-0.5 text-[#B7C0D8]">
            {st.result.steps.map((s, i) => (
              <li key={i}>{s.ok ? "✓" : "✗"} {s.name}{s.note ? ` — ${s.note}` : ""}</li>
            ))}
          </ul>
        </div>
      )}
      {note && <p className="mt-2 text-xs text-zinc-300">{note}</p>}
      {st.paired && st.pairedByYou && (
        <button onClick={pair} disabled={busy} className="mt-2 text-[11px] text-[#8F99B5] underline-offset-2 hover:underline">
          Make a new repair key
        </button>
      )}
    </div>
  );
}
