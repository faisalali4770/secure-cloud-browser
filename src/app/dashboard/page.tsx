import DashboardLive from "@/components/DashboardLive";

// Dashboard — the live section (browser panel + stat cards) is rendered by
// DashboardLive, which fetches /api/browser/status ONCE and feeds both the
// panel and the cards from that single response, so the two can never
// contradict each other. The sharing cards stay honest "Phase 2"
// placeholders; nothing on this page is fake data presented as real.

const securityItems = [
  { label: "Change password", status: "Phase 1 remaining" },
  { label: "Two-factor authentication (TOTP + recovery codes)", status: "Phase 1 remaining" },
  { label: "Sign out all devices", status: "Backend helper ready · UI pending" }
];

export default function DashboardPage() {
  return (
    <section className="space-y-8 pb-16">
      {/* Header */}
      <div className="space-y-2 pb-2">
        <h1 className="text-4xl font-extrabold leading-none sm:text-5xl">Your browsers</h1>
        <p className="text-[#B7C0D8]">One Chrome per job, running on your PC. Logins stay saved when you stop one.</p>
      </div>

      {/* Live browser panel + stat cards (one shared status fetch) */}
      <DashboardLive />

      {/* Activity + security */}
      <div className="grid gap-4 lg:grid-cols-2">
        <div className="glass rounded-2xl p-6">
          <div className="flex items-center gap-2.5">
            <span className="flex h-9 w-9 items-center justify-center rounded-xl bg-[#1E2A47]">
              <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="white" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <path d="M3 12h4l2.5-6 4 12L16 12h5" />
              </svg>
            </span>
            <h2 className="font-semibold text-white">Recent activity</h2>
          </div>
          <div className="mt-4 rounded-2xl border border-dashed border-white/10 bg-white/[0.02] px-4 py-6 text-center">
            <p className="text-sm text-zinc-400">No activity yet.</p>
            <p className="mx-auto mt-1 max-w-sm text-xs leading-relaxed text-zinc-500">
              Logins, launches, shares and revokes will appear here from the append-only audit log.
            </p>
          </div>
        </div>

        <div className="glass rounded-2xl p-6">
          <div className="flex items-center gap-2.5">
            <span className="flex h-9 w-9 items-center justify-center rounded-xl bg-[#1E2A47]">
              <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="white" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <path d="M12 3l7 3v5c0 4.6-3 8.1-7 10-4-1.9-7-5.4-7-10V6z" />
                <path d="m9 12 2 2 4-4" />
              </svg>
            </span>
            <h2 className="font-semibold text-white">Security settings</h2>
          </div>
          <ul className="mt-4 divide-y divide-white/5">
            {securityItems.map((item) => (
              <li key={item.label} className="flex items-center justify-between gap-3 py-3">
                <span className="text-sm text-zinc-300">{item.label}</span>
                <span className="shrink-0 rounded-full border border-white/10 bg-white/5 px-2.5 py-0.5 text-[11px] font-medium text-zinc-400">
                  {item.status}
                </span>
              </li>
            ))}
          </ul>
        </div>
      </div>
    </section>
  );
}
