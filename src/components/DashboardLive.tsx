"use client";
import { useCallback, useEffect, useState } from "react";
import BrowserPanel, { type Power, type Status } from "@/components/BrowserPanel";

// Dashboard live section: owns the SINGLE status/power fetch for the whole
// dashboard. The browser panel and the stat cards below are both rendered
// from this one `status` object, so they can never contradict each other
// (previously the "Active sessions" card was a static placeholder that said
// "No browser is running" even while the panel showed a running browser).

const iconProps = {
  width: 18,
  height: 18,
  viewBox: "0 0 24 24",
  fill: "none",
  stroke: "white",
  strokeWidth: 2,
  strokeLinecap: "round",
  strokeLinejoin: "round",
  "aria-hidden": true,
} as const;

export default function DashboardLive() {
  const [status, setStatus] = useState<Status | null>(null);
  const [power, setPower] = useState<Power | null>(null);

  const load = useCallback(async () => {
    try {
      const res = await fetch("/api/browser/status");
      if (res.ok) setStatus(await res.json());
    } catch {
      // leave status as-is; the dashboard keeps its last honest state
    }
    try {
      const res = await fetch("/api/host/power");
      if (res.ok) setPower(await res.json());
    } catch {
      // power state unknown — the panel simply shows no backup-host section
    }
  }, []);

  useEffect(() => {
    load();
    const t = setInterval(load, 15000);
    return () => clearInterval(t);
  }, [load]);

  const profiles = status?.profiles ?? [];
  const runningProfiles = profiles.filter((p) => p.running);

  const cards = [
    {
      title: "My browser profiles",
      value: status ? String(profiles.length) : "—",
      note: !status
        ? "Checking…"
        : profiles.length === 0
          ? "No profiles yet"
          : profiles.map((p) => p.name).join(", "),
      icon: (
        <svg {...iconProps}>
          <rect x="3" y="4" width="18" height="16" rx="2" />
          <path d="M3 9h18" />
          <path d="M6.5 6.5h.01M9.5 6.5h.01" />
        </svg>
      ),
    },
    {
      title: "Active sessions",
      value: status ? String(runningProfiles.length) : "—",
      note: !status
        ? "Checking…"
        : runningProfiles.length === 0
          ? "No browser is running"
          : runningProfiles.map((p) => p.name).join(", "),
      icon: (
        <svg {...iconProps}>
          <circle cx="12" cy="12" r="9" />
          <path d="M10 8.5v7l6-3.5z" />
        </svg>
      ),
    },
    {
      title: "Shared with me",
      value: "—",
      note: "Sharing arrives in Phase 2",
      icon: (
        <svg {...iconProps}>
          <circle cx="9" cy="8" r="3.5" />
          <path d="M2.5 20c.8-3.2 3.4-5 6.5-5s5.7 1.8 6.5 5" />
          <path d="M16 4.6a3.5 3.5 0 0 1 0 6.8M21.5 20c-.5-2-1.7-3.5-3.5-4.3" />
        </svg>
      ),
    },
    {
      title: "Pending invitations",
      value: "—",
      note: "Sharing arrives in Phase 2",
      icon: (
        <svg {...iconProps}>
          <rect x="3" y="5" width="18" height="14" rx="2" />
          <path d="m3 7 9 6 9-6" />
        </svg>
      ),
    },
  ];

  return (
    <>
      {/* Live browser panel (real status + start/stop) */}
      <BrowserPanel status={status} power={power} refresh={load} />

      {/* Stat cards — profiles/sessions derive from the SAME status object
          as the panel above; sharing cards remain honest placeholders. */}
      <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
        {cards.map((c) => (
          <div key={c.title} className="glass rounded-2xl p-5">
            <div className="flex items-center justify-between">
              <p className="text-sm text-[#B7C0D8]">{c.title}</p>
              <span className="flex h-9 w-9 items-center justify-center rounded-xl bg-[#1E2A47]">{c.icon}</span>
            </div>
            <p className="font-display mt-3 text-4xl font-extrabold text-white">{c.value}</p>
            <p className="mt-1.5 text-xs text-[#8F99B5]">{c.note}</p>
          </div>
        ))}
      </div>

      {/* Floating host status (real data from the same status fetch). */}
      {status && (
        <div
          role="status"
          className="float-c fixed bottom-5 right-5 z-40 flex max-w-[calc(100%-2.5rem)] items-center gap-3 rounded-2xl bg-[#EEF1FA] px-4 py-3 text-[#0D1220] shadow-[0_24px_60px_rgba(3,6,15,0.6)]"
        >
          <span className={`h-2.5 w-2.5 shrink-0 rounded-full ${status.hostOnline ? "bg-[#14A37F]" : "bg-[#D93A4A]"}`} />
          <span className="text-sm font-semibold">
            {status.hostOnline ? "PC online" : "PC offline"}
            <span className="font-normal text-[#3C4663]">
              {status.hostOnline
                ? `, ${runningProfiles.length} of ${profiles.length} browsers running`
                : ", start the host on your PC"}
            </span>
          </span>
        </div>
      )}
    </>
  );
}
