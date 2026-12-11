import type { Metadata } from "next";
import "./globals.css";
import UserMenu from "@/components/UserMenu";
import { getSessionUserId } from "@/lib/auth/session";
import { prisma } from "@/lib/prisma";

export const metadata: Metadata = {
  title: "Secure Cloud Browser",
  description: "Persistent cloud Chrome with owner-controlled, password-free sharing."
};

function LockMark() {
  return (
    <span className="flex h-10 w-10 items-center justify-center rounded-xl bg-[#6FA8FF]">
      <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="#0D1220" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <rect x="3" y="5" width="18" height="14" rx="3" />
        <path d="M3 9h18" />
      </svg>
    </span>
  );
}

// The header is auth-aware: signed-in visitors see their name + a dropdown
// (Dashboard / Log out) instead of the Log in / Register buttons. The check
// reads the same session cookie every API route uses; any failure (no
// cookie, expired session, DB hiccup) falls back to the logged-out header.
async function currentUser() {
  try {
    const userId = await getSessionUserId();
    if (!userId) return null;
    const user = await prisma.user.findUnique({
      where: { id: userId },
      select: { email: true, displayName: true }
    });
    if (!user) return null;
    const name = user.displayName?.trim() || user.email.split("@")[0];
    return { name, email: user.email };
  } catch {
    return null;
  }
}

export default async function RootLayout({ children }: { children: React.ReactNode }) {
  const user = await currentUser();
  return (
    <html lang="en" suppressHydrationWarning>
      <head>
        <link rel="preconnect" href="https://fonts.googleapis.com" />
        <link rel="preconnect" href="https://fonts.gstatic.com" crossOrigin="anonymous" />
        <link
          rel="stylesheet"
          href="https://fonts.googleapis.com/css2?family=Bricolage+Grotesque:opsz,wght@12..96,500;12..96,700;12..96,800&family=DM+Sans:opsz,wght@9..40,400;9..40,500;9..40,600&display=swap"
        />
      </head>
      <body className="relative min-h-screen overflow-x-hidden text-[#EEF1FA] antialiased">
        <header className="sticky top-0 z-50 border-b border-[#1E2740] bg-[#0D1220]/85 backdrop-blur-xl">
          <nav className="mx-auto flex max-w-6xl flex-wrap items-center justify-between gap-3 px-4 py-3 sm:px-6">
            <a href="/" className="flex items-center gap-3">
              <LockMark />
              <span className="font-display text-lg font-bold">Secure Cloud Browser</span>
            </a>
            <div className="flex items-center gap-1 text-[15px] sm:gap-2">
              {user ? (
                <>
                  <a href="/dashboard" className="hidden rounded-xl px-3 py-2.5 text-[#B7C0D8] transition hover:text-white sm:block">Dashboard</a>
                  <UserMenu name={user.name} email={user.email} />
                </>
              ) : (
                <>
                  <a href="/dashboard" className="hidden rounded-xl px-3 py-2.5 text-[#B7C0D8] transition hover:text-white sm:block">Dashboard</a>
                  <a href="/login" className="rounded-xl px-3 py-2.5 text-[#B7C0D8] transition hover:text-white">Log in</a>
                  <a href="/register" className="btn btn-light rounded-full px-5">Create account</a>
                </>
              )}
            </div>
          </nav>
        </header>

        <main className="mx-auto w-full max-w-6xl px-4 py-10 sm:px-6">{children}</main>

        <footer className="border-t border-[#1E2740] py-8">
          <div className="mx-auto flex max-w-6xl flex-col justify-between gap-3 px-4 text-sm text-[#8F99B5] sm:flex-row sm:px-6">
            <p>Secure Cloud Browser runs on your own PC.</p>
            <div className="flex flex-wrap gap-5">
              <a href="/dashboard" className="transition hover:text-[#EEF1FA]">Dashboard</a>
              {user ? (
                <span>Signed in as {user.name}</span>
              ) : (
                <>
                  <a href="/login" className="transition hover:text-[#EEF1FA]">Log in</a>
                  <a href="/register" className="transition hover:text-[#EEF1FA]">Create account</a>
                </>
              )}
            </div>
          </div>
        </footer>
      </body>
    </html>
  );
}
