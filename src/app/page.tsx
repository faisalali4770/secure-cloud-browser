// Home page — 2026-12 redesign. The floating windows on the right are an
// ILLUSTRATION of what the dashboard looks like (one browser per job),
// not live data.

const features = [
  {
    title: "Stays signed in",
    desc: "Stop a browser tonight, start it tomorrow. Cookies and tabs are saved in that profile on your PC."
  },
  {
    title: "Files go both ways",
    desc: "Drop an image in your PC folder and pick it in the browser. Downloads land back on your drive on their own."
  },
  {
    title: "One profile per job",
    desc: "Up to 10 separate Chromes, so your shop accounts never mix with your video accounts."
  }
];

function WinBar({ address }: { address: string }) {
  return (
    <div className="win-bar">
      <span className="win-dot bg-[#FF7A85]" />
      <span className="win-dot bg-[#FFC764]" />
      <span className="win-dot bg-[#4FE3B5]" />
      <span className="ml-2 truncate text-xs text-[#8F99B5]">{address}</span>
    </div>
  );
}

export default function LandingPage() {
  return (
    <section className="space-y-24 pb-6">
      {/* Hero */}
      <div className="flex flex-wrap items-center gap-12 pt-6">
        <div className="min-w-0 flex-[1_1_440px] space-y-7">
          <span className="inline-flex items-center gap-2.5 rounded-full bg-[#4FE3B5]/10 px-3.5 py-2 text-sm font-medium text-[#7DEBC8]">
            <span className="h-2 w-2 rounded-full bg-[#4FE3B5]" />
            Your PC is the server
          </span>
          <h1 className="text-5xl font-extrabold leading-[0.98] tracking-[-0.035em] sm:text-6xl lg:text-7xl">
            A browser for every job, open from anywhere.
          </h1>
          <p className="max-w-xl text-lg leading-relaxed text-[#B7C0D8]">
            Keep a separate Chrome for YouTube, Amazon, eBay and your AI tools. Each one stays signed in,
            runs on your own PC, and shares a folder with your drive.
          </p>
          <div className="flex flex-wrap gap-3">
            <a href="/dashboard" className="btn btn-primary px-7 py-4 text-base">Open my browsers</a>
            <a href="/register" className="btn btn-ghost px-7 py-4 text-base">Create account</a>
          </div>
        </div>

        {/* Floating windows (illustration) */}
        <div aria-hidden="true" className="relative h-[520px] min-w-0 flex-[1_1_520px] max-sm:hidden">
          <div className="float-b win absolute left-0 top-10 w-[290px]">
            <WinBar address="studio.youtube.com" />
            <div className="space-y-3 p-4">
              <div className="h-28 rounded-xl bg-gradient-to-br from-[#3A1D2E] to-[#5B2135]" />
              <div className="flex items-center justify-between">
                <span className="font-semibold">YouTube</span>
                <span className="text-xs text-[#7DEBC8]">Signed in</span>
              </div>
            </div>
          </div>

          <div className="float-a win absolute right-2 top-0 w-[310px]">
            <WinBar address="flow.google.com" />
            <div className="space-y-3 p-4">
              <div className="grid grid-cols-3 gap-2">
                <div className="h-16 rounded-lg bg-[#26345E]" />
                <div className="h-16 rounded-lg bg-[#2E2A5E]" />
                <div className="h-16 rounded-lg bg-[#1F4552]" />
              </div>
              <div className="flex items-center justify-between">
                <span className="font-semibold">Google Flow</span>
                <span className="text-xs text-[#7DEBC8]">Running</span>
              </div>
            </div>
          </div>

          <div className="float-c win absolute left-36 top-[290px] w-[280px]">
            <WinBar address="ebay.com" />
            <div className="flex items-center justify-between p-4">
              <span className="font-semibold">Ebay</span>
              <span className="text-xs text-[#AEB6CC]">Stopped, logins kept</span>
            </div>
          </div>

          <div className="float-a absolute right-6 top-[400px] w-[250px] rounded-2xl bg-[#EEF1FA] p-4 text-[#0D1220] shadow-[0_24px_50px_rgba(3,6,15,0.5)]">
            <div className="flex items-center gap-2.5 text-sm font-semibold">
              <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                <path d="M21 12a9 9 0 0 1-15.5 6.2M3 12A9 9 0 0 1 18.5 5.8" />
                <path d="M18 2v4h-4M6 22v-4h4" />
              </svg>
              Files in sync
            </div>
            <p className="mt-2 text-[13px] leading-relaxed text-[#3C4663]">PC folder and browser share the same files.</p>
          </div>
        </div>
      </div>

      {/* Features */}
      <ul className="grid gap-10 sm:grid-cols-3">
        {features.map((f) => (
          <li key={f.title} className="space-y-3 border-t border-[#26304D] pt-6">
            <h2 className="text-2xl font-bold">{f.title}</h2>
            <p className="leading-relaxed text-[#B7C0D8]">{f.desc}</p>
          </li>
        ))}
      </ul>

      {/* Honest notice */}
      <p className="max-w-3xl text-sm leading-relaxed text-[#8F99B5]">
        Some websites (including Facebook, Google and Instagram) may ask for extra verification when you sign in
        from a new device, or end a session on their side. We never bypass CAPTCHAs, two-step checks or other
        website security, and staying signed in is best-effort.
      </p>
    </section>
  );
}
