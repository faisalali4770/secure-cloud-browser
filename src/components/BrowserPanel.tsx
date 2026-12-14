"use client";
import { useEffect, useRef, useState } from "react";
import RepairBox from "./RepairBox";

// Live browser panel for the dashboard: real status from /api/browser/status,
// Start/Stop wired to the orchestrator via the app API. Every state shown is
// the truth from the server — "host not connected" is a state, not an error
// disguised as success.
//
// Status and power are FETCHED ONCE by the parent (DashboardLive) and passed
// in as props: the panel and the dashboard stat cards share that single
// fetch, so they can never contradict each other.
//
// Backup host power: when wake/sleep is set up (/api/host/power), a clearly
// separated section at the bottom offers Wake host / Sleep host for the
// BACKUP Codespace host only — those buttons never control the PC host.

// v24: exit countries (host side: Proton Free when set up, else Tor).
const COUNTRY_OPTIONS: [string, string, string][] = [
  ["", "Pakistan", "PK"],
  ["gb", "UK", "GB"],
  ["us", "USA", "US"],
  ["de", "Germany", "DE"],
  ["nl", "Netherlands", "NL"],
  ["fr", "France", "FR"],
  ["ca", "Canada", "CA"],
  ["se", "Sweden", "SE"],
  ["ch", "Switzerland", "CH"],
];
// v25: browser clock / time zone, so it can match a VPN extension's country.
const TZ_OPTIONS: [string, string][] = [
  ["", "Automatic (matches location)"],
  ["Europe/London", "UK — London"],
  ["America/New_York", "USA — New York (East)"],
  ["America/Chicago", "USA — Chicago (Central)"],
  ["America/Los_Angeles", "USA — Los Angeles (West)"],
  ["Europe/Berlin", "Germany — Berlin"],
  ["Europe/Paris", "France — Paris"],
  ["Europe/Amsterdam", "Netherlands — Amsterdam"],
  ["America/Toronto", "Canada — Toronto"],
  ["Europe/Stockholm", "Sweden — Stockholm"],
  ["Europe/Zurich", "Switzerland — Zurich"],
  ["Asia/Dubai", "UAE — Dubai"],
  ["Asia/Singapore", "Singapore"],
  ["Asia/Karachi", "Pakistan — Karachi"],
];
const COUNTRY_LABEL: Record<string, string> = Object.fromEntries(COUNTRY_OPTIONS.map(([v, l]) => [v, l]));

export type ProfileSessionInfo = {
  active: boolean;
  startedAt: string | null; // ISO time the live session started
  streamConnected: boolean; // a stream screen is connected right now
  country?: string | null; // v24: exit country of the live session
  timezone?: string | null; // v25: pinned time zone of the live session
};

export type ProfileInfo = {
  id: string;
  name: string;
  browser: string; // "chromium" | "firefox" | "opera"
  description?: string | null; // optional purpose label (additive; may be absent in older responses)
  running: boolean;
  // Additive session truth (v19 host): absent/null with an older host —
  // the card then renders nothing extra, exactly as before.
  session?: ProfileSessionInfo | null;
};

export type Status = {
  configured: boolean;
  hostOnline: boolean;
  dockerReady?: boolean;
  running: boolean;
  profiles?: ProfileInfo[];
  hostLastSeenAt?: string | null; // ISO time of the last host heartbeat (additive)
  hostPrevEnd?: string | null; // "abrupt" | "clean" | null — how the host's previous run ended (additive, v20 agent)
};

// v20 login estimate, per profile card. The host answers presence
// booleans only; the view labels them as an estimate, never a guarantee.
export type LoginUi =
  | { state: "loading" }
  | { state: "done"; storeFound: boolean; sites: { site: string; label: string; likelySignedIn: boolean }[] }
  | { state: "outdated" }
  | { state: "error"; message: string };

function LoginResultView({ ui }: { ui: LoginUi | undefined }) {
  if (!ui || ui.state === "loading") return null;
  if (ui.state === "outdated") {
    return <p className="mt-2 text-sm text-amber-300">Host purana hai — naya setup (v20) chalao, phir login check kaam karega.</p>;
  }
  if (ui.state === "error") {
    return <p className="mt-2 text-sm text-rose-300">{ui.message}</p>;
  }
  if (!ui.storeFound) {
    return <p className="mt-2 text-sm text-zinc-400">Is profile mein abhi koi login data nahi mila.</p>;
  }
  return (
    <div className="mt-2 rounded-xl border border-white/10 bg-white/5 px-4 py-3">
      {ui.sites.map((s) => (
        <p key={s.site} className="text-sm leading-relaxed text-zinc-300">
          Andaza: {s.label} — {s.likelySignedIn ? "login lagta hai" : "login nahi lagta"}
        </p>
      ))}
      <p className="mt-1.5 text-xs text-zinc-500">Ye sirf andaza hai — pakki tasdeeq ke liye site khol kar dekho.</p>
    </div>
  );
}

// Mirrors BROWSER_LIMITS.maxProfilesPerUser on the server. That constant
// lives in a server lib (imports crypto), so it cannot be imported into
// this client component — keep the two in sync.
const PROFILE_LIMIT = 10;

export type Power = {
  configured: boolean;
  state: string | null; // GitHub codespace state: "Available", "Shutdown", "Queued", "Provisioning", ...
};

export default function BrowserPanel({
  status,
  power,
  refresh,
}: {
  status: Status | null;
  power: Power | null;
  refresh: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState("");
  const [newName, setNewName] = useState("");
  const [newBrowser, setNewBrowser] = useState("chromium");
  const [newDescription, setNewDescription] = useState("");
  // Per-profile UI state: which card is in edit mode / delete-confirm mode.
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editName, setEditName] = useState("");
  const [editBrowser, setEditBrowser] = useState("chromium");
  const [editDescription, setEditDescription] = useState("");
  const [deletingId, setDeletingId] = useState<string | null>(null);
  // Backup-host power confirm: which action is awaiting confirmation.
  const [confirmPower, setConfirmPower] = useState<"wake" | "sleep" | null>(null);
  // Session lock: a launch was refused because this profile's session is
  // live with its screen connected. The card asks what to do instead of
  // barging in (or failing with a bare error).
  const [inUse, setInUse] = useState<{ profileId: string; startedAt: string | null } | null>(null);
  // v20 host features (per profile): restart-browser confirm, the login
  // estimate result, and the Inbox upload's per-card feedback.
  const [restartConfirmId, setRestartConfirmId] = useState<string | null>(null);
  const [loginByProfile, setLoginByProfile] = useState<Record<string, LoginUi>>({});
  const [inboxByProfile, setInboxByProfile] = useState<Record<string, string>>({});
  // v22: Files manager (PC storage) — per-card status line while opening.
  const [filesByProfile, setFilesByProfile] = useState<Record<string, string>>({});
  // Code access (v21 host feature): a per-profile token an AI agent uses
  // to drive this profile's Chrome by code (DevTools protocol) instead of
  // the screen stream. The address is shown once, here, after minting.
  const [agentByProfile, setAgentByProfile] = useState<
    Record<string, { state: "loading" | "ready" | "error"; cdpBase?: string; expiresAt?: string; message?: string }>
  >({});
  const [copiedId, setCopiedId] = useState<string | null>(null);
  // v24: per-profile notices + which card is busy + the card's ⋯ menu.
  const [msgPid, setMsgPid] = useState<string | null>(null);
  const [busyPid, setBusyPid] = useState<string | null>(null);
  const [menuId, setMenuId] = useState<string | null>(null);
  // v24: exit country per profile, remembered in this browser.
  const [countryByProfile, setCountryByProfile] = useState<Record<string, string>>({});
  const profileIdsKey = (status?.profiles ?? []).map((x) => x.id).join(",");
  useEffect(() => {
    const ids = profileIdsKey ? profileIdsKey.split(",") : [];
    const found: Record<string, string> = {};
    for (const id of ids) {
      try { const v = window.localStorage.getItem(`scb-country-${id}`); if (v) found[id] = v; } catch { /* ignore */ }
    }
    if (Object.keys(found).length) setCountryByProfile((m) => ({ ...found, ...m }));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [profileIdsKey]);
  function countryOf(profileId: string): string {
    return countryByProfile[profileId] || "";
  }
  const [tzByProfile, setTzByProfile] = useState<Record<string, string>>({});
  useEffect(() => {
    const ids = profileIdsKey ? profileIdsKey.split(",") : [];
    const found: Record<string, string> = {};
    for (const id of ids) {
      try { const v = window.localStorage.getItem(`scb-tz-${id}`); if (v) found[id] = v; } catch { /* ignore */ }
    }
    if (Object.keys(found).length) setTzByProfile((m) => ({ ...found, ...m }));
  }, [profileIdsKey]);
  function tzOf(profileId: string): string {
    return tzByProfile[profileId] || "";
  }
  function setTz(profileId: string, v: string) {
    setTzByProfile((m) => ({ ...m, [profileId]: v }));
    try { window.localStorage.setItem(`scb-tz-${profileId}`, v); } catch { /* ignore */ }
  }
  function setCountry(profileId: string, v: string) {
    setCountryByProfile((m) => ({ ...m, [profileId]: v }));
    try { window.localStorage.setItem(`scb-country-${profileId}`, v); } catch { /* ignore */ }
  }

  const load = refresh;

  // Immediate status refresh after an action, plus ONE more a few
  // seconds later: a status snapshot taken in the same instant as a
  // launch/stop can race the host's view of the container, and without
  // the second look the card kept showing the pre-action state until
  // the 15 s poll (seen live: Start succeeded, card still "Stopped").
  const refreshTimer = useRef<number | null>(null);
  function refreshSoon() {
    load();
    if (refreshTimer.current) window.clearTimeout(refreshTimer.current);
    refreshTimer.current = window.setTimeout(() => {
      refreshTimer.current = null;
      load();
    }, 2500);
  }

  async function startProfile(profileId: string, opts?: { force?: boolean; mode?: "attach" }) {
    setMsgPid(profileId); setBusyPid(profileId);
    setBusy(true);
    const country = countryOf(profileId);
    setMsg(country ? `Starting with a ${COUNTRY_LABEL[country] || country} IP — the first time can take up to a minute…` : "");
    // Open the tab now (inside the click) so a slow start is not popup-blocked.
    let win: Window | null = null;
    try { win = window.open("about:blank", "_blank"); if (win) win.opener = null; } catch { win = null; }
    try {
      const res = await fetch("/api/browser/launch", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ profileId, country, timezone: tzOf(profileId), ...(opts?.force ? { force: true } : {}), ...(opts?.mode ? { mode: opts.mode } : {}) }),
      });
      const data = await res.json().catch(() => ({}));
      if (res.status === 409 && data.error === "session_in_use") {
        // Not an error: the session is in use. Show the choice dialog on
        // this profile's card and wait for the user's decision.
        setInUse({ profileId, startedAt: typeof data.startedAt === "string" ? data.startedAt : null });
      } else if (res.ok && data.streamUrl) {
        if (inUse?.profileId === profileId) setInUse(null);
        if (win && !win.closed) win.location.href = data.streamUrl;
        else window.open(data.streamUrl, "_blank", "noopener");
        win = null;
        setMsg("Browser started — it opened in a new tab. Your logins stay saved in your account storage.");
      } else {
        setMsg(data.error || "Browser could not start.");
      }
    } catch {
      setMsg("Browser could not start — the host did not answer.");
    }
    if (win && !win.closed) win.close();
    setBusy(false);
    refreshSoon();
  }

  async function stopProfile(profileId: string) {
    setMsgPid(profileId); setBusyPid(profileId);
    setBusy(true);
    setMsg("");
    try {
      const res = await fetch("/api/browser/stop", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ profileId }),
      });
      const data = await res.json().catch(() => ({}));
      setMsg(res.ok ? "Browser stopped. Your profile and logins are saved in your account storage." : data.error || "Stop failed.");
    } catch {
      setMsg("Stop failed — the host did not answer.");
    }
    setBusy(false);
    refreshSoon();
  }

  // v20: restart ONLY the browser inside the running container — the
  // escape hatch for an empty desktop / vanished Chrome, without losing
  // the session. Tabs come back via the browser's own session restore.
  async function restartBrowser(profileId: string) {
    setMsgPid(profileId); setBusyPid(profileId);
    setBusy(true);
    setMsg("");
    setRestartConfirmId(null);
    try {
      const res = await fetch("/api/browser/restart-browser", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ profileId }),
      });
      const data = await res.json().catch(() => ({}));
      if (res.ok) {
        setMsg("Browser dobara khol diya gaya — tabs restore ho jayenge. Stream wali tab par dobara judne ka intezar karo.");
      } else if (data.error === "host_outdated") {
        setMsg(data.message || "Host purana hai — pehle PC par naya setup (v20) chalao.");
      } else if (data.error === "no_live_session") {
        setMsg(data.message || "Is profile ka koi session chal nahi raha — pehle browser Start karo.");
      } else {
        setMsg(data.error || "Browser restart nahi ho saka.");
      }
    } catch {
      setMsg("Browser restart nahi ho saka — host ne jawab nahi diya.");
    }
    setBusy(false);
    refreshSoon();
  }

  // Code access (v21): mint a token for this profile and show its CDP
  // address once, with a copy button — hand it to an AI agent and it can
  // drive this browser by code, several times faster than the stream.
  async function mintAgentToken(profileId: string) {
    setAgentByProfile((m) => ({ ...m, [profileId]: { state: "loading" } }));
    try {
      const res = await fetch("/api/browser/agent-token", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ profileId }),
      });
      const data = await res.json().catch(() => ({}));
      if (res.ok && typeof data.cdpBase === "string") {
        setAgentByProfile((m) => ({
          ...m,
          [profileId]: { state: "ready", cdpBase: data.cdpBase, expiresAt: typeof data.expiresAt === "string" ? data.expiresAt : "" },
        }));
      } else if (data.error === "host_outdated") {
        setAgentByProfile((m) => ({ ...m, [profileId]: { state: "error", message: data.message || "Host purana hai — code access ke liye v21 chahiye." } }));
      } else {
        setAgentByProfile((m) => ({ ...m, [profileId]: { state: "error", message: data.message || data.error || "Chaabi nahi ban saki." } }));
      }
    } catch {
      setAgentByProfile((m) => ({ ...m, [profileId]: { state: "error", message: "Chaabi nahi ban saki — host ne jawab nahi diya." } }));
    }
  }

  async function revokeAgentToken(profileId: string) {
    try {
      await fetch("/api/browser/agent-token", {
        method: "DELETE",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ profileId }),
      });
    } catch {
      /* best effort — the box closes either way */
    }
    setAgentByProfile((m) => {
      const n = { ...m };
      delete n[profileId];
      return n;
    });
    setMsg("Code access chaabi khatam kar di gayi — purana address ab kaam nahi karega.");
  }

  async function copyAgentBase(profileId: string, text: string) {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedId(profileId);
      window.setTimeout(() => setCopiedId((c) => (c === profileId ? null : c)), 2000);
    } catch {
      /* clipboard blocked — the address stays selectable on screen */
    }
  }

  // v20: sign-in estimate — presence booleans from the host, shown
  // clearly labelled as an estimate, never as a guarantee.
  async function runLoginCheck(profileId: string) {
    setLoginByProfile((m) => ({ ...m, [profileId]: { state: "loading" } }));
    try {
      const res = await fetch("/api/browser/login-check", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ profileId }),
      });
      const data = await res.json().catch(() => ({}));
      if (res.ok && Array.isArray(data.sites)) {
        setLoginByProfile((m) => ({
          ...m,
          [profileId]: { state: "done", storeFound: !!data.storeFound, sites: data.sites }
        }));
      } else if (data.error === "host_outdated") {
        setLoginByProfile((m) => ({ ...m, [profileId]: { state: "outdated" } }));
      } else {
        setLoginByProfile((m) => ({
          ...m,
          [profileId]: { state: "error", message: data.error || "Login check nahi ho saka." }
        }));
      }
    } catch {
      setLoginByProfile((m) => ({
        ...m,
        [profileId]: { state: "error", message: "Login check nahi ho saka — host ne jawab nahi diya." }
      }));
    }
  }

  // v20: send a file into the profile's Inbox folder on the PC (the
  // browser's file picker reaches it from the browser user's home).
  async function uploadInbox(profileId: string, file: File) {
    setInboxByProfile((m) => ({ ...m, [profileId]: "File bheji ja rahi hai…" }));
    try {
      const form = new FormData();
      form.set("profileId", profileId);
      form.set("file", file);
      const res = await fetch("/api/browser/inbox", { method: "POST", body: form });
      const data = await res.json().catch(() => ({}));
      if (res.ok) {
        setInboxByProfile((m) => ({
          ...m,
          [profileId]: `File bhej di gayi: ${typeof data.name === "string" ? data.name : file.name} — browser ke file picker mein Inbox folder mein milegi.`
        }));
      } else if (data.error === "host_outdated") {
        setInboxByProfile((m) => ({ ...m, [profileId]: data.message || "Host purana hai — pehle PC par naya setup (v20) chalao." }));
      } else if (data.error === "file_too_large") {
        setInboxByProfile((m) => ({ ...m, [profileId]: "File bohat bari hai — zyada se zyada 25 MB." }));
      } else {
        setInboxByProfile((m) => ({ ...m, [profileId]: data.error || "File nahi bheji ja saki." }));
      }
    } catch {
      setInboxByProfile((m) => ({ ...m, [profileId]: "File nahi bheji ja saki — host ne jawab nahi diya." }));
    }
  }

  // v22: open this profile's Files manager (a folder on the PC disk that
  // the cloud Chrome also sees at Home -> Files) in a new tab.
  async function openFiles(profileId: string) {
    setFilesByProfile((m) => ({ ...m, [profileId]: "Files khul rahe hain…" }));
    try {
      const res = await fetch("/api/browser/files", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ profileId }),
      });
      const data = await res.json().catch(() => ({}));
      if (res.ok && typeof data.filesUrl === "string") {
        window.open(data.filesUrl, "_blank", "noopener");
        setFilesByProfile((m) => ({ ...m, [profileId]: "Files nayi tab mein khul gaye. Chrome ke andar ye folder Home → Files mein milega." }));
      } else {
        setFilesByProfile((m) => ({ ...m, [profileId]: data.message || data.error || "Files nahi khul sake." }));
      }
    } catch {
      setFilesByProfile((m) => ({ ...m, [profileId]: "Files nahi khul sake — host ne jawab nahi diya." }));
    }
  }

  async function addProfile() {
    setMsgPid(null);
    setBusy(true);
    setMsg("");
    try {
      const res = await fetch("/api/browser/profiles", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ name: newName, browser: newBrowser, description: newDescription }),
      });
      const data = await res.json().catch(() => ({}));
      if (res.ok) {
        setNewName("");
        setNewBrowser("chromium");
        setNewDescription("");
        setMsg("Profile created — start it from its card above whenever your host is online.");
      } else {
        setMsg(data.error || "Profile could not be created.");
      }
    } catch {
      setMsg("Profile could not be created — the site did not answer.");
    }
    setBusy(false);
    refreshSoon();
  }

  function beginEdit(p: ProfileInfo) {
    setEditingId(p.id);
    setEditName(p.name);
    setEditBrowser(p.browser);
    setEditDescription(p.description ?? "");
    setDeletingId(null);
    setMsg("");
  }

  async function saveEdit(profileId: string) {
    setMsgPid(profileId); setBusyPid(profileId);
    setBusy(true);
    setMsg("");
    try {
      const res = await fetch("/api/browser/profiles", {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ id: profileId, name: editName, browser: editBrowser, description: editDescription }),
      });
      const data = await res.json().catch(() => ({}));
      if (res.ok) {
        setEditingId(null);
        setMsg("Profile updated.");
      } else {
        setMsg(data.error || "Profile could not be updated.");
      }
    } catch {
      setMsg("Profile could not be updated — the site did not answer.");
    }
    setBusy(false);
    refreshSoon();
  }

  function beginDelete(profileId: string) {
    setDeletingId(profileId);
    setEditingId(null);
    setMsg("");
  }

  async function deleteProfile(profileId: string) {
    setMsgPid(null);
    setBusy(true);
    setMsg("");
    try {
      const res = await fetch("/api/browser/profiles", {
        method: "DELETE",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ id: profileId }),
      });
      const data = await res.json().catch(() => ({}));
      if (res.ok) {
        setDeletingId(null);
        setMsg("Profile deleted.");
      } else {
        setMsg(data.error || "Profile could not be deleted.");
      }
    } catch {
      setMsg("Profile could not be deleted — the site did not answer.");
    }
    setBusy(false);
    refreshSoon();
  }

  async function wake() {
    setMsgPid(null);
    setBusy(true);
    setMsg("");
    setConfirmPower(null);
    try {
      const res = await fetch("/api/host/power", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ action: "wake" }),
      });
      const data = await res.json().catch(() => ({}));
      setMsg(
        res.ok
          ? "Waking your host — it takes about a minute or two to come online. This panel updates itself."
          : data.error || "Wake failed."
      );
    } catch {
      setMsg("Wake failed — GitHub did not answer.");
    }
    setBusy(false);
    load();
  }

  async function sleep() {
    setMsgPid(null);
    setBusy(true);
    setMsg("");
    setConfirmPower(null);
    try {
      // Stop the browser first so its profile is saved before the host sleeps.
      if (status?.running) {
        await fetch("/api/browser/stop", { method: "POST" }).catch(() => {});
      }
      const res = await fetch("/api/host/power", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ action: "sleep" }),
      });
      const data = await res.json().catch(() => ({}));
      setMsg(
        res.ok
          ? "Your host is going to sleep to save your free hours. Your profile and logins stay saved — wake the host from here any time."
          : data.error || "Sleep failed."
      );
    } catch {
      setMsg("Sleep failed — GitHub did not answer.");
    }
    setBusy(false);
    load();
  }

  const running = !!status?.running;
  const hostReady = !!status?.configured && !!status?.hostOnline && !!status?.dockerReady;
  const profiles = status?.profiles ?? [];
  const atProfileLimit = profiles.length >= PROFILE_LIMIT;

  const csState = power?.configured ? power.state : null;
  const csAsleep = csState === "Shutdown";
  const csAwake = csState === "Available";
  const csStarting = !!csState && !csAsleep && !csAwake;

  // One pill wording everywhere: the pill reports the HOST state only
  // ("PC online — ready" / "PC offline"); whether a browser is running is
  // shown by the per-profile badges and the explanation line, not the pill.
  const pill = !status
    ? { text: "checking…", cls: "border-white/10 bg-white/5 text-zinc-400", dot: "bg-zinc-400" }
    : hostReady
      ? { text: "PC online", cls: "border-[#4FE3B5]/25 bg-[#4FE3B5]/10 text-[#7DEBC8]", dot: "bg-[#4FE3B5]" }
      : { text: "PC offline", cls: "border-rose-400/20 bg-rose-400/10 text-rose-300", dot: "bg-rose-400" };

  // Last-seen: only when the host is offline and the server sent the field
  // (older responses without it simply show nothing extra).
  const lastSeenText =
    status && !status.hostOnline && typeof status.hostLastSeenAt === "string" && status.hostLastSeenAt
      ? new Date(status.hostLastSeenAt).toLocaleString()
      : null;

  // Previous-run classification (v20 agent): one subtle line, shown only
  // while the host is ONLINE and the server actually sent a known value —
  // an older agent or app response leaves the field absent/null and
  // nothing renders.
  const prevEndText =
    status && status.hostOnline && status.hostPrevEnd === "abrupt"
      ? "Pichli dafa host achanak band hua tha (bijli / crash)"
      : status && status.hostOnline && status.hostPrevEnd === "clean"
        ? "Pichli dafa host saf tareeqay se band hua tha"
        : null;

  const explanation = !status
    ? "Checking your browser host…"
    : !status.configured
      ? "Your browser host is not connected to the website yet. Once a host is connected, this panel comes alive. Nothing is running right now."
      : !status.hostOnline
        ? csAsleep
          ? "Your PC is OFFLINE right now. If your PC is on and you are logged in, the host starts by itself and this panel turns online within a minute or two — it updates itself, just wait. If your PC is off, turn it on and log in first: a website cannot switch on a powered-off PC."
          : csStarting
            ? "Your host is starting… give it a minute or two. This panel updates itself."
            : "Your PC is OFFLINE right now. If your PC is on and you are logged in, the host starts by itself and this panel turns online within a minute or two — it updates itself, just wait. If your PC is off, turn it on and log in first: a website cannot switch on a powered-off PC."
        : !status.dockerReady
          ? "Your host answered, but its browser engine is not ready yet. Give it a few seconds, then press Start browser."
          : running
            ? "Your cloud browser is running. Its profile — cookies and logins — is saved to your account storage and survives stops and restarts."
            : "Your PC is ONLINE and your host is live. Press Start browser to launch your persistent cloud browser.";

  return (
    <div className="glass rounded-3xl p-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-2.5">
          <span className="flex h-10 w-10 items-center justify-center rounded-xl bg-[#1E2A47]">
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="white" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <rect x="3" y="4" width="18" height="16" rx="2" />
              <path d="M3 9h18" />
              <path d="M6.5 6.5h.01M9.5 6.5h.01" />
            </svg>
          </span>
          <h2 className="text-xl font-bold text-white">Your cloud browser</h2>
        </div>
        <span className={`inline-flex items-center gap-2 rounded-full border px-3 py-1 text-xs font-medium ${pill.cls}`}>
          <span className={`h-2 w-2 rounded-full ${pill.dot}`} />
          {pill.text}
        </span>
      </div>

      <p className="mt-3 text-sm leading-relaxed text-zinc-400">{explanation}</p>
      {lastSeenText && (
        <p className="mt-2 text-sm text-zinc-500">Host aakhri dafa online tha: {lastSeenText}</p>
      )}
      {prevEndText && (
        <p className="mt-2 text-sm text-zinc-500">{prevEndText}</p>
      )}
      <RepairBox hostOnline={!!status?.hostOnline} />
      {msg && (!msgPid || !profiles.some((x) => x.id === msgPid)) && <p className="mt-3 rounded-xl border border-white/10 bg-white/5 px-4 py-3 text-sm text-zinc-200">{msg}</p>}

      <div className="mt-6 grid gap-5 lg:grid-cols-2">
        {profiles.map((p) => {
          const cc = countryOf(p.id);
          const ccLabel = COUNTRY_LABEL[cc] || "Pakistan";
          const thisBusy = busy && busyPid === p.id;
          return (
          <div key={p.id} className={`win ${p.running ? "is-running" : ""}`}>
            <div className="win-bar relative">
              <span className="win-dot bg-[#FF7A85]" />
              <span className="win-dot bg-[#FFC764]" />
              <span className="win-dot bg-[#4FE3B5]" />
              <span className="ml-2 truncate text-xs text-[#8F99B5]">{`E:\\SCB-Files\\${p.name}`}</span>
              <button
                onClick={() => setMenuId(menuId === p.id ? null : p.id)}
                aria-label="More options"
                className="ml-auto rounded-lg px-2 py-0.5 text-lg leading-none text-[#8F99B5] hover:bg-white/5 hover:text-white"
              >
                ⋯
              </button>
              {menuId === p.id && (
                <div className="absolute right-3 top-10 z-20 w-40 overflow-hidden rounded-xl border border-[#2A3452] bg-[#151C30] py-1 text-sm shadow-xl">
                  <button onClick={() => { setMenuId(null); beginEdit(p); }} className="block w-full px-4 py-2 text-left text-[#EEF1FA] hover:bg-white/5">Edit profile</button>
                  <button onClick={() => { setMenuId(null); beginDelete(p.id); }} className="block w-full px-4 py-2 text-left text-rose-300 hover:bg-rose-400/10">Delete profile</button>
                </div>
              )}
            </div>
            <div className="flex flex-1 flex-col p-5">
            <div className="flex flex-wrap items-center gap-2.5">
              <span className="font-display text-2xl font-bold text-white">{p.name}</span>
              <span className={`rounded-full px-2.5 py-0.5 text-[11px] font-medium ${p.browser === "firefox" ? "bg-orange-400/10 text-orange-300" : "bg-sky-400/10 text-[#6FA8FF]"}`}>
                {p.browser === "firefox" ? "Firefox" : p.browser === "opera" ? "Opera" : "Chrome"}
              </span>
              <span className={`ml-auto inline-flex items-center gap-1.5 rounded-full px-2.5 py-1 text-[11px] font-medium ${p.running ? "bg-emerald-400/10 text-[#7DEBC8]" : "bg-white/5 text-zinc-400"}`}>
                <span className={`h-1.5 w-1.5 rounded-full ${p.running ? "bg-[#4FE3B5]" : "bg-zinc-500"}`} />
                {p.running ? "Running" : "Stopped"}
              </span>
            </div>
            {typeof p.description === "string" && p.description.trim() !== "" && (
              <p className="mt-1.5 text-sm text-zinc-400">{p.description}</p>
            )}
            {p.running && p.session && (
              <p className="mt-1.5 text-sm text-[#8F99B5]">
                Since {p.session.startedAt ? new Date(p.session.startedAt).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" }) : "—"} ·{" "}
                {p.session.streamConnected
                  ? <span className="text-[#7DEBC8]">Screen connected</span>
                  : <span className="text-[#FFC764]">Screen not connected</span>}
              </p>
            )}

            {msg && msgPid === p.id && (
              <p className="mt-3 rounded-xl border border-[#2A3452] bg-[#1A2238] px-4 py-3 text-sm text-[#EEF1FA]">{msg}</p>
            )}

            {deletingId === p.id ? (
              <div className="mt-3 rounded-xl border border-rose-400/20 bg-rose-400/5 px-4 py-3">
                <p className="text-sm leading-relaxed text-rose-200">Delete this profile? Its saved logins and data will be removed from the site.</p>
                <div className="mt-3 flex flex-wrap gap-2">
                  <button onClick={() => deleteProfile(p.id)} disabled={busy} className="btn btn-solid-danger disabled:opacity-50">
                    {busy ? "Working…" : "Yes, delete"}
                  </button>
                  <button onClick={() => setDeletingId(null)} disabled={busy} className="btn btn-ghost disabled:opacity-50">
                    Cancel
                  </button>
                </div>
              </div>
            ) : editingId === p.id ? (
              <div className="mt-3">
                <div className="flex flex-wrap gap-3">
                  <input
                    value={editName}
                    onChange={(e) => setEditName(e.target.value)}
                    placeholder="Profile name (e.g. Work)"
                    maxLength={40}
                    className="field min-w-48 flex-1"
                  />
                  <select
                    value={editBrowser}
                    onChange={(e) => setEditBrowser(e.target.value)}
                    className="field"
                  >
                    <option value="chromium">Google Chrome</option>
                    <option value="firefox">Firefox</option>
                    <option value="opera">Opera (free VPN built in)</option>
                  </select>
                </div>
                <input
                  value={editDescription}
                  onChange={(e) => setEditDescription(e.target.value)}
                  placeholder="Ye profile kis kaam ke liye hai (optional)"
                  maxLength={200}
                  className="field mt-3 w-full"
                />
                <div className="mt-3 flex flex-wrap gap-2">
                  <button onClick={() => saveEdit(p.id)} disabled={busy || !editName.trim()} className="btn btn-primary disabled:cursor-not-allowed disabled:opacity-40">
                    {busy ? "Working…" : "Save"}
                  </button>
                  <button onClick={() => setEditingId(null)} disabled={busy} className="btn btn-ghost disabled:opacity-50">
                    Cancel
                  </button>
                </div>
              </div>
            ) : (
              <>
                {p.browser === "opera" && (
                  <p className="mt-4 rounded-xl border border-white/10 bg-white/[0.03] px-3 py-2 text-xs text-[#B7C0D8]">
                    Opera has its own free VPN: open Opera&apos;s menu → Settings → Privacy → VPN, then pick Europe, Americas or Asia.
                  </p>
                )}
                {p.browser !== "firefox" && p.browser !== "opera" && (
                  <>
                    <p className="mt-4 text-xs text-[#8F99B5]">Browser location</p>
                    <div className="mt-2 grid grid-cols-3 gap-1.5" role="radiogroup" aria-label="Browser location">
                      {COUNTRY_OPTIONS.map(([v, label, code]) => (
                        <button
                          key={v || "pk"}
                          role="radio"
                          aria-checked={cc === v}
                          onClick={() => setCountry(p.id, v)}
                          disabled={busy}
                          className={`flex items-center gap-2 rounded-xl border px-2.5 py-2 text-left text-[13px] transition-colors disabled:opacity-60 ${cc === v ? "border-[#6FA8FF] bg-[#1C2A48] text-[#EEF1FA]" : "border-transparent text-[#B7C0D8] hover:bg-white/5"}`}
                        >
                          <span className="rounded-md bg-[#232C46] px-1.5 py-0.5 text-[11px] text-[#EEF1FA]">{code}</span>
                          <span className="truncate">{label}</span>
                        </button>
                      ))}
                    </div>
                    <p className="mt-2 text-xs text-[#8F99B5]">
                      {cc ? `IP shows as ${ccLabel} · free exit, slower` : "IP shows as Pakistan · direct, fastest"}
                      {p.running && (p.session?.country ?? "") !== cc ? " · Open restarts the browser on this location" : ""}
                    </p>
                    <label className="mt-3 flex flex-wrap items-center gap-2 text-xs text-[#8F99B5]">
                      Browser time zone
                      <select
                        value={tzOf(p.id)}
                        onChange={(e) => setTz(p.id, e.target.value)}
                        disabled={busy}
                        className="field !w-auto !py-1 text-[13px]"
                        aria-label="Browser time zone"
                      >
                        {TZ_OPTIONS.map(([v, label]) => (
                          <option key={v || "auto"} value={v}>{label}</option>
                        ))}
                      </select>
                      {p.running && (p.session?.timezone ?? "") !== tzOf(p.id) && (
                        <span>· Open restarts the browser with this time</span>
                      )}
                    </label>
                    <p className="mt-1 text-[11px] text-[#8F99B5]">
                      Using a VPN extension? Keep location on Pakistan and pick the VPN&apos;s country here, so the clock matches the IP.
                    </p>
                  </>
                )}

                <div className="mt-4 flex gap-2">
                  {p.running ? (
                    <>
                      <button onClick={() => startProfile(p.id)} disabled={busy} className="btn btn-primary h-11 flex-1 text-[15px] disabled:opacity-50">
                        {thisBusy ? "Opening…" : "Open browser"}
                      </button>
                      <button onClick={() => stopProfile(p.id)} disabled={busy} className="btn btn-ghost h-11 disabled:opacity-50">
                        Stop
                      </button>
                    </>
                  ) : (
                    <button onClick={() => startProfile(p.id)} disabled={busy || !hostReady} className="btn btn-primary h-11 flex-1 text-[15px] disabled:cursor-not-allowed disabled:opacity-40" title={hostReady ? "Start your cloud browser" : "Available when your browser host is online"}>
                      {thisBusy ? "Starting…" : "Start browser"}
                    </button>
                  )}
                </div>

                {inUse?.profileId === p.id && (
                  <div className="mt-3 rounded-xl border border-amber-400/20 bg-amber-400/5 px-4 py-3">
                    <p className="text-sm leading-relaxed text-amber-100">
                      Is profile ka session pehle se chal raha hai aur screen judi hui hai (since {inUse.startedAt ? new Date(inUse.startedAt).toLocaleString() : "—"}). Doosra Start use band kar dega.
                    </p>
                    <div className="mt-3 flex flex-wrap gap-2">
                      <button onClick={() => startProfile(p.id, { mode: "attach" })} disabled={busy} className="btn btn-primary disabled:opacity-50">
                        {busy ? "Working…" : "Wahi session kholo"}
                      </button>
                      <button onClick={() => startProfile(p.id, { force: true })} disabled={busy} className="btn btn-solid-danger disabled:opacity-50">
                        {busy ? "Working…" : "Naya session zabardasti — purana band hoga"}
                      </button>
                      <button onClick={() => setInUse(null)} disabled={busy} className="btn btn-ghost disabled:opacity-50">
                        Cancel
                      </button>
                    </div>
                  </div>
                )}

                <p className="mt-4 text-xs text-[#8F99B5]">Tools</p>
                <div className="mt-2 grid grid-cols-3 gap-2">
                  <button onClick={() => openFiles(p.id)} className="tool-tile">
                    <span className="tool-ico">📁</span>Files (PC)
                  </button>
                  <label className="tool-tile cursor-pointer">
                    <span className="tool-ico">⬆</span>Send file
                    <input
                      type="file"
                      className="hidden"
                      onChange={(e) => {
                        const f = e.target.files && e.target.files[0];
                        e.target.value = "";
                        if (f) uploadInbox(p.id, f);
                      }}
                    />
                  </label>
                  {p.running ? (
                    <button onClick={() => setRestartConfirmId(p.id)} disabled={busy} className="tool-tile disabled:opacity-50">
                      <span className="tool-ico">↻</span>{p.browser === "firefox" ? "Restart browser" : p.browser === "opera" ? "Restart Opera" : "Restart Chrome"}
                    </button>
                  ) : (
                    <button onClick={() => beginEdit(p)} disabled={busy} className="tool-tile disabled:opacity-50">
                      <span className="tool-ico">✎</span>Edit
                    </button>
                  )}
                  <button
                    onClick={() => runLoginCheck(p.id)}
                    disabled={loginByProfile[p.id]?.state === "loading"}
                    className="tool-tile disabled:opacity-50"
                  >
                    <span className="tool-ico">✓</span>{loginByProfile[p.id]?.state === "loading" ? "Checking…" : "Login check"}
                  </button>
                  {p.browser === "firefox" ? (
                    <button disabled className="tool-tile opacity-50" title="Code access sirf Chrome profiles ke liye hai">
                      <span className="tool-ico">⌘</span>Code access (Chrome only)
                    </button>
                  ) : (
                    <button
                      onClick={() => mintAgentToken(p.id)}
                      disabled={busy || agentByProfile[p.id]?.state === "loading" || agentByProfile[p.id]?.state === "ready"}
                      className="tool-tile disabled:opacity-50"
                    >
                      <span className="tool-ico">⌘</span>{agentByProfile[p.id]?.state === "loading" ? "Making key…" : "Code access"}
                    </button>
                  )}
                  {p.running ? (
                    <button onClick={() => beginEdit(p)} disabled={busy} className="tool-tile disabled:opacity-50">
                      <span className="tool-ico">✎</span>Edit
                    </button>
                  ) : (
                    <button onClick={() => beginDelete(p.id)} disabled={busy} className="tool-tile text-rose-300 disabled:opacity-50">
                      <span className="tool-ico">✕</span>Delete
                    </button>
                  )}
                </div>

                {restartConfirmId === p.id && (
                  <div className="mt-3 rounded-xl border border-amber-400/20 bg-amber-400/5 px-4 py-3">
                    <p className="text-sm leading-relaxed text-amber-100">
                      Chal raha {p.browser === "firefox" ? "browser" : "Chrome"} band karke usi profile mein dobara khulega — tabs restore ho jayenge.
                    </p>
                    <div className="mt-3 flex flex-wrap gap-2">
                      <button onClick={() => restartBrowser(p.id)} disabled={busy} className="btn btn-primary disabled:opacity-50">
                        {busy ? "Working…" : "Haan, dobara kholo"}
                      </button>
                      <button onClick={() => setRestartConfirmId(null)} disabled={busy} className="btn btn-ghost disabled:opacity-50">
                        Cancel
                      </button>
                    </div>
                  </div>
                )}
                {inboxByProfile[p.id] && <p className="mt-2 text-sm text-zinc-400">{inboxByProfile[p.id]}</p>}
                {filesByProfile[p.id] && <p className="mt-2 text-sm text-zinc-400">{filesByProfile[p.id]}</p>}
                <LoginResultView ui={loginByProfile[p.id]} />

                {agentByProfile[p.id]?.state === "error" && (
                  <p className="mt-2 text-sm text-rose-300">{agentByProfile[p.id].message}</p>
                )}
                {agentByProfile[p.id]?.state === "ready" && (
                  <div className="mt-3 rounded-xl border border-emerald-400/20 bg-emerald-400/5 px-4 py-3">
                    <p className="text-sm leading-relaxed text-emerald-100">
                      Ye address jis AI agent ko doge, wo is profile ke browser ko <strong>code se</strong> chala sakega — stream se kai guna tez. Sirf is profile ke liye hai
                      {agentByProfile[p.id].expiresAt ? <> , aur {new Date(agentByProfile[p.id].expiresAt as string).toLocaleString()} tak chalega</> : null}.
                    </p>
                    <div className="mt-3 flex flex-wrap items-center gap-2">
                      <code className="min-w-0 flex-1 select-all break-all rounded-lg bg-black/40 px-3 py-2 font-mono text-xs text-emerald-200">{agentByProfile[p.id].cdpBase}</code>
                      <button onClick={() => copyAgentBase(p.id, agentByProfile[p.id].cdpBase ?? "")} className="btn btn-ghost">
                        {copiedId === p.id ? "Copy ho gaya ✓" : "Copy"}
                      </button>
                      <button onClick={() => revokeAgentToken(p.id)} className="btn btn-danger">
                        Chaabi khatam karo
                      </button>
                    </div>
                  </div>
                )}
              </>
            )}
            </div>
          </div>
          );
        })}
      </div>
      {status && profiles.length === 0 && (
        <p className="mt-4 text-sm text-zinc-400">No profiles yet — create your first profile below, then start it from here.</p>
      )}

      <div className="mt-6 rounded-2xl border border-dashed border-[#2A3557] p-5">
        <h3 className="text-lg font-bold text-white">New profile</h3>
        {atProfileLimit ? (
          <p className="mt-2 text-sm text-zinc-400">Profile limit reached ({PROFILE_LIMIT}).</p>
        ) : (
          <>
            <div className="mt-3 flex flex-wrap gap-3">
              <input
                value={newName}
                onChange={(e) => setNewName(e.target.value)}
                placeholder="Profile name (e.g. Work)"
                maxLength={40}
                className="field min-w-48 flex-1"
              />
              <select
                value={newBrowser}
                onChange={(e) => setNewBrowser(e.target.value)}
                className="field"
              >
                <option value="chromium">Google Chrome</option>
                <option value="firefox">Firefox</option>
                    <option value="opera">Opera (free VPN built in)</option>
              </select>
              <button onClick={addProfile} disabled={busy || !newName.trim()} className="btn btn-primary disabled:cursor-not-allowed disabled:opacity-40">
                {busy ? "Working…" : "Add profile"}
              </button>
            </div>
            <input
              value={newDescription}
              onChange={(e) => setNewDescription(e.target.value)}
              placeholder="Ye profile kis kaam ke liye hai (optional)"
              maxLength={200}
              className="field mt-3 w-full"
            />
          </>
        )}
      </div>

      {/* Backup host (Codespace) power — CLEARLY separated from the PC host
          above. These buttons control ONLY the old backup Codespace host;
          they never touch the PC host. Both actions ask for confirmation
          first. The buttons are never hidden when power is configured —
          when neither action applies, a note says why. */}
      {!!power?.configured && (
        <div className="mt-5 rounded-2xl border border-white/10 bg-white/[0.02] p-4">
          <h3 className="text-sm font-semibold text-white">⏰ Backup host (Codespace) — sirf backup ke liye</h3>
          <p className="mt-1.5 text-sm leading-relaxed text-zinc-400">
            Ye buttons sirf purane backup host (GitHub Codespace) ke liye hain. Aap ka roz ka host aap ka apna PC hai —
            ye buttons PC ko control <span className="font-semibold text-zinc-200">NAHI</span> karte.
          </p>

          {confirmPower === "wake" ? (
            <div className="mt-3 rounded-xl border border-emerald-400/20 bg-emerald-400/5 px-4 py-3">
              <p className="text-sm leading-relaxed text-emerald-100">
                Backup host ko jagayein? Ye GitHub Codespace wala backup host jage ga — aap ka PC host is se nahi jage ga.
                Takreeban 1–2 minute lagte hain, aur jaga hua Codespace aap ke free hours khata hai.
              </p>
              <div className="mt-3 flex flex-wrap gap-2">
                <button onClick={wake} disabled={busy} className="btn btn-primary disabled:opacity-50">
                  {busy ? "Working…" : "⏰ Haan, wake karo"}
                </button>
                <button onClick={() => setConfirmPower(null)} disabled={busy} className="btn btn-ghost disabled:opacity-50">
                  Cancel
                </button>
              </div>
            </div>
          ) : confirmPower === "sleep" ? (
            <div className="mt-3 rounded-xl border border-amber-400/20 bg-amber-400/5 px-4 py-3">
              <p className="text-sm leading-relaxed text-amber-100">
                Backup host ko sulayein? Chal raha browser pehle stop hoga (profile save ho jayega), phir Codespace host so
                jayega taake aap ke free hours bachen. Aap ka PC host chalta rahega — ye sirf backup host ke liye hai.
              </p>
              <div className="mt-3 flex flex-wrap gap-2">
                <button onClick={sleep} disabled={busy} className="btn btn-light disabled:opacity-50">
                  {busy ? "Working…" : "🌙 Haan, sleep karo"}
                </button>
                <button onClick={() => setConfirmPower(null)} disabled={busy} className="btn btn-ghost disabled:opacity-50">
                  Cancel
                </button>
              </div>
            </div>
          ) : (
            <div className="mt-3 flex flex-wrap items-center gap-2">
              {csAsleep && !hostReady && (
                <button onClick={() => setConfirmPower("wake")} disabled={busy} className="btn btn-primary disabled:opacity-50">
                  ⏰ Wake backup host
                </button>
              )}
              {csStarting && (
                <button disabled className="btn btn-ghost cursor-wait">
                  Backup host is starting…
                </button>
              )}
              {(hostReady || csAwake) && (
                <button onClick={() => setConfirmPower("sleep")} disabled={busy} className="btn btn-ghost disabled:opacity-50" title="Stops the running browser first (profile is saved), then puts the BACKUP Codespace host to sleep. Your PC host is not affected.">
                  🌙 Sleep backup host
                </button>
              )}
              {!csAsleep && !csStarting && !hostReady && !csAwake && (
                <p className="text-sm text-zinc-500">Backup host ki halat abhi maloom nahi — thodi der mein panel khud update ho jayega.</p>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
