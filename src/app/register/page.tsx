"use client";
import { useState } from "react";

export default function RegisterPage() {
  const [msg, setMsg] = useState("");
  async function submit(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const fd = new FormData(e.currentTarget);
    const res = await fetch("/api/auth/register", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ email: fd.get("email"), password: fd.get("password"), displayName: fd.get("displayName") || undefined })
    });
    const data = await res.json().catch(() => ({}));
    setMsg(res.ok ? "Account created — check your email to verify your account." : data.error || "Registration failed — is the database running?");
  }
  return (
    <div className="mx-auto max-w-md pt-6">
      <form onSubmit={submit} className="glass space-y-5 rounded-3xl p-8 shadow-2xl shadow-black/50">
        <div className="space-y-2 text-center">
          <span className="mx-auto flex h-12 w-12 items-center justify-center rounded-2xl bg-[#6FA8FF]">
            <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="#0D1220" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <rect x="4" y="10" width="16" height="11" rx="2" />
              <path d="M8 10V7a4 4 0 0 1 8 0v3" />
            </svg>
          </span>
          <h1 className="text-3xl font-extrabold">Create account</h1>
          <p className="text-sm text-zinc-400">Your browser, in the cloud — persistent and shareable.</p>
        </div>
        <label className="block text-sm font-medium text-zinc-300">
          Display name
          <input name="displayName" placeholder="Your name" className="field mt-1.5 w-full" />
        </label>
        <label className="block text-sm font-medium text-zinc-300">
          Email
          <input name="email" type="email" required placeholder="you@example.com" className="field mt-1.5 w-full" />
        </label>
        <label className="block text-sm font-medium text-zinc-300">
          Password (min 10 characters)
          <input name="password" type="password" required minLength={10} placeholder="••••••••••" className="field mt-1.5 w-full" />
        </label>
        <button className="btn btn-primary w-full">Register</button>
        {msg && <p className="rounded-xl border border-white/10 bg-white/5 px-4 py-3 text-sm text-zinc-200">{msg}</p>}
        <p className="text-center text-sm text-zinc-400">
          Already have an account?{" "}
          <a href="/login" className="font-medium text-[#9CC2FF] transition hover:text-white">Log in</a>
        </p>
      </form>
    </div>
  );
}
