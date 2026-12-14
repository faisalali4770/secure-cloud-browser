// Secure Cloud Browser — Orchestrator service (runs on the Docker host). v27
//
// This is the ONLY component allowed to manage browser containers. The web
// app (Vercel) calls it over an internal/token-protected HTTP API — it never
// touches the Docker socket itself.
//
// Plain Node.js (built-ins only, no npm dependencies):  node server.js
// Docker is driven through the `docker` CLI with argument arrays (no shell),
// so profile/session values can never become shell injection.
//
// Endpoints (all except /health and /s/* require: Authorization: Bearer <ORCHESTRATOR_INTERNAL_TOKEN>)
//   GET  /health                          -> { ok, docker, image }
//   POST /containers                      -> launch one container for a profile.
//        Session lock (v19): if the profile already has a live session, this
//        RECONNECTS to it (same sessionId, browser NOT restarted) — unless a
//        stream screen is connected to it right now, in which case it answers
//        409 { error: "session_in_use", startedAt, streamConnected: true }
//        and leaves the session untouched. Body { force: true } explicitly
//        replaces the live session with a fresh one; body { mode: "attach" }
//        explicitly joins the live session even while its screen is connected.
//   GET  /containers/:sessionId           -> { status, session }
//   POST /containers/:sessionId/stop      -> stop + remove the container
//   POST /profiles/:profileId/reconnect   -> { handle | null, session | null }
//        `session` is the additive per-profile truth object
//        { active, startedAt, streamConnected } (null when no session).
//   POST /profiles/:profileId/restart-browser -> (v20) gracefully restart
//        ONLY the browser inside the profile's running container (same
//        container, same session, profile data untouched). 409
//        { error: "no_live_session" } when nothing is running.
//   POST /profiles/:profileId/inbox       -> (v20) raw file upload; the file
//        name travels in the x-file-name header (sanitized to a basename),
//        the profile's storageKey in the x-storage-key header. The bytes
//        land in <profile>/Inbox (bind-mounted into the container at
//        /profile/Inbox and symlinked into the browser user's home at
//        container start, so the file picker can reach it). 25 MB cap.
//   POST /profiles/:profileId/login-check -> (v20) sign-in ESTIMATE: reads a
//        COPY of the profile's cookie database and returns, per known site,
//        only { site, likelySignedIn } booleans — cookie values are never
//        read out, returned, or logged. Body may carry { storageKey } so a
//        stopped profile can be checked too.
//   POST /profiles/:profileId/agent-token  -> (v21) mint a scoped CODE
//        ACCESS token for one profile: { token, expiresAt }. The raw token
//        is returned once; only its SHA-256 is kept (agent-tokens.json).
//        Body { ttlMinutes } optional (default 720, cap 1440).
//   DELETE /profiles/:profileId/agent-token -> (v21) revoke that profile's
//        code-access tokens.
//   /cdp/:agentToken/<devtools path>       -> (v21) CODE ACCESS: proxies
//        the Chrome DevTools Protocol (HTTP + WebSocket) to the profile's
//        LIVE Chromium container. Authorized by the scoped agent token
//        alone (never the internal token; never reachable without one).
//        The container DevTools port is published on 127.0.0.1 only,
//        exactly like the streaming port.
//   POST /profiles/:profileId/files-token -> (v22) single-use 5-minute
//        token for the FILES manager of one profile: { token, expiresAt }.
//        Body { storageKey } so a stopped profile works too.
//   GET  /f/:token  -> (v22) trades the token for a 12 h cookie (Path=/f)
//        and serves the file manager at /f/ (list / upload in chunks /
//        download / new folder / delete / unzip), all strictly inside
//        <profile>/Files, which the browser sees at /profile/Files and
//        as /home/browser/Files (Home -> Files), exactly like Inbox.
//   (v23) With FILES_ROOT set (e.g. /mnt/e/SCB-Files), each live profile's
//        Files folder is auto-synced both ways with FILES_ROOT/<profile
//        name> every few seconds (no deletes), and Chrome's download
//        folder is pointed at Files. Launch body may carry { label }.
//   POST /containers/:sessionId/stream-token { tokenHash, expiresAt }
//   GET  /s/:sessionId/:rawToken          -> validates the single-use stream
//        token (compares SHA-256 hashes), sets a 5-minute stream cookie and
//        redirects to /s/:sessionId/ which is proxied (HTTP + WebSocket) to
//        the container's streaming port on localhost only.
//
// Containers are NEVER published on a public interface: each one binds its
// streaming port to 127.0.0.1 on an ephemeral host port, reachable only
// through this service's token gate (or directly on the host itself).

"use strict";
const http = require("http");
const net = require("net");
const fs = require("fs");
const os = require("os");
const path = require("path");
const crypto = require("crypto");
const { execFile } = require("child_process");

const PORT = Number(process.env.ORCHESTRATOR_PORT || 8080);
const TOKEN = process.env.ORCHESTRATOR_INTERNAL_TOKEN || "";
const IMAGE = process.env.BROWSER_IMAGE || "scb-browser";
const PROFILE_ROOT = process.env.PROFILE_ROOT || path.join(__dirname, "profiles");
const PUBLIC_BASE = (process.env.ORCHESTRATOR_PUBLIC_URL || `http://localhost:${PORT}`).replace(/\/$/, "");
const STREAM_COOKIE = "scb_stream";
const KASM_BASIC = "Basic " + Buffer.from("browser:scbstream").toString("base64");

// v21.1 safety net: one bad request must never take the whole host
// down (a crash loses every in-memory session and flaps the tunnel
// while systemd restarts the service). Log and keep serving instead.
process.on("uncaughtException", (e) => {
  console.error(`[guard] uncaughtException (ignored, host zinda hai): ${e && e.stack || e}`);
});
process.on("unhandledRejection", (e) => {
  console.error(`[guard] unhandledRejection (ignored, host zinda hai): ${e && e.stack || e}`);
});

if (!TOKEN) {
  console.error("FATAL: ORCHESTRATOR_INTERNAL_TOKEN is not set. Refusing to start.");
  process.exit(1);
}

const sessions = new Map(); // sessionId -> { sessionId, containerId, hostPort, profileId, storageKey,
//   browser ("firefox" | "chromium"), streamTokenHash, streamExpiresAt,
//   streamCookieHash, streamCookieExpiresAt,
//   startedAt, streamWsCount, lastStreamSeenAt }
// v19 session lock: streamWsCount counts the KasmVNC websockets currently
// proxied for the session; lastStreamSeenAt stamps the last stream activity
// (connect / data / close). A session whose screen is connected right now
// (streamWsCount > 0) is never disturbed by a plain launch — see launch().

function docker(args, timeoutMs = 60000) {
  return new Promise((resolve, reject) => {
    execFile("docker", args, { timeout: timeoutMs }, (err, stdout, stderr) => {
      if (err) reject(new Error((stderr || err.message || "docker error").toString().trim()));
      else resolve(stdout.toString().trim());
    });
  });
}

// Like docker(), but for probe-style calls where a non-zero exit is an
// answer, not an exception (pgrep found nothing, pkill had nothing to
// kill): resolves { code, stdout } and never rejects.
function dockerCode(args, timeoutMs = 30000) {
  return new Promise((resolve) => {
    execFile("docker", args, { timeout: timeoutMs }, (err, stdout) => {
      resolve({ code: err ? (typeof err.code === "number" ? err.code : 1) : 0, stdout: (stdout || "").toString().trim() });
    });
  });
}

async function dockerAvailable() {
  try { await docker(["version", "--format", "{{.Server.Version}}"], 8000); return true; }
  catch { return false; }
}

function safeKey(v) {
  return typeof v === "string" && /^[a-zA-Z0-9_-]{1,80}$/.test(v) ? v : null;
}

function hashToken(raw) {
  return crypto.createHash("sha256").update(raw).digest("hex");
}

function sendJson(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, { "content-type": "application/json" });
  res.end(body);
}

function readBody(req) {
  return new Promise((resolve) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      try { resolve(JSON.parse(Buffer.concat(chunks).toString() || "{}")); }
      catch { resolve({}); }
    });
  });
}

// --- v21: code access (Chrome DevTools Protocol) ---------------------------
// A scoped agent token authorizes DevTools access to ONE profile's live
// Chromium session. Tokens are minted only over the internal channel
// (Bearer internal token — normally via the app, after a user sign-in);
// only their SHA-256 hashes are stored, in agent-tokens.json next to
// this file, so they survive orchestrator restarts.
const AGENT_TOKEN_FILE = path.join(__dirname, "agent-tokens.json");
const agentTokens = new Map(); // tokenHash -> { profileId, expiresAt }
try {
  const raw = JSON.parse(fs.readFileSync(AGENT_TOKEN_FILE, "utf8"));
  for (const [h, r] of Object.entries(raw)) {
    if (r && r.profileId && r.expiresAt > Date.now()) agentTokens.set(h, r);
  }
} catch { /* no token file yet */ }

function saveAgentTokens() {
  try { fs.writeFileSync(AGENT_TOKEN_FILE, JSON.stringify(Object.fromEntries(agentTokens)), { mode: 0o600 }); } catch { /* best-effort */ }
}

function mintAgentToken(profileId, ttlMinutes) {
  const ttl = Math.min(Math.max(Number(ttlMinutes) || 720, 5), 1440);
  const raw = crypto.randomBytes(32).toString("hex");
  const rec = { profileId, expiresAt: Date.now() + ttl * 60 * 1000 };
  agentTokens.set(hashToken(raw), rec);
  saveAgentTokens();
  return { token: raw, expiresAt: new Date(rec.expiresAt).toISOString() };
}

function revokeAgentTokens(profileId) {
  let n = 0;
  for (const [h, r] of [...agentTokens]) if (r.profileId === profileId) { agentTokens.delete(h); n++; }
  if (n) saveAgentTokens();
  return n;
}

function agentTokenRecord(raw) {
  if (!raw || typeof raw !== "string") return null;
  const h = hashToken(raw);
  const rec = agentTokens.get(h);
  if (!rec) return null;
  if (rec.expiresAt <= Date.now()) { agentTokens.delete(h); saveAgentTokens(); return null; }
  return rec;
}

// HTTP proxy for DevTools: buffers the (small) JSON answers so the
// webSocketDebuggerUrl can be rewritten from the container-local
// address to this service's public /cdp/<token> path.
// v21.3: Chrome ka DevTools bahar ke (docker-proxy wale) rastay par
// connection reset kar deta hai — sabit huwa ke container ke ANDAR
// loopback par jawab deta hai, bahar se nahi. Is liye teen rastay hain,
// pehla jo chal jaye wahi session ke liye yaad rakha jata hai:
//   relay — container ke andar ek chhota forwarder jo Chrome ko sirf
//           loopback connection dikhata hai (socat ya python3 se);
//   direct — container ke bridge IP par seedha (koi proxy darmiyan nahi);
//   port  — purana docker-proxy wala rasta.
const CDP_RELAY_PY = [
  "import socket,threading",
  "def pipe(a,b):",
  " try:",
  "  while True:",
  "   d=a.recv(65536)",
  "   if not d: break",
  "   b.sendall(d)",
  " except Exception: pass",
  " try: b.shutdown(socket.SHUT_WR)",
  " except Exception: pass",
  "srv=socket.socket(); srv.setsockopt(socket.SOL_SOCKET,socket.SO_REUSEADDR,1)",
  "srv.bind(('0.0.0.0',9223)); srv.listen(50)",
  "while True:",
  " c,_=srv.accept()",
  " t=socket.create_connection(('127.0.0.1',9222))",
  " threading.Thread(target=pipe,args=(c,t),daemon=True).start()",
  " threading.Thread(target=pipe,args=(t,c),daemon=True).start()",
  ""
].join("\n");

async function startCdpRelay(containerId) {
  const b64 = Buffer.from(CDP_RELAY_PY).toString("base64");
  await dockerCode(["exec", "-d", containerId, "sh", "-c",
    "command -v socat >/dev/null 2>&1 && exec socat TCP-LISTEN:9223,fork,reuseaddr TCP:127.0.0.1:9222; " +
    `echo ${b64} | base64 -d > /tmp/cdp-relay.py && nohup python3 /tmp/cdp-relay.py >/tmp/cdp-relay.log 2>&1 &`
  ], 10000);
}

function cdpTargets(s) {
  const t = [];
  if (s.cdpRelayPort) t.push({ host: "127.0.0.1", port: s.cdpRelayPort, via: "relay" });
  if (s.cdpIp) t.push({ host: s.cdpIp, port: 9222, via: "direct" });
  if (s.cdpPort) t.push({ host: "127.0.0.1", port: s.cdpPort, via: "port" });
  if (s.cdpWinner) {
    const i = t.findIndex((x) => x.via === s.cdpWinner);
    if (i > 0) { const [w] = t.splice(i, 1); t.unshift(w); }
  }
  return t;
}

function proxyCdpHttp(req, res, s, rawToken, subPath) {
  const targets = cdpTargets(s);
  const chunks = [];
  req.on("data", (c) => chunks.push(c));
  req.on("error", () => { try { res.destroy(); } catch { /* ignore */ } });
  req.on("end", () => {
    const reqBody = Buffer.concat(chunks);
    let settled = false;
    // v21.3: har nakami ka apna naam + asal wajah; saare rastay nakam
    // hon tab hi bahar jawab jata hai.
    const fail = (code, name, detail) => {
      if (settled) return;
      settled = true;
      console.error(`[cdp] ${name}: ${detail || ""} (path ${subPath})`);
      if (!res.headersSent) { try { sendJson(res, code, { error: name, detail: String(detail || "").slice(0, 200) }); } catch { /* socket gone */ } }
      else { try { res.destroy(); } catch { /* ignore */ } }
    };
    let lastErr = "";
    const attempt = (i) => {
      if (settled) return;
      if (i >= targets.length) return fail(502, "cdp_all_paths_failed", lastErr);
      const t = targets[i];
      const headers = { ...req.headers, host: `${t.host}:${t.port}` };
      delete headers.authorization;
      delete headers["content-length"];
      if (reqBody.length) headers["content-length"] = reqBody.length;
      let answered = false;
      const up = http.request({ host: t.host, port: t.port, path: subPath, method: req.method, headers }, (upRes) => {
        answered = true;
        const rchunks = [];
        upRes.on("data", (c) => rchunks.push(c));
        upRes.on("error", (e) => fail(502, "cdp_upstream_response", e && (e.code || e.message)));
        upRes.on("end", () => {
          if (settled) return;
          try {
            let body = Buffer.concat(rchunks);
            const ct = String(upRes.headers["content-type"] || "");
            if (ct.includes("json") || subPath.startsWith("/json")) {
              const proto = req.headers["x-forwarded-proto"] === "https" ? "wss" : "ws";
              const extBase = `${proto}://${req.headers.host}/cdp/${rawToken}`;
              body = Buffer.from(body.toString("utf8").replace(/wss?:\/\/[^/"'\s]+(?=\/devtools\/)/g, extBase), "utf8");
            }
            // Sirf mehfooz headers + khud ki lambai — koi ajeeb
            // upstream header jawab kharab nahi kar sakta.
            const outHeaders = { "content-length": body.length };
            if (ct) outHeaders["content-type"] = ct;
            if (upRes.headers["cache-control"]) outHeaders["cache-control"] = upRes.headers["cache-control"];
            s.cdpWinner = t.via;
            settled = true;
            res.writeHead(upRes.statusCode, outHeaders);
            res.end(body);
          } catch (e) { fail(502, "cdp_proxy_throw", e && e.message); }
        });
      });
      up.setTimeout(8000, () => { try { up.destroy(); } catch { /* ignore */ } if (!answered) { lastErr = `timeout via ${t.via}`; attempt(i + 1); } });
      up.on("error", (e) => { if (!answered) { lastErr = `${t.via}: ${e && (e.code || e.message)}`; attempt(i + 1); } });
      if (reqBody.length) up.write(reqBody);
      up.end();
    };
    attempt(0);
  });
}

// --- v21.6: same-session guard -------------------------------------------
// Code access must land in the profile's DEFAULT browser context — the
// one holding the saved logins. Some agent tools open a NEW browser
// context (Target.createBrowserContext — incognito-like, empty storage),
// so every site looks logged out: the "naya session" bug. This guard
// inspects client->browser WebSocket frames on /cdp sockets only and
// refuses context creation (and tab creation aimed at a foreign context)
// with a self-explaining CDP error. Every other byte passes through
// untouched; on any parsing surprise it falls back to forwarding raw, so
// the guard itself can never break code access.
function makeCdpGuard(clientSocket, upSocket) {
  let buf = Buffer.alloc(0);
  let passthrough = false;
  let fragOpcode = 0;
  let fragFrames = [];
  let fragPayloads = [];

  function sendBlockedError(id) {
    const payload = Buffer.from(JSON.stringify({
      id: id === undefined ? null : id,
      error: {
        code: -32000,
        message: "same-session-guard: naya browser context banana band hai - is profile ka sirf DEFAULT (logged-in) session istemal karo. Majooda tab par attach karo (/json/list) ya Target.createTarget bina browserContextId ke bhejo."
      }
    }), "utf8");
    let head;
    if (payload.length < 126) { head = Buffer.from([0x81, payload.length]); }
    else if (payload.length < 65536) { head = Buffer.alloc(4); head[0] = 0x81; head[1] = 126; head.writeUInt16BE(payload.length, 2); }
    else { head = Buffer.alloc(10); head[0] = 0x81; head[1] = 127; head.writeBigUInt64BE(BigInt(payload.length), 2); }
    try { clientSocket.write(Buffer.concat([head, payload])); } catch { /* socket ja chuka */ }
  }

  // Sirf do calls roki jati hain; baqi sab ke liye { blocked: false }.
  function checkMessage(payloadBuf) {
    const text = payloadBuf.toString("utf8");
    if (text.indexOf("Target.create") === -1) return { blocked: false };
    let msg;
    try { msg = JSON.parse(text); } catch { return { blocked: false }; }
    if (!msg || typeof msg.method !== "string") return { blocked: false };
    if (msg.method === "Target.createBrowserContext") return { blocked: true, id: msg.id };
    if (msg.method === "Target.createTarget" && msg.params && msg.params.browserContextId) return { blocked: true, id: msg.id };
    return { blocked: false };
  }

  return function guard(chunk) {
    if (passthrough) { try { upSocket.write(chunk); } catch { /* */ } return; }
    try {
      buf = Buffer.concat([buf, chunk]);
      for (;;) {
        if (buf.length < 2) return;
        const b0 = buf[0], b1 = buf[1];
        const fin = (b0 & 0x80) !== 0;
        const opcode = b0 & 0x0f;
        const masked = (b1 & 0x80) !== 0;
        let len = b1 & 0x7f;
        let off = 2;
        if (len === 126) { if (buf.length < 4) return; len = buf.readUInt16BE(2); off = 4; }
        else if (len === 127) {
          if (buf.length < 10) return;
          const big = buf.readBigUInt64BE(2);
          if (big > 16777216n) { passthrough = true; upSocket.write(buf); buf = Buffer.alloc(0); return; }
          len = Number(big); off = 10;
        }
        let maskKey = null;
        if (masked) { if (buf.length < off + 4) return; maskKey = buf.subarray(off, off + 4); off += 4; }
        if (buf.length < off + len) return; // frame abhi adhoora hai — baqi bytes ka intezaar
        const rawFrame = buf.subarray(0, off + len);
        let payload = buf.subarray(off, off + len);
        if (masked && len > 0) {
          const un = Buffer.alloc(len);
          for (let i = 0; i < len; i++) un[i] = payload[i] ^ maskKey[i & 3];
          payload = un;
        }
        buf = buf.subarray(off + len);

        if (opcode >= 0x8) { upSocket.write(rawFrame); continue; } // ping/pong/close: seedha aage
        if (opcode !== 0) {
          if (fin) {
            const verdict = opcode === 1 ? checkMessage(payload) : { blocked: false };
            if (verdict.blocked) {
              console.error("[cdp] same-session-guard: naya context roka gaya");
              sendBlockedError(verdict.id);
            } else upSocket.write(rawFrame);
          } else { fragOpcode = opcode; fragFrames = [rawFrame]; fragPayloads = [payload]; }
        } else if (fragFrames.length) {
          fragFrames.push(rawFrame); fragPayloads.push(payload);
          if (fin) {
            const verdict = fragOpcode === 1 ? checkMessage(Buffer.concat(fragPayloads)) : { blocked: false };
            if (verdict.blocked) {
              console.error("[cdp] same-session-guard: naya context roka gaya (tukro mein aya tha)");
              sendBlockedError(verdict.id);
            } else for (const f of fragFrames) upSocket.write(f);
            fragOpcode = 0; fragFrames = []; fragPayloads = [];
          }
        } else upSocket.write(rawFrame); // stray continuation — as-is aage
      }
    } catch (e) {
      // Guard ki koi bhi ghalati code access ko nahi rok sakti: raw aage.
      console.error("[cdp] same-session-guard passthrough par chala gaya: " + ((e && e.message) || e));
      passthrough = true;
      try { if (buf.length) upSocket.write(buf); } catch { /* */ }
      buf = Buffer.alloc(0);
    }
  };
}

function authed(req) {
  return req.headers.authorization === `Bearer ${TOKEN}`;
}

// --- v19 session lock helpers ------------------------------------------------
// The additive per-profile truth object the app renders ("Session chal raha
// hai — since … · Screen: judi hui hai / nahi judi"). Null when no session.
function sessionInfo(s) {
  if (!s) return null;
  return {
    active: true,
    startedAt: new Date(s.startedAt || Date.now()).toISOString(),
    streamConnected: (s.streamWsCount || 0) > 0,
    country: s.country || null,
    timezone: s.tzPinned || null
  };
}

function handleOf(s, reconnected) {
  const h = { sessionId: s.sessionId, status: "running", containerRef: s.containerId.slice(0, 12), session: sessionInfo(s) };
  if (reconnected) h.reconnected = true;
  return h;
}

// Find the profile's live session, if any: first the in-memory records
// (verified against Docker — a dead container's record is dropped), then
// Docker label discovery (the orchestrator may have restarted while a
// container kept running). Returns the session record or null.
async function findLiveProfileSession(profileId) {
  for (const s of [...sessions.values()]) {
    if (s.profileId !== profileId) continue;
    if ((await containerStatus(s.sessionId)) === "running") return s;
    sessions.delete(s.sessionId); // stale record; the container is gone
  }
  const handle = await reconnect(profileId);
  if (handle) return sessions.get(handle.sessionId) || null;
  return null;
}

// --- v24: Country / IP option ---------------------------------------------
// The panel sends body.country ("us", "gb", ...). Chrome then gets a MANAGED
// POLICY proxy (policy beats every extension, so no extension — ZeeFlow
// included — can switch it off) pointing at a small exit container:
//   * Proton VPN Free (gluetun) when /etc/scb-vpn/proton.env exists and the
//     country is on Proton's free list — fast, unlimited;
//   * otherwise Tor with a fixed exit country — free, no account, slower.
// WebRTC is forced through the proxy too, so the real IP does not leak.
const NET_COUNTRIES = {
  us: { name: "United States", tz: "America/New_York" },
  gb: { name: "United Kingdom", tz: "Europe/London" },
  de: { name: "Germany", tz: "Europe/Berlin" },
  nl: { name: "Netherlands", tz: "Europe/Amsterdam" },
  fr: { name: "France", tz: "Europe/Paris" },
  ca: { name: "Canada", tz: "America/Toronto" },
  se: { name: "Sweden", tz: "Europe/Stockholm" },
  ch: { name: "Switzerland", tz: "Europe/Zurich" }
};
const PROTON_FREE = new Set(["us", "nl", "ca", "ch"]);
const PROTON_ENV = process.env.SCB_PROTON_ENV || "/etc/scb-vpn/proton.env";
const NET_DIR = path.join(path.dirname(PROFILE_ROOT), "net");

function netCountry(v) {
  const c = String(v || "").toLowerCase();
  return Object.prototype.hasOwnProperty.call(NET_COUNTRIES, c) ? c : null;
}
async function containerIp(name) {
  // Docker 29 dropped the old top-level NetworkSettings.IPAddress — read
  // the address from the container's networks instead (works on all versions).
  const out = await docker(["inspect", "--format", "{{range .NetworkSettings.Networks}}{{.IPAddress}} {{end}}", name], 10000).catch(() => "");
  const ip = out.split(/\s+/).find((x) => /^\d+\.\d+\.\d+\.\d+$/.test(x));
  if (!ip) console.error(`[net] no IP for ${name}: "${out}"`);
  return ip || null;
}
async function containerRunning(name) {
  const st = await docker(["inspect", "--format", "{{.State.Status}}", name], 10000).catch(() => "");
  return st === "running";
}
async function waitLog(name, re, ms) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const r = await dockerCode(["logs", "--tail", "200", name], 10000);
    if (re.test(r.stdout || "")) return true;
    await new Promise((x) => setTimeout(x, 2000));
  }
  return false;
}
// v24.9: Debian Tor + tor-geoipdb. Without the GeoIP database Tor cannot
// map "{gb}" to relays, so the country pin silently did nothing (a UK
// pick came out as Germany, found live 2026-12-13).
const TOR_IMAGE = "scb-tor:2";
async function ensureTorImage() {
  if ((await dockerCode(["image", "inspect", TOR_IMAGE], 10000)).code === 0) return;
  const dir = path.join(NET_DIR, "tor-image2");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "torrc.sh"), [
    "#!/bin/sh",
    "cat > /tmp/torrc <<EOF",
    "SocksPort 0.0.0.0:9050",
    "SocksPolicy accept *",
    "ExitNodes {$EXIT}",
    "StrictNodes 1",
    "GeoIPFile /usr/share/tor/geoip",
    "GeoIPv6File /usr/share/tor/geoip6",
    "DataDirectory /tmp/tordata",
    "EOF",
    "exec tor -f /tmp/torrc",
    ""
  ].join("\n"));
  fs.writeFileSync(path.join(dir, "Dockerfile"), [
    "FROM debian:bookworm-slim",
    "RUN apt-get update && apt-get install -y --no-install-recommends tor tor-geoipdb curl ca-certificates && rm -rf /var/lib/apt/lists/*",
    "COPY torrc.sh /torrc.sh",
    "RUN chmod 755 /torrc.sh",
    "CMD [\"/torrc.sh\"]",
    ""
  ].join("\n"));
  await docker(["build", "-t", TOR_IMAGE, dir], 900000);
}
async function logExitCountry(name, cc) {
  const r = await dockerCode(["exec", name, "curl", "-s", "-m", "25", "--socks5-hostname", "127.0.0.1:9050", "https://ipwho.is/?fields=ip,country_code"], 40000);
  console.log(`[net] ${cc} exit check: ${(r.stdout || "no answer").slice(0, 120)}`);
}
// v24.6: exits are reached on a FIXED address (docker bridge gateway +
// fixed port per country), not the container IP — a container IP changes
// after every Docker/WSL restart, which left Chrome with a dead proxy
// (ERR_SOCKS_CONNECTION_FAILED, found live 2026-12-13).
const CC_INDEX = Object.keys(NET_COUNTRIES);
async function bridgeGateway() {
  const gw = await docker(["network", "inspect", "bridge", "--format", "{{range .IPAM.Config}}{{.Gateway}} {{end}}"], 10000).catch(() => "");
  return (gw.split(/\s+/).find((x) => /^\d+\.\d+\.\d+\.\d+$/.test(x))) || "172.17.0.1";
}
async function publishedOk(name, innerPort, want) {
  const out = await docker(["port", name, `${innerPort}/tcp`], 10000).catch(() => "");
  return out.split("\n").some((l) => l.trim() === want);
}
async function ensureTor(cc) {
  const name = `scb-net-tor-${cc}`;
  const gw = await bridgeGateway();
  const port = 19100 + CC_INDEX.indexOf(cc);
  const want = `${gw}:${port}`;
  let fresh = false;
  const img = await docker(["inspect", "--format", "{{.Config.Image}}", name], 10000).catch(() => "");
  if (!(await containerRunning(name)) || !(await publishedOk(name, 9050, want)) || img !== TOR_IMAGE) {
    await ensureTorImage();
    await docker(["rm", "-f", name], 30000).catch(() => "");
    await docker(["run", "-d", "--name", name, "--restart", "unless-stopped", "-p", `${want}:9050`, "-e", `EXIT=${cc}`, TOR_IMAGE], 120000);
    fresh = true;
  }
  if (fresh && (await waitLog(name, /Bootstrapped 100%/, 60000))) logExitCountry(name, cc);
  return { proxy: `socks5://${want}`, via: "tor" };
}
async function ensureProton(cc) {
  const name = `scb-net-proton-${cc}`;
  if (!(await containerRunning(name)) || !(await publishedOk(name, 8888, `${await bridgeGateway()}:${19200 + CC_INDEX.indexOf(cc)}`))) {
    // Proton Free allows ONE connection: stop another country's Proton
    // container unless a live session still uses it.
    const others = (await docker(["ps", "--format", "{{.Names}}", "--filter", "name=scb-net-proton-"], 10000).catch(() => ""))
      .split("\n").filter((n) => n && n !== name);
    for (const o of others) {
      const occ = o.replace("scb-net-proton-", "");
      if ([...sessions.values()].some((x) => x.country === occ && x.via === "proton")) return null;
      await docker(["rm", "-f", o], 30000).catch(() => "");
    }
    await docker(["rm", "-f", name], 30000).catch(() => "");
    await docker(["run", "-d", "--name", name, "--restart", "unless-stopped",
      "-p", `${await bridgeGateway()}:${19200 + CC_INDEX.indexOf(cc)}:8888`,
      "--cap-add", "NET_ADMIN", "--device", "/dev/net/tun",
      "--env-file", PROTON_ENV,
      "-e", "VPN_SERVICE_PROVIDER=protonvpn", "-e", "FREE_ONLY=on",
      "-e", `SERVER_COUNTRIES=${NET_COUNTRIES[cc].name}`,
      "-e", "HTTPPROXY=on", "-e", "HTTPPROXY_LISTENING_ADDRESS=:8888",
      "qmcgaw/gluetun"], 600000);
  }
  if (!(await waitLog(name, /Public IP address is/i, 60000))) return null;
  return { proxy: `http://${await bridgeGateway()}:${19200 + CC_INDEX.indexOf(cc)}`, via: "proton" };
}
async function prepareCountry(cc) {
  if (!cc) return null;
  if (PROTON_FREE.has(cc) && fs.existsSync(PROTON_ENV)) {
    try { const r = await ensureProton(cc); if (r) return r; }
    catch (e) { console.error("[net] proton " + cc + ": " + ((e && e.message) || e)); }
  }
  const t = await ensureTor(cc).catch((e) => { console.error("[net] tor " + cc + ": " + ((e && e.message) || e)); return null; });
  if (t) console.log(`[net] ${cc} via ${t.via} ${t.proxy}`);
  return t;
}
function writeNetPolicy(sessionId, proxy) {
  fs.mkdirSync(NET_DIR, { recursive: true });
  const file = path.join(NET_DIR, `policy-${sessionId}.json`);
  fs.writeFileSync(file, JSON.stringify({
    ProxySettings: { ProxyMode: "fixed_servers", ProxyServer: proxy },
    WebRtcIPHandling: "disable_non_proxied_udp"
  }));
  fs.chmodSync(file, 0o644);
  return file;
}

async function launch(body) {
  const profileId = safeKey(body.profileId);
  const storageKey = safeKey(body.storageKey);
  if (!profileId || !storageKey) throw Object.assign(new Error("invalid profileId/storageKey"), { http: 400 });

  // Session lock: a live session for this profile is REUSED, never silently
  // replaced. Only an explicit force replaces it, and only an explicit
  // attach joins it while its screen is connected.
  const existing = await findLiveProfileSession(profileId);
  if (existing) {
    if (typeof body.label === "string" && body.label) existing.label = body.label; // v23: sync folder name
    const streamBusy = (existing.streamWsCount || 0) > 0;
    const wantCc = netCountry(body.country);
    const wantTz = body.tzPinned === true && typeof body.timezone === "string" ? body.timezone : null;
    const countryChanged = (body.country !== undefined && (existing.country || null) !== wantCc)
      || (body.tzPinned !== undefined && (existing.tzPinned || null) !== wantTz); // v25: time zone change too
    if (!streamBusy && countryChanged) {
      await stop(existing.sessionId); // v24: new country → fresh browser
    } else if (!streamBusy) return handleOf(existing, true); // reconnect — browser untouched
    else if (body.force === true) {
      await stop(existing.sessionId); // explicit replacement — fall through and create fresh
    } else if (body.mode === "attach") {
      return handleOf(existing, true); // explicit join of the live session
    } else {
      throw Object.assign(new Error("session_in_use"), {
        http: 409,
        body: { error: "session_in_use", startedAt: new Date(existing.startedAt || Date.now()).toISOString(), streamConnected: true }
      });
    }
  }

  if (!(await dockerAvailable())) {
    throw Object.assign(new Error("Docker is not available on this host — the browser cannot start."), { http: 503 });
  }
  const sessionId = crypto.randomUUID();
  // Per-profile browser choice: "firefox" launches the Firefox image,
  // anything else (including absent) launches the default Chromium image.
  // v27: "opera" launches the Opera image (Chromium-based, own free VPN).
  const image = body.browser === "firefox" ? "scb-firefox" : body.browser === "opera" ? "scb-opera" : IMAGE;
  const browserKind = body.browser === "firefox" ? "firefox" : body.browser === "opera" ? "opera" : "chromium";
  const limits = body.limits || {};
  const cpus = String(limits.cpu || 2);
  const memory = `${Number(limits.memoryMb || 2048)}m`;
  const profileDir = path.join(PROFILE_ROOT, storageKey);
  fs.mkdirSync(profileDir, { recursive: true, mode: 0o700 });

  // v21.4: stable device identity per profile. A fresh container normally
  // gets a random hostname and a brand-new /etc/machine-id, so Google sees
  // a NEW machine on every Start and kills ONLY its own session cookies
  // (other sites stay signed in — their cookies simply persist). Persist
  // one machine-id inside the profile dir and pin the hostname, so every
  // Start presents the same device Google already knows.
  const machineIdFile = path.join(profileDir, ".scb-machine-id");
  try {
    if (!fs.existsSync(machineIdFile)) {
      fs.writeFileSync(machineIdFile, crypto.randomBytes(16).toString("hex") + "\n", { mode: 0o600 });
    }
  } catch (e) { console.error("[identity] machine-id issue: " + ((e && e.message) || e)); }
  // v22.2: the Files folder lives INSIDE the profile dir (like Inbox),
  // so it rides on the existing /profile mount — no extra mount at all.
  // An extra bind mount of a Windows drive (/mnt/e) broke the KasmVNC
  // screen websocket (found live 2026-12-11, twice).
  try { ensureFilesDir(storageKey); }
  catch (e) { console.error("[files] Files folder not created: " + ((e && e.message) || e)); }
  // v23: Chrome downloads go straight into Files (see setChromeDownloadDir).
  setChromeDownloadDir(profileDir, browserKind === "opera" ? "opera" : "chromium");
  markChromeCleanExit(profileDir, browserKind === "opera" ? "opera" : "chromium");
  // v24: country / exit proxy (Chromium only).
  const country = browserKind === "chromium" ? netCountry(body.country) : null;
  let net = null;
  if (country) {
    net = await prepareCountry(country);
    if (!net) throw Object.assign(new Error("country_unavailable"), { http: 502, body: { error: "country_unavailable", country } });
  }
  // v25: a time zone the user pinned on the card (e.g. to match a VPN
  // extension's country) wins over the country's default zone.
  const tzPinned = body.tzPinned === true && typeof body.timezone === "string" && /^[A-Za-z_]+(\/[A-Za-z0-9_+-]+){0,2}$/.test(body.timezone) ? body.timezone : null;
  const stableHostname = "scb-" + (String(storageKey).toLowerCase().replace(/[^a-z0-9-]/g, "").slice(0, 40) || "browser");

  const args = [
    "run", "-d",
    "--name", `scb-${sessionId}`,
    "--label", `scb.session=${sessionId}`,
    "--label", `scb.profile=${profileId}`,
    "--cpus", cpus,
    "--memory", memory,
    "-p", "127.0.0.1::6901",
    "-v", `${profileDir}:/profile`,
    "--hostname", stableHostname,
    ...(fs.existsSync(machineIdFile) ? ["-v", `${machineIdFile}:/etc/machine-id:ro`] : []),
    "-e", `TZ=${tzPinned || (country ? NET_COUNTRIES[country].tz : (body.timezone || "UTC"))}`,
    "--label", `scb.tz=${tzPinned || ""}`,
    "--label", `scb.country=${country || ""}`,
    "--label", `scb.via=${net ? net.via : ""}`
  ];
  if (net) {
    const pol = writeNetPolicy(sessionId, net.proxy);
    // Chromium (Debian) and Google Chrome read different policy folders —
    // mount into both so the proxy applies whichever build the image has.
    args.push("-v", `${pol}:/etc/chromium/policies/managed/scb-net.json:ro`);
    args.push("-v", `${pol}:/etc/opt/chrome/policies/managed/scb-net.json:ro`);
  }
  // v21: Chromium also publishes its DevTools port on localhost only —
  // the code-access proxy below is the only way in.
  if (body.browser !== "firefox") args.push("-p", "127.0.0.1::9222", "-p", "127.0.0.1::9223");
  // v27: every browser gets a 1 GB /dev/shm (Docker's 64 MB default made
  // Chrome slow on heavy pages; Firefox already had it).
  args.push("--shm-size", "1g");
  args.push(image);
  const containerId = await docker(args, 120000);
  const info = JSON.parse(await docker(["inspect", containerId]));
  const hostPort = Number(info[0].NetworkSettings.Ports["6901/tcp"][0].HostPort);
  const cdpPort = info[0].NetworkSettings.Ports["9222/tcp"] ? Number(info[0].NetworkSettings.Ports["9222/tcp"][0].HostPort) : null;
  const cdpRelayPort = info[0].NetworkSettings.Ports["9223/tcp"] ? Number(info[0].NetworkSettings.Ports["9223/tcp"][0].HostPort) : null;
  const cdpIp = info[0].NetworkSettings.IPAddress || Object.values(info[0].NetworkSettings.Networks || {}).map((n) => n && n.IPAddress).find(Boolean) || null;
  sessions.set(sessionId, {
    sessionId, containerId, hostPort, cdpPort, cdpRelayPort, cdpIp, profileId, storageKey, browser: browserKind,
    label: typeof body.label === "string" ? body.label : null,
    country: country || null, via: net ? net.via : null, tzPinned,
    streamTokenHash: null, streamExpiresAt: 0,
    startedAt: Date.now(), streamWsCount: 0, lastStreamSeenAt: 0
  });
  // v24.5: one live browser per profile — stop any OLDER container of this
  // same profile (leftovers after host restarts ate RAM on 8 GB laptops).
  try {
    const olds = (await docker(["ps", "-a", "--filter", `label=scb.profile=${profileId}`, "--format", "{{.ID}} {{.Label \"scb.session\"}}"], 10000).catch(() => ""))
      .split("\n").map((l) => l.trim().split(/\s+/)).filter((x) => x[0] && x[1] && x[1] !== sessionId);
    for (const [cid, osid] of olds) {
      console.log(`[heal] ${new Date().toISOString()} stopping old browser ${String(osid).slice(0, 8)} of the same profile`);
      await docker(["stop", "-t", "15", cid], 30000).catch(() => "");
      await docker(["rm", "-f", cid], 30000).catch(() => "");
      sessions.delete(osid); healState.delete(osid);
      try { fs.unlinkSync(path.join(NET_DIR, `policy-${osid}.json`)); } catch { /* none */ }
    }
  } catch (e) { console.error("[heal] old-session cleanup: " + ((e && e.message) || e)); }
  // Wait until the browser actually answers on its stream port before
  // returning — otherwise the app opens the stream tab onto a server that
  // is still starting and the user lands on a not-yet-ready screen (the
  // Codespace gate waited the same way). Any HTTP answer counts, including
  // KasmVNC's 401 auth challenge.
  const deadline = Date.now() + 45000;
  while (Date.now() < deadline) {
    const up = await new Promise((resolve) => {
      const r = http.get({ host: "127.0.0.1", port: hostPort, path: "/", timeout: 2500 }, (res) => { res.resume(); resolve(true); });
      r.on("error", () => resolve(false));
      r.on("timeout", () => { r.destroy(); resolve(false); });
    });
    if (up) break;
    await new Promise((r) => setTimeout(r, 1500));
  }
  // Inbox (v20): the upload landing folder lives in the persistent profile
  // dir (= /profile/Inbox inside the container). Link it into the browser
  // user's home and Downloads so the browser's file picker reaches it in
  // one click. Best-effort on purpose: a failed link must never fail a
  // launch — the folder itself is still reachable at /profile/Inbox.
  try { fs.mkdirSync(path.join(profileDir, "Inbox"), { recursive: true }); } catch { /* non-fatal */ }
  await dockerCode(["exec", containerId, "sh", "-c",
    'mkdir -p /profile/Inbox "$HOME/Downloads" && ln -sfn /profile/Inbox "$HOME/Inbox" && ln -sfn /profile/Inbox "$HOME/Downloads/Inbox"; [ -d /profile/Files ] && ln -sfn /profile/Files "$HOME/Files"; exit 0'
  ], 10000);
  // v21: the image xstartup launches Chrome WITHOUT the DevTools flags,
  // so relaunch it once — gracefully, via the exact restartBrowser flow —
  // with code access enabled. Best-effort on purpose: the stream session
  // is fully usable even if this fails.
  if (browserKind === "chromium" || browserKind === "opera") {
    try { await restartBrowser(profileId); } catch { /* stream still works */ }
    try { await startCdpRelay(containerId); } catch { /* doosre rastay maujood hain */ }
  }
  return { sessionId, status: "running", containerRef: containerId.slice(0, 12), session: sessionInfo(sessions.get(sessionId)) };
}

async function containerStatus(sessionId) {
  const s = sessions.get(sessionId);
  if (!s) return "stopped";
  try {
    const state = await docker(["inspect", "--format", "{{.State.Status}}", s.containerId], 10000);
    return state === "running" ? "running" : "stopped";
  } catch { return "stopped"; }
}

async function stop(sessionId) {
  const s = sessions.get(sessionId);
  if (!s) return;
  // v23.5: graceful stop first — Chrome gets SIGTERM and up to 15 s to save
  // cookies/logins (no "Restore pages", no lost sign-ins), then remove.
  try { await docker(["stop", "-t", "15", s.containerId], 30000); } catch { /* already gone */ }
  try { await docker(["rm", "-f", s.containerId], 30000); } catch { /* already gone */ }
  try { fs.unlinkSync(path.join(NET_DIR, `policy-${sessionId}.json`)); } catch { /* none */ }
  sessions.delete(sessionId);
}

async function reconnect(profileId) {
  const out = await docker(["ps", "--filter", `label=scb.profile=${profileId}`, "--format", "{{.ID}} {{.Label \"scb.session\"}}"], 10000).catch(() => "");
  if (!out) return null;
  const [containerId, sessionId] = out.split("\n")[0].split(/\s+/);
  if (!containerId || !sessionId) return null;
  if (!sessions.has(sessionId)) {
    const info = JSON.parse(await docker(["inspect", containerId]));
    const hostPort = Number(info[0].NetworkSettings.Ports["6901/tcp"][0].HostPort);
    const cdpPort = info[0].NetworkSettings.Ports["9222/tcp"] ? Number(info[0].NetworkSettings.Ports["9222/tcp"][0].HostPort) : null;
    const cdpRelayPort = info[0].NetworkSettings.Ports["9223/tcp"] ? Number(info[0].NetworkSettings.Ports["9223/tcp"][0].HostPort) : null;
    const cdpIp = info[0].NetworkSettings.IPAddress || Object.values(info[0].NetworkSettings.Networks || {}).map((n) => n && n.IPAddress).find(Boolean) || null;
    // A rediscovered session keeps its real age: the container's creation
    // time is the closest truthful startedAt after an orchestrator restart.
    const startedAt = Date.parse(info[0].Created) || Date.now();
    const lbl = (info[0].Config && info[0].Config.Labels) || {};
    // Browser kind from the container's image (v20, for restart-browser):
    // the Firefox image is "scb-firefox"; anything else is the Chrome image.
    const imgName = (info[0].Config && info[0].Config.Image) || "";
    const browser = /firefox/i.test(imgName) ? "firefox" : /opera/i.test(imgName) ? "opera" : "chromium";
    // v23: the storageKey is the folder mounted at /profile — recovered so
    // the Files sync keeps running after an orchestrator restart.
    const pm = (info[0].Mounts || []).find((m) => m && m.Destination === "/profile");
    const storageKey = pm && pm.Source ? safeKey(path.basename(pm.Source)) : null;
    sessions.set(sessionId, {
      sessionId, containerId, hostPort, cdpPort, cdpRelayPort, cdpIp, profileId, browser, streamTokenHash: null, streamExpiresAt: 0,
      ...(storageKey ? { storageKey } : {}),
      startedAt, streamWsCount: 0, lastStreamSeenAt: 0,
      country: lbl["scb.country"] || null, via: lbl["scb.via"] || null, tzPinned: lbl["scb.tz"] || null
    });
  }
  return { sessionId, status: "running", containerRef: containerId.slice(0, 12) };
}

// Delete a profile completely: stop any live session of it, then remove its
// saved data directory. The directory is resolved strictly inside
// PROFILE_ROOT — a storageKey can never escape it (safeKey charset + the
// prefix check below).
async function deleteProfile(body) {
  const storageKey = safeKey(body && body.storageKey);
  const profileId = body && body.profileId ? safeKey(body.profileId) : null;
  if (!storageKey) throw Object.assign(new Error("invalid storageKey"), { http: 400 });
  for (const [sid, s] of [...sessions]) {
    if (s.storageKey === storageKey || (profileId && s.profileId === profileId)) {
      try { await docker(["rm", "-f", s.containerId], 30000); } catch { /* already gone */ }
      sessions.delete(sid);
    }
  }
  // v26: the profile's PC folder goes too — only when its .scb-profile
  // marker proves it belongs to this profile.
  if (SYNC_ROOT && fs.existsSync(SYNC_ROOT)) {
    const pc = syncDirPathOnly(storageKey);
    try {
      if (pc && pc.startsWith(SYNC_ROOT + path.sep) && fs.readFileSync(path.join(pc, ".scb-profile"), "utf8").trim() === storageKey) {
        fs.rmSync(pc, { recursive: true, force: true });
        console.log(`[sync] profile deleted -> PC folder removed: ${pc}`);
      }
    } catch { /* no folder */ }
  }
  const dir = path.join(PROFILE_ROOT, storageKey);
  if (dir.startsWith(PROFILE_ROOT + path.sep)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  return { ok: true };
}

// --- v20: restart ONLY the browser inside the running container ------------
// The container, the session record and the profile data are all left
// exactly as they are; only the browser process is gracefully terminated
// and relaunched with the image xstartup's own command line (same flags,
// same profile dir, on the VNC display). The graceful SIGTERM matters:
// Chrome commits its cookie store on a clean exit — a hard kill is what
// used to roll logins back. Process finding/killing uses /proc + shell
// builtins only (the slim images carry no procps), and the match pattern
// is assembled from pieces so the probing shell's own command line never
// matches itself.
async function restartBrowser(profileId) {
  const s = await findLiveProfileSession(profileId);
  if (!s) {
    throw Object.assign(new Error("no_live_session"), {
      http: 409,
      body: { error: "no_live_session", message: "Is profile ka koi session chal nahi raha — pehle browser Start karo." }
    });
  }
  const ff = s.browser === "firefox";
  const op = s.browser === "opera";
  // Assembled-in-pieces match patterns (see the note above): Chrome is
  // found by its user-data-dir, Firefox by its -profile argument.
  const patExpr = ff ? "A='-profile /profile/firefo'; B='x'; PAT=\"$A$B\""
    : op ? "A='user-data-dir=/profile/oper'; B='a'; PAT=\"$A$B\""
    : "A='user-data-dir=/profile/chromi'; B='um'; PAT=\"$A$B\"";
  const killScript = (sig) =>
    `${patExpr}; for d in /proc/[0-9]*; do c=$(tr '\\0' ' ' < "$d/cmdline" 2>/dev/null); case "$c" in *"$PAT"*) kill -${sig} "\${d#/proc/}" 2>/dev/null;; esac; done; exit 0`;
  const probeScript =
    `${patExpr}; for d in /proc/[0-9]*; do c=$(tr '\\0' ' ' < "$d/cmdline" 2>/dev/null); case "$c" in *"$PAT"*) exit 0;; esac; done; exit 1`;
  const probeAlive = async () => (await dockerCode(["exec", s.containerId, "sh", "-c", probeScript], 10000)).code === 0;

  await dockerCode(["exec", s.containerId, "sh", "-c", killScript("TERM")], 15000);
  const deadline = Date.now() + 20000;
  let gone = false;
  while (Date.now() < deadline) {
    if (!(await probeAlive())) { gone = true; break; }
    await new Promise((r) => setTimeout(r, 1000));
  }
  if (!gone) {
    await dockerCode(["exec", s.containerId, "sh", "-c", killScript("KILL")], 15000);
    await new Promise((r) => setTimeout(r, 1000));
  }
  // Same stale-lock cleanup the image's xstartup performs before launching.
  await dockerCode(["exec", s.containerId, "sh", "-c", ff
    ? "rm -f /profile/firefox/.parentlock /profile/firefox/lock"
    : op ? "rm -f /profile/opera/SingletonLock /profile/opera/SingletonSocket /profile/opera/SingletonCookie"
    : "rm -f /profile/chromium/SingletonLock /profile/chromium/SingletonSocket /profile/chromium/SingletonCookie"], 10000);
  if (!ff && s.storageKey) markChromeCleanExit(path.join(PROFILE_ROOT, s.storageKey), op ? "opera" : "chromium");
  // Relaunch: the xstartup's exact browser command line (minus its
  // trailing "&" — docker exec -d detaches instead), on display :1, from
  // the browser user's home, with the same session env unsets.
  const launchCmd = ff
    ? "exec firefox-esr -profile /profile/firefox -no-remote -width 1024 -height 768"
    : op ? "exec opera --user-data-dir=/profile/opera --no-sandbox --disable-gpu --no-first-run --no-default-browser-check --password-store=basic --restore-last-session --start-maximized --remote-debugging-port=9222 --remote-debugging-address=0.0.0.0 --remote-allow-origins=* --disable-smooth-scrolling --force-device-scale-factor=1"
    : "exec google-chrome --user-data-dir=/profile/chromium --no-sandbox --disable-gpu --no-first-run --no-default-browser-check --password-store=basic --restore-last-session --start-maximized --remote-debugging-port=9222 --remote-debugging-address=0.0.0.0 --remote-allow-origins=* --disable-features=DeviceBoundSessionCredentials --disable-smooth-scrolling --force-device-scale-factor=1";
  await docker(["exec", "-d", "-e", "DISPLAY=:1", "-w", "/home/browser", s.containerId, "sh", "-c",
    `unset SESSION_MANAGER; unset DBUS_SESSION_BUS_ADDRESS; ${launchCmd}`], 15000);
  const backDeadline = Date.now() + 45000;
  let back = false;
  while (Date.now() < backDeadline) {
    if (await probeAlive()) { back = true; break; }
    await new Promise((r) => setTimeout(r, 1000));
  }
  if (!back) {
    throw Object.assign(new Error("Browser restart ke baad wapas nahi aya — profile ko Stop karke dobara Start karo."), { http: 502 });
  }
  return { ok: true, restarted: true, browser: ff ? "firefox" : op ? "opera" : "chromium", sessionId: s.sessionId };
}

// --- v20: Inbox upload -------------------------------------------------------
// The app forwards the raw file bytes; the name rides in x-file-name and
// is reduced to a plain basename before it ever touches the disk (no path
// traversal — "../evil" lands as plain "evil" inside the Inbox, never
// outside it). The landing folder is <profile>/Inbox: the profile dir is
// bind-mounted into the container at /profile, so a host-side write is
// instantly visible inside, running or stopped (a stopped profile simply
// finds the file at its next start). launch() links /profile/Inbox into
// the browser user's home/Downloads so the file picker reaches it.
const INBOX_MAX_BYTES = 25 * 1024 * 1024;

function readRawBody(req, cap) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let tooBig = false;
    req.on("data", (c) => {
      size += c.length;
      if (size > cap) { tooBig = true; chunks.length = 0; return; }
      if (!tooBig) chunks.push(c);
    });
    req.on("end", () => {
      if (tooBig) {
        reject(Object.assign(new Error("file_too_large"), { http: 413, body: { error: "file_too_large", maxBytes: cap } }));
      } else resolve(Buffer.concat(chunks));
    });
    req.on("error", () => reject(Object.assign(new Error("upload failed"), { http: 400 })));
  });
}

function sanitizeFileName(raw) {
  if (typeof raw !== "string" || !raw) return null;
  let name = raw;
  try { name = decodeURIComponent(raw); } catch { /* keep the raw value */ }
  name = name.replace(/\\/g, "/").split("/").pop() || "";
  name = name.replace(/[\x00-\x1f\x7f]/g, "").trim();
  if (!name || name === "." || name === "..") return null;
  return name.slice(0, 200);
}

async function inboxUpload(profileId, storageKeyHeader, fileNameHeader, data) {
  // The live session's storageKey is authoritative; otherwise trust the
  // header the app sent after verifying profile ownership itself — the
  // same trust model as profile delete.
  let storageKey = null;
  const s = await findLiveProfileSession(profileId).catch(() => null);
  if (s) storageKey = s.storageKey;
  else storageKey = storageKeyHeader ? safeKey(storageKeyHeader) : null;
  if (!storageKey) throw Object.assign(new Error("profile not found on this host"), { http: 404 });
  const name = sanitizeFileName(fileNameHeader);
  if (!name) throw Object.assign(new Error("invalid file name"), { http: 400 });
  const dir = path.join(PROFILE_ROOT, storageKey, "Inbox");
  fs.mkdirSync(dir, { recursive: true });
  const dest = path.join(dir, name);
  if (!dest.startsWith(dir + path.sep)) throw Object.assign(new Error("invalid file name"), { http: 400 });
  fs.writeFileSync(dest, data);
  return { ok: true, name, size: data.length };
}

// --- v20: sign-in estimate ("login andaza") ----------------------------------
// On-demand only. The profile's cookie database is COPIED to a temp file
// first (the live DB is locked while the browser runs — the
// copy-then-read technique proven in the Oct 27 diagnosis), then read with
// the dependency-free SQLite reader below. Only (host, cookie-NAME) pairs
// ever leave the reader; cookie VALUES are never copied into a result,
// a response, or a log line. The answer is an estimate by design: a
// server can kill a session while its cookies still sit on disk.
//
// Which sites: only ones whose auth-cookie names are stable public
// knowledge. make.com is deliberately NOT estimated — its session cookie
// name is not something we can justify, and a guessed check would report
// a confident-looking wrong answer.
const LOGIN_SITES = [
  { site: "google", label: "Google", hostMatch: "google.com", names: ["SID", "__Secure-1PSID", "__Secure-3PSID"] },
  { site: "instagram", label: "Instagram", hostMatch: "instagram.com", names: ["sessionid"] },
  { site: "facebook", label: "Facebook", hostMatch: "facebook.com", names: ["c_user"] }
];

function readCookieIndex(srcFile, table, hostCol) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "scb-cookies-"));
  try {
    const dst = path.join(tmp, "cookies.db");
    fs.copyFileSync(srcFile, dst);
    for (const suf of ["-wal", "-shm"]) {
      try { fs.copyFileSync(srcFile + suf, dst + suf); } catch { /* sidecar absent — fine */ }
    }
    return sqliteReadPairs(dst, table, hostCol);
  } catch { return null; } finally {
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* best effort */ }
  }
}

async function loginCheck(profileId, bodyStorageKey) {
  let storageKey = null;
  const s = await findLiveProfileSession(profileId).catch(() => null);
  if (s) storageKey = s.storageKey;
  else storageKey = bodyStorageKey ? safeKey(bodyStorageKey) : null;
  if (!storageKey) throw Object.assign(new Error("profile not found on this host"), { http: 404 });
  const dir = path.join(PROFILE_ROOT, storageKey);
  const stores = [
    { file: path.join(dir, "chromium", "Default", "Network", "Cookies"), table: "cookies", hostCol: "host_key" },
    { file: path.join(dir, "opera", "Default", "Network", "Cookies"), table: "cookies", hostCol: "host_key" },
    { file: path.join(dir, "chromium", "Default", "Cookies"), table: "cookies", hostCol: "host_key" },
    { file: path.join(dir, "firefox", "cookies.sqlite"), table: "moz_cookies", hostCol: "host" }
  ];
  const pairs = new Set();
  let storeFound = false;
  for (const st of stores) {
    if (!fs.existsSync(st.file)) continue;
    const rows = readCookieIndex(st.file, st.table, st.hostCol);
    if (rows === null) continue; // unreadable copy — try the next store
    storeFound = true;
    for (const r of rows) pairs.add(r.host + "\t" + r.name);
    if (st.table === "cookies") break; // one Chrome store is authoritative
  }
  const list = [...pairs].map((p) => p.split("\t"));
  const sites = LOGIN_SITES.map((cfg) => ({
    site: cfg.site,
    label: cfg.label,
    likelySignedIn: list.some(([h, n]) => h.includes(cfg.hostMatch) && cfg.names.includes(n))
  }));
  return { ok: true, storeFound, sites, checkedAt: new Date().toISOString() };
}

// --- minimal read-only SQLite reader (no dependencies) -----------------------
// The host's Node version is not pinned, so node:sqlite cannot be assumed.
// This implements just enough of the file format to list (host, name)
// pairs from one table: the 100-byte header, table b-tree traversal
// (interior + leaf pages, overflow chains), record decoding, column order
// taken from the table's own CREATE TABLE statement (Chrome's cookies
// schema has changed column order across versions — never hardcode it),
// and a WAL overlay (frames applied up to the last valid commit, with the
// documented checksum chain verified) so a live, not-yet-checkpointed
// database still reads current. Anything unexpected returns null instead
// of guessing.
function sqliteReadPairs(dbPath, tableName, hostColName) {
  let base;
  try { base = fs.readFileSync(dbPath); } catch { return null; }
  let walBuf = null;
  try { walBuf = fs.readFileSync(dbPath + "-wal"); } catch { /* no WAL */ }
  const hasBaseHeader = base.length >= 100 && base.toString("latin1", 0, 16) === "SQLite format 3\0";
  if (!hasBaseHeader && !walBuf) return null;
  // Page size comes from the DB header — or, for a fresh WAL database
  // whose main file has not been written yet (every page still lives in
  // the WAL), from the WAL header.
  let pageSize;
  if (hasBaseHeader) {
    const raw = base.readUInt16BE(16);
    pageSize = raw === 1 ? 65536 : raw;
  } else {
    pageSize = walBuf.length >= 12 ? walBuf.readUInt32BE(8) : 0;
  }
  if (!pageSize || pageSize < 512) return null;
  const usable = pageSize - (hasBaseHeader ? (base[20] || 0) : 0);

  // WAL overlay: pageNo -> latest committed page image.
  const walPages = new Map();
  if (walBuf) {
    try { applyWalOverlay(walBuf, pageSize, walPages); } catch { /* base pages only */ }
  }

  function getPage(n) {
    if (walPages.has(n)) return walPages.get(n);
    const off = (n - 1) * pageSize;
    if (off < 0 || off + pageSize > base.length) return null;
    return base.subarray(off, off + pageSize);
  }

  function readVarint(buf, off) {
    let v = 0;
    for (let i = 0; i < 9; i++) {
      const b = buf[off + i];
      if (b === undefined) return [v, i];
      if (i === 8) { v = v * 256 + b; return [v, 9]; }
      v = v * 128 + (b & 0x7f);
      if (!(b & 0x80)) return [v, i + 1];
    }
    return [v, 9];
  }

  function parseRecord(payload) {
    const [hdrLen, hn] = readVarint(payload, 0);
    if (!hdrLen || hdrLen > payload.length) return null;
    const types = [];
    let p = hn;
    while (p < hdrLen) { const [t, m] = readVarint(payload, p); types.push(t); p += m; }
    let off = hdrLen;
    const vals = [];
    for (const t of types) {
      if (t === 0) vals.push(null);
      else if (t >= 1 && t <= 6) {
        const sz = [0, 1, 2, 3, 4, 6, 8][t];
        let v = 0;
        for (let i = 0; i < sz; i++) v = v * 256 + (payload[off + i] || 0);
        vals.push(v); off += sz;
      } else if (t === 7) { vals.push(off + 8 <= payload.length ? payload.readDoubleBE(off) : null); off += 8; }
      else if (t === 8) vals.push(0);
      else if (t === 9) vals.push(1);
      else if (t >= 12) {
        const len = Math.floor((t - (t % 2 === 0 ? 12 : 13)) / 2);
        const slice = payload.subarray(off, off + len);
        vals.push(t % 2 === 0 ? slice : slice.toString("utf8"));
        off += len;
      } else vals.push(null);
    }
    return vals;
  }

  function cellPayload(page, cellOff) {
    const [X, n1] = readVarint(page, cellOff);
    const [, n2] = readVarint(page, cellOff + n1); // rowid — skipped
    const p = cellOff + n1 + n2;
    let local;
    if (X <= usable - 35) local = X;
    else {
      const M = Math.floor(((usable - 12) * 32) / 255) - 23;
      const K = M + ((X - M) % (usable - 4));
      local = K <= usable - 35 ? K : M;
    }
    let payload = page.subarray(p, p + local);
    if (local < X) {
      let ovf = page.readUInt32BE(p + local);
      const parts = [payload];
      let remaining = X - local;
      let guard = 0;
      while (remaining > 0 && ovf > 0 && guard++ < 100000) {
        const op = getPage(ovf);
        if (!op) break;
        const next = op.readUInt32BE(0);
        const take = Math.min(remaining, usable - 4);
        parts.push(op.subarray(4, 4 + take));
        remaining -= take;
        ovf = next;
      }
      payload = Buffer.concat(parts);
    }
    return payload;
  }

  function walkTable(rootPage, onRecord) {
    const stack = [rootPage];
    const seen = new Set();
    while (stack.length) {
      const pgNo = stack.pop();
      if (!pgNo || seen.has(pgNo)) continue;
      seen.add(pgNo);
      const page = getPage(pgNo);
      if (!page) continue;
      const hdrOff = pgNo === 1 ? 100 : 0;
      const type = page[hdrOff];
      const cellCount = page.readUInt16BE(hdrOff + 3);
      // Table b-tree page types: 0x05 = interior (12-byte header),
      // 0x0D = leaf (8-byte header). (0x02/0x0A are the INDEX b-tree
      // types — not used here; this reader only walks table trees.)
      const ptrOff = hdrOff + (type === 0x05 ? 12 : 8);
      if (type === 0x0d) {
        for (let i = 0; i < cellCount; i++) {
          const cp = page.readUInt16BE(ptrOff + i * 2);
          const rec = parseRecord(cellPayload(page, cp));
          if (rec) onRecord(rec);
        }
      } else if (type === 0x05) {
        const children = [];
        for (let i = 0; i < cellCount; i++) {
          const cp = page.readUInt16BE(ptrOff + i * 2);
          children.push(page.readUInt32BE(cp));
        }
        children.push(page.readUInt32BE(hdrOff + 8)); // rightmost subtree
        for (let i = children.length - 1; i >= 0; i--) stack.push(children[i]);
      }
    }
  }

  function parseColumns(sql) {
    const open = sql.indexOf("(");
    const close = sql.lastIndexOf(")");
    if (open < 0 || close <= open) return null;
    const inner = sql.slice(open + 1, close);
    const parts = [];
    let depth = 0;
    let cur = "";
    for (const ch of inner) {
      if (ch === "(") depth++;
      else if (ch === ")") depth--;
      if (ch === "," && depth === 0) { parts.push(cur); cur = ""; }
      else cur += ch;
    }
    if (cur.trim()) parts.push(cur);
    const cols = [];
    for (const part of parts) {
      const t = part.trim();
      if (!t || /^(primary|unique|check|foreign|constraint|key)\b/i.test(t)) continue;
      const m = t.match(/^["'`[]?([A-Za-z0-9_]+)["'`\]]?/);
      if (m) cols.push(m[1]);
    }
    return cols.length ? cols : null;
  }

  try {
    let root = null;
    let colNames = null;
    walkTable(1, (rec) => {
      // sqlite_master columns are fixed by the format: type, name,
      // tbl_name, rootpage, sql.
      if (rec[0] === "table" && rec[1] === tableName) {
        root = rec[3];
        colNames = parseColumns(String(rec[4] || ""));
      }
    });
    if (!root || !colNames) return null;
    const hostIdx = colNames.indexOf(hostColName);
    const nameIdx = colNames.indexOf("name");
    if (hostIdx < 0 || nameIdx < 0) return null;
    const pairs = [];
    walkTable(root, (rec) => {
      const h = rec[hostIdx];
      const n = rec[nameIdx];
      if (typeof h === "string" && typeof n === "string") pairs.push({ host: h, name: n });
    });
    return pairs;
  } catch { return null; }
}

// WAL overlay for the reader above: validates the header checksum and the
// per-frame checksum chain, then applies frames up to the last COMMIT
// frame (a frame whose DB-size field is non-zero). Frames after a failed
// checksum or with foreign salts are ignored, exactly as SQLite recovery
// would stop there. Returns nothing; fills `out` (pageNo -> Buffer).
function applyWalOverlay(wal, pageSize, out) {
  if (!wal || wal.length < 32) return;
  const magic = wal.readUInt32BE(0);
  if (magic !== 0x377f0682 && magic !== 0x377f0683) return;
  const walPageSize = wal.readUInt32BE(8);
  const ps = walPageSize >= 512 ? walPageSize : pageSize;
  const bigEndian = (magic & 1) === 1;
  const cks = (bytes, s1, s2) => {
    for (let i = 0; i + 8 <= bytes.length; i += 8) {
      const x = bigEndian ? bytes.readUInt32BE(i) : bytes.readUInt32LE(i);
      const y = bigEndian ? bytes.readUInt32BE(i + 4) : bytes.readUInt32LE(i + 4);
      s1 = (s1 + x + s2) >>> 0;
      s2 = (s2 + y + s1) >>> 0;
    }
    return [s1, s2];
  };
  let [s1, s2] = cks(wal.subarray(0, 24), 0, 0);
  if (s1 !== wal.readUInt32BE(24) || s2 !== wal.readUInt32BE(28)) return; // header checksum bad — WAL unusable
  const salt1 = wal.readUInt32BE(16);
  const salt2 = wal.readUInt32BE(20);
  const frameSize = 24 + ps;
  const frames = [];
  let off = 32;
  while (off + frameSize <= wal.length) {
    const pageNo = wal.readUInt32BE(off);
    const commitSize = wal.readUInt32BE(off + 4);
    if (wal.readUInt32BE(off + 8) !== salt1 || wal.readUInt32BE(off + 12) !== salt2) break;
    let c = cks(wal.subarray(off, off + 8), s1, s2);
    c = cks(wal.subarray(off + 24, off + 24 + ps), c[0], c[1]);
    if (c[0] !== wal.readUInt32BE(off + 16) || c[1] !== wal.readUInt32BE(off + 20)) break;
    s1 = c[0]; s2 = c[1];
    frames.push({ pageNo, commitSize, data: wal.subarray(off + 24, off + 24 + ps) });
    off += frameSize;
  }
  let lastCommit = -1;
  frames.forEach((f, i) => { if (f.commitSize > 0) lastCommit = i; });
  for (let i = 0; i <= lastCommit; i++) {
    if (frames[i].pageNo > 0) out.set(frames[i].pageNo, Buffer.from(frames[i].data));
  }
}

// --- v22: FILES (PC storage <-> browser) ------------------------------------
// Every profile gets its own "Files" folder on the PC, inside the profile
// dir (PROFILE_ROOT/<storageKey>/Files) — the same place and the same way
// as Inbox, so it rides on the existing /profile mount:
//   - the cloud Chrome sees it at Home -> Files (file picker included),
//   - anything Chrome saves there stays on the PC.
// (v22.0/v22.1 mounted a Windows drive folder instead; that extra mount
// broke the KasmVNC screen, so it was dropped.)
// A small file manager (list / upload / download / new folder / delete /
// unzip) is served by THIS service at /f/, so big uploads go browser ->
// tunnel -> PC directly and never pass through Vercel's ~4.5 MB limit.
// Uploads are sent in chunks (< Cloudflare's 100 MB request cap).
//
// Access: the app (after checking the signed-in user owns the profile)
// asks for a single-use 5-minute token over the internal channel
// (POST /profiles/:id/files-token). Opening /f/<token> trades it for a
// 12-hour HttpOnly cookie scoped to /f, exactly like the stream gate.
// Every path is resolved strictly inside the profile's Files folder
// (symlinks included) — nothing outside it can be listed or touched.
const WSL_DISTRO = process.env.WSL_DISTRO_NAME || "Ubuntu";
const FILES_COOKIE = "scb_files";
const FILES_CHUNK_MAX = 95 * 1024 * 1024;
const filesGrants = new Map(); // tokenHash -> { profileId, storageKey, exp }   (single-use)
const filesCookies = new Map(); // cookieHash -> { profileId, storageKey, exp }

function filesDirFor(storageKey) {
  return path.join(PROFILE_ROOT, storageKey, "Files");
}

// World-writable on purpose: the orchestrator (root) creates it, and the
// browser user inside the container must be able to save into it.
function ensureFilesDir(storageKey) {
  const dir = filesDirFor(storageKey);
  fs.mkdirSync(dir, { recursive: true });
  try { fs.chmodSync(dir, 0o777); } catch { /* best effort */ }
  return dir;
}

// The folder as Windows Explorer can open it (display only):
// "/mnt/e/x" -> "E:\x"; anything else -> "\\wsl.localhost\<distro>\...".
function windowsPathOf(p) {
  const m = /^\/mnt\/([a-z])(\/.*)?$/i.exec(p);
  if (m) return m[1].toUpperCase() + ":" + (m[2] || "/").replace(/\//g, "\\");
  return "\\\\wsl.localhost\\" + WSL_DISTRO + p.replace(/\//g, "\\");
}

async function mintFilesToken(profileId, bodyStorageKey, label) {
  let storageKey = null;
  const s = await findLiveProfileSession(profileId).catch(() => null);
  if (s) storageKey = s.storageKey;
  else storageKey = bodyStorageKey ? safeKey(bodyStorageKey) : null;
  if (!storageKey) throw Object.assign(new Error("profile not found on this host"), { http: 404 });
  try { ensureFilesDir(storageKey); } catch (e) {
    throw Object.assign(new Error("files_root_unavailable"), {
      http: 500,
      body: { error: "files_root_unavailable", message: `PC par Files folder nahi ban saka (${filesDirFor(storageKey)}): ${(e && e.message) || e}` }
    });
  }
  // v23.2: opening Files creates the profile's PC folder right away
  // (FILES_ROOT/<profile name>), even before the browser is started.
  const lbl = typeof label === "string" && label ? label : null;
  if (SYNC_ROOT) { try { fs.unlinkSync(syncPausedPath(storageKey)); } catch { /* not paused */ } try { syncDirFor(storageKey, lbl); } catch { /* sync will retry */ } }
  const raw = crypto.randomBytes(32).toString("hex");
  const exp = Date.now() + 5 * 60 * 1000;
  filesGrants.set(hashToken(raw), { profileId, storageKey, label: lbl, exp });
  return { ok: true, token: raw, expiresAt: new Date(exp).toISOString() };
}

function filesSessionOf(req) {
  const cookie = req.headers.cookie || "";
  const m = cookie.match(new RegExp(`${FILES_COOKIE}=([a-f0-9]{64})`));
  if (!m) return null;
  const h = hashToken(m[1]);
  const rec = filesCookies.get(h);
  if (!rec) return null;
  if (rec.exp <= Date.now()) { filesCookies.delete(h); return null; }
  return rec;
}

function filesErr(code, error, message) {
  return Object.assign(new Error(error), { http: code, body: { error, message: message || error } });
}

// Resolve a user-supplied relative path strictly inside root. For paths
// that exist, the REAL path (symlinks followed) must also stay inside.
function resolveInside(root, rel, mustExist) {
  const realRoot = fs.realpathSync(root);
  const clean = String(rel || "").replace(/\\/g, "/").replace(/^\/+/, "");
  const full = path.resolve(realRoot, clean);
  if (full !== realRoot && !full.startsWith(realRoot + path.sep)) throw filesErr(400, "bad_path", "Ghalat rasta.");
  let real = full;
  if (fs.existsSync(full)) {
    real = fs.realpathSync(full);
    if (real !== realRoot && !real.startsWith(realRoot + path.sep)) throw filesErr(400, "bad_path", "Ghalat rasta.");
  } else if (mustExist) {
    throw filesErr(404, "not_found", "Ye file/folder nahi mila.");
  }
  return { root: realRoot, full: real, rel: path.relative(realRoot, real).split(path.sep).join("/") };
}

function uniqueName(dir, name) {
  if (!fs.existsSync(path.join(dir, name))) return name;
  const ext = path.extname(name);
  const base = name.slice(0, name.length - ext.length);
  for (let i = 1; i < 10000; i++) {
    const n = `${base} (${i})${ext}`;
    if (!fs.existsSync(path.join(dir, n))) return n;
  }
  return `${base}-${Date.now()}${ext}`;
}

function filesList(root, rel) {
  const r = resolveInside(root, rel, true);
  const st = fs.statSync(r.full);
  if (!st.isDirectory()) throw filesErr(400, "not_a_folder", "Ye folder nahi hai.");
  const entries = [];
  for (const d of fs.readdirSync(r.full, { withFileTypes: true })) {
    if (d.name.endsWith(".scbpart")) continue; // half-finished uploads
    let s = null;
    try { s = fs.statSync(path.join(r.full, d.name)); } catch { continue; }
    entries.push({ name: d.name, dir: s.isDirectory(), size: s.isDirectory() ? 0 : s.size, mtime: s.mtimeMs });
  }
  entries.sort((a, b) => (a.dir === b.dir ? a.name.localeCompare(b.name) : a.dir ? -1 : 1));
  let free = null;
  try { const fsu = fs.statfsSync(r.root); free = fsu.bavail * fsu.bsize; } catch { /* older Node */ }
  return { ok: true, path: r.rel === "" ? "" : r.rel, entries, free, pcPath: windowsPathOf(r.root) };
}

// Chunked upload: ?p=<folder>&name=<file>&offset=<n>&total=<n>. Bytes are
// written to "<name>.scbpart"; the last chunk renames it into place
// (never overwriting — a clash gets " (1)" etc.).
function filesUpload(req, root, q) {
  return new Promise((resolve, reject) => {
    try {
      const base = resolveInside(root, q.get("p"), true);
      if (!fs.statSync(base.full).isDirectory()) throw filesErr(400, "not_a_folder", "Ye folder nahi hai.");
      // Folder uploads (v22.3): "name" may carry a relative path such as
      // "MyFolder/sub/file.txt". Every part is cleaned on its own ("..",
      // "." and empty parts are refused) and the folders are created
      // inside the target, never outside it (resolveInside again).
      const segs = String(q.get("name") || "").replace(/\\/g, "/").split("/").filter((x) => x !== "");
      if (!segs.length || segs.length > 32) throw filesErr(400, "bad_name", "File ka naam ghalat hai.");
      const clean = segs.map((x) => sanitizeFileName(x));
      if (clean.some((x) => !x)) throw filesErr(400, "bad_name", "File ka naam ghalat hai.");
      const name = clean.pop();
      if (name.endsWith(".scbpart")) throw filesErr(400, "bad_name", "File ka naam ghalat hai.");
      let dir = base;
      if (clean.length) {
        dir = resolveInside(root, path.posix.join(base.rel, ...clean), false);
        let cur = base.full;
        for (const seg of clean) {
          cur = path.join(cur, seg);
          if (!fs.existsSync(cur)) {
            fs.mkdirSync(cur);
            try { fs.chmodSync(cur, 0o777); } catch { /* best effort */ }
          }
        }
        dir = resolveInside(root, path.posix.join(base.rel, ...clean), true);
        if (!fs.statSync(dir.full).isDirectory()) throw filesErr(400, "not_a_folder", "Is naam ki file pehle se hai.");
      }
      const offset = Number(q.get("offset") || 0);
      const total = Number(q.get("total") || 0);
      if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(total) || total < 0) throw filesErr(400, "bad_range");
      const part = path.join(dir.full, name + ".scbpart");
      if (offset > 0) {
        let have = -1;
        try { have = fs.statSync(part).size; } catch { /* missing */ }
        if (have !== offset) throw filesErr(409, "upload_out_of_order", "Upload beech mein toot gaya — dobara shuru karo.");
      }
      const out = fs.createWriteStream(part, { flags: offset === 0 ? "w" : "r+", start: offset });
      let got = 0;
      let failed = false;
      req.on("data", (c) => {
        got += c.length;
        if (got > FILES_CHUNK_MAX && !failed) {
          failed = true;
          out.destroy();
          reject(filesErr(413, "chunk_too_large"));
          req.destroy();
        }
      });
      req.on("error", () => { if (!failed) { failed = true; out.destroy(); reject(filesErr(400, "upload_failed")); } });
      out.on("error", (e) => { if (!failed) { failed = true; reject(filesErr(500, "write_failed", `Disk par likha nahi ja saka: ${e.message}`)); } });
      out.on("finish", () => {
        if (failed) return;
        const size = offset + got;
        if (total && size >= total) {
          const finalName = uniqueName(dir.full, name);
          fs.renameSync(part, path.join(dir.full, finalName));
          resolve({ ok: true, done: true, name: finalName, size });
        } else resolve({ ok: true, done: false, size });
      });
      req.pipe(out);
    } catch (e) { reject(e); }
  });
}

function filesDownload(req, res, root, q) {
  const r = resolveInside(root, q.get("p"), true);
  const st = fs.statSync(r.full);
  if (!st.isFile()) throw filesErr(400, "not_a_file", "Sirf file download hoti hai (folder ko pehle zip karo).");
  const name = path.basename(r.full);
  res.writeHead(200, {
    "content-type": "application/octet-stream",
    "content-length": st.size,
    "content-disposition": `attachment; filename="${name.replace(/[^\x20-\x7e]|"/g, "_")}"; filename*=UTF-8''${encodeURIComponent(name)}`,
    "cache-control": "no-store"
  });
  fs.createReadStream(r.full).on("error", () => res.destroy()).pipe(res);
}

function filesMkdir(root, q) {
  const dir = resolveInside(root, q.get("p"), true);
  const name = sanitizeFileName(q.get("name"));
  if (!name) throw filesErr(400, "bad_name", "Folder ka naam ghalat hai.");
  const target = path.join(dir.full, name);
  if (fs.existsSync(target)) throw filesErr(409, "exists", "Is naam ka folder/file pehle se hai.");
  fs.mkdirSync(target);
  try { fs.chmodSync(target, 0o777); } catch { /* best effort */ }
  return { ok: true, name };
}

function filesDelete(root, q) {
  const r = resolveInside(root, q.get("p"), true);
  if (r.full === r.root) throw filesErr(400, "cannot_delete_root", "Main Files folder delete nahi hota.");
  fs.rmSync(r.full, { recursive: true, force: true });
  return { ok: true };
}

// Unzip next to the zip into a NEW folder named after it. Python's
// zipfile.extractall strips absolute paths and ".." parts, so a hostile
// zip cannot write outside that folder.
const UNZIP_PY = "import sys,zipfile\nwith zipfile.ZipFile(sys.argv[1]) as z: z.extractall(sys.argv[2])\n";
function filesUnzip(root, q) {
  const r = resolveInside(root, q.get("p"), true);
  if (!fs.statSync(r.full).isFile() || !/\.zip$/i.test(r.full)) throw filesErr(400, "not_a_zip", "Sirf .zip file kholi ja sakti hai.");
  const parent = path.dirname(r.full);
  const folder = uniqueName(parent, path.basename(r.full).replace(/\.zip$/i, "") || "unzipped");
  const dest = path.join(parent, folder);
  fs.mkdirSync(dest);
  return new Promise((resolve, reject) => {
    execFile("python3", ["-c", UNZIP_PY, r.full, dest], { timeout: 10 * 60 * 1000 }, (err, _o, stderr) => {
      if (err) {
        try { fs.rmSync(dest, { recursive: true, force: true }); } catch { /* ignore */ }
        return reject(filesErr(500, "unzip_failed", `Zip nahi khul saki: ${(stderr || err.message || "").toString().trim().slice(0, 200)}`));
      }
      resolve({ ok: true, folder });
    });
  });
}

function sendFilesExpiredPage(res) {
  res.writeHead(403, { "content-type": "text/html; charset=utf-8" });
  res.end(`<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Files</title>
<style>body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;background:#09090b;color:#e4e4e7;font-family:system-ui,sans-serif;padding:24px}
.c{max-width:430px;border:1px solid rgba(255,255,255,.1);background:rgba(255,255,255,.04);border-radius:20px;padding:28px;text-align:center}
a{display:inline-block;margin-top:14px;padding:10px 22px;border-radius:999px;background:linear-gradient(90deg,#6366f1,#8b5cf6);color:#fff;text-decoration:none;font-weight:600}</style></head>
<body><div class="c"><h1 style="font-size:20px">Files link purana ho gaya</h1><p style="color:#a1a1aa">Dashboard par profile ke "Files" button se dobara kholo.</p><a href="${DASHBOARD_URL}">Dashboard kholo</a></div></body></html>`);
}

// Router for everything under /f/. Returns true when it handled the request.
async function handleFiles(req, res, url, parts) {
  // /f/<token> -> redeem the single-use grant, set the cookie, go to /f/
  if (parts.length === 2 && parts[1] !== "api") {
    const h = hashToken(decodeURIComponent(parts[1]));
    const g = filesGrants.get(h);
    filesGrants.delete(h);
    if (!g || g.exp <= Date.now()) { sendFilesExpiredPage(res); return true; }
    const raw = crypto.randomBytes(32).toString("hex");
    filesCookies.set(hashToken(raw), { profileId: g.profileId, storageKey: g.storageKey, label: g.label || null, exp: Date.now() + 12 * 60 * 60 * 1000 });
    res.writeHead(302, {
      location: "/f/",
      "set-cookie": `${FILES_COOKIE}=${raw}; HttpOnly; Path=/f; Max-Age=43200; SameSite=Lax`
    });
    res.end();
    return true;
  }
  const sess = filesSessionOf(req);
  if (parts.length === 1) {
    if (!sess) { sendFilesExpiredPage(res); return true; }
    res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
    res.end(FILES_UI_HTML);
    return true;
  }
  if (parts[1] !== "api") return false;
  if (!sess) { sendJson(res, 401, { error: "files_session_expired", message: "Link purana ho gaya — dashboard se Files dobara kholo." }); return true; }
  // State-changing calls must carry a custom header: a plain cross-site
  // form/link cannot add one, so the cookie alone is never enough.
  if (req.method !== "GET" && req.headers["x-scb-files"] !== "1") { sendJson(res, 403, { error: "missing_header" }); return true; }
  const root = ensureFilesDir(sess.storageKey);
  const op = parts[2];
  const q = url.searchParams;
  if (req.method === "GET" && op === "list") {
    const out = filesList(root, q.get("p"));
    let sd = null;
    if (SYNC_ROOT) { try { const n = fs.readFileSync(path.join(PROFILE_ROOT, sess.storageKey, ".scb-sync-folder"), "utf8").trim(); if (n) sd = path.join(SYNC_ROOT, n); } catch { /* not synced yet */ } }
    if (sd) out.syncPath = windowsPathOf(sd) + (out.path ? "/" + out.path : "").replace(/\//g, "\\");
    sendJson(res, 200, out);
    return true;
  }
  if (req.method === "GET" && op === "download") { filesDownload(req, res, root, q); return true; }
  if (req.method === "POST" && op === "upload") { sendJson(res, 200, await filesUpload(req, root, q)); return true; }
  if (req.method === "POST" && op === "mkdir") { sendJson(res, 200, filesMkdir(root, q)); return true; }
  if (req.method === "POST" && op === "delete") { sendJson(res, 200, filesDelete(root, q)); return true; }
  if (req.method === "POST" && op === "unzip") { sendJson(res, 200, await filesUnzip(root, q)); return true; }
  sendJson(res, 404, { error: "not found" });
  return true;
}

const FILES_UI_HTML = `<!doctype html>
<html lang="ur"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Files — Secure Cloud Browser</title>
<style>
*{box-sizing:border-box}body{margin:0;background:#09090b;color:#e4e4e7;font-family:system-ui,-apple-system,"Segoe UI",sans-serif}
.wrap{max-width:980px;margin:0 auto;padding:24px 16px 80px}
h1{font-size:22px;margin:0 0 4px;color:#fff}.sub{color:#a1a1aa;font-size:13px;line-height:1.6;margin:0 0 16px}
.sub code{background:rgba(255,255,255,.07);padding:1px 6px;border-radius:6px;color:#e4e4e7}
.bar{display:flex;flex-wrap:wrap;gap:8px;align-items:center;margin-bottom:12px}
.btn{border:1px solid rgba(255,255,255,.15);background:rgba(255,255,255,.05);color:#e4e4e7;border-radius:999px;padding:8px 16px;font-size:14px;cursor:pointer}
.btn:hover{background:rgba(255,255,255,.1)}.btn.p{background:linear-gradient(90deg,#6366f1,#8b5cf6);border:0;color:#fff;font-weight:600}
.btn.d{color:#fca5a5}.btn.s{padding:4px 12px;font-size:13px}
.crumbs{font-size:14px;color:#a1a1aa;margin:8px 0 12px}.crumbs a{color:#c4b5fd;cursor:pointer;text-decoration:none}
.card{border:1px solid rgba(255,255,255,.1);background:rgba(255,255,255,.03);border-radius:16px;overflow:hidden}
.drop{outline:2px dashed #8b5cf6;outline-offset:-6px}
table{width:100%;border-collapse:collapse;font-size:14px}td,th{padding:10px 12px;border-bottom:1px solid rgba(255,255,255,.06);text-align:left}
th{color:#71717a;font-weight:500;font-size:12px}tr:last-child td{border-bottom:0}
td.n{word-break:break-all}td.n a{color:#e4e4e7;cursor:pointer;text-decoration:none}td.n a:hover{color:#c4b5fd}
.r{text-align:right;white-space:nowrap}.muted{color:#71717a}
#msg{min-height:20px;font-size:14px;color:#a1a1aa;margin:10px 0}
.prog{height:6px;background:rgba(255,255,255,.08);border-radius:99px;overflow:hidden;margin-top:6px}.prog>div{height:100%;background:#8b5cf6;width:0}
.empty{padding:36px;text-align:center;color:#71717a}
</style></head><body><div class="wrap">
<h1>📁 Files</h1>
<p class="sub">Ye folder aap ke PC par hai: <code id="pcpath">…</code><br>
Cloud Chrome ke andar ye <b>Home → Files</b> mein milta hai (file picker mein bhi). Jo yahan dalo, Chrome mein dikhega — jo Chrome yahan save kare, PC par aa jayega.<br>
<span id="synchint" style="display:none">🔄 Ye folder PC ke saath khud sync hota hai — PC wale folder mein file daalo, kuch second mein yahan aa jayegi (aur ulta bhi). Delete sync nahi hota.<br></span><span id="free"></span></p>
<div class="bar">
<label class="btn p">⬆ Upload files<input id="up" type="file" multiple style="display:none"></label>
<label class="btn p">📁 Upload folder<input id="upd" type="file" webkitdirectory directory multiple style="display:none"></label>
<button class="btn" id="mk">+ Naya folder</button>
<button class="btn" id="rf">↻ Refresh</button>
</div>
<div class="crumbs" id="crumbs"></div>
<div id="msg"></div>
<div class="card" id="card"><table><thead><tr><th>Naam</th><th class="r">Size</th><th class="r">Tareekh</th><th class="r"></th></tr></thead><tbody id="rows"></tbody></table></div>
<p class="sub" style="margin-top:14px">Tip: files ya pura folder is box par drag &amp; drop bhi kar sakte ho. Extension ke liye: extension ka pura folder "Upload folder" se daalo (ya .zip daal kar "Unzip" dabao) → Chrome mein <i>Load unpacked</i> → Home → Files → wo folder chuno.</p>
</div>
<script>
(function(){
var cur="";var CHUNK=50*1024*1024;
var $=function(id){return document.getElementById(id)};
function esc(s){return String(s).replace(/[&<>"']/g,function(c){return{"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]})}
function fmt(n){if(n==null)return"";var u=["B","KB","MB","GB","TB"],i=0;while(n>=1024&&i<4){n/=1024;i++}return(i?n.toFixed(1):n)+" "+u[i]}
function join(a,b){return a?a+"/"+b:b}
function msg(t){$("msg").innerHTML=t||""}
function api(op,params,opts){var q=new URLSearchParams(params).toString();opts=opts||{};opts.headers=Object.assign({"x-scb-files":"1"},opts.headers||{});
 return fetch("/f/api/"+op+"?"+q,opts).then(function(r){return r.json().catch(function(){return{}}).then(function(d){if(!r.ok)throw new Error(d.message||d.error||("Error "+r.status));return d})})}
function load(p,keep){cur=p||"";if(!keep)msg("");api("list",{p:cur},{method:"GET"}).then(function(d){
 $("pcpath").textContent=d.syncPath?d.syncPath:(d.pcPath+(d.path?"\\\\"+d.path.replace(/\\//g,"\\\\"):""));
 $("synchint").style.display=d.syncPath?"inline":"none";
 $("free").textContent=d.free!=null?("PC par khali jagah: "+fmt(d.free)):"";
 var c='<a data-p="">Files</a>',acc="";(d.path?d.path.split("/"):[]).forEach(function(s){acc=join(acc,s);c+=' / <a data-p="'+esc(acc)+'">'+esc(s)+'</a>'});$("crumbs").innerHTML=c;
 var h="";if(cur){var up=cur.split("/").slice(0,-1).join("/");h+='<tr><td class="n"><a data-p="'+esc(up)+'">⬑ ..</a></td><td></td><td></td><td></td></tr>'}
 d.entries.forEach(function(e){var rp=join(cur,e.name);
  h+='<tr><td class="n">'+(e.dir?'<a data-p="'+esc(rp)+'">📁 '+esc(e.name)+'</a>':'📄 '+esc(e.name))+'</td><td class="r muted">'+(e.dir?"":fmt(e.size))+'</td><td class="r muted">'+new Date(e.mtime).toLocaleString()+'</td><td class="r">'
  +(e.dir?"":'<a class="btn s" href="/f/api/download?p='+encodeURIComponent(rp)+'">⬇</a> ')
  +(!e.dir&&/\\.zip$/i.test(e.name)?'<button class="btn s" data-unzip="'+esc(rp)+'">Unzip</button> ':"")
  +'<button class="btn s d" data-del="'+esc(rp)+'" data-name="'+esc(e.name)+'">🗑</button></td></tr>'});
 if(!d.entries.length)h+='<tr><td colspan="4" class="empty">Ye folder khali hai — upar se Upload karo.</td></tr>';
 $("rows").innerHTML=h;}).catch(function(e){msg("⚠ "+esc(e.message))})}
document.addEventListener("click",function(ev){var t=ev.target.closest("[data-p],[data-del],[data-unzip]");if(!t)return;
 if(t.hasAttribute("data-p")){ev.preventDefault();load(t.getAttribute("data-p"));return}
 if(t.hasAttribute("data-del")){if(!confirm('"'+t.getAttribute("data-name")+'" hamesha ke liye delete karna hai? (PC se bhi mit jayegi)'))return;
  api("delete",{p:t.getAttribute("data-del")},{method:"POST"}).then(function(){load(cur)}).catch(function(e){msg("⚠ "+esc(e.message))});return}
 if(t.hasAttribute("data-unzip")){msg("Unzip ho raha hai…");api("unzip",{p:t.getAttribute("data-unzip")},{method:"POST"}).then(function(d){msg("✔ Folder ban gaya: <b>"+esc(d.folder)+"</b>");load(cur,1)}).catch(function(e){msg("⚠ "+esc(e.message))})}});
function uploadOne(it,i,n){var off=0;var dir=cur;var file=it.file;var rel=it.rel||file.name;
 function next(){var end=Math.min(off+CHUNK,file.size);var blob=file.slice(off,end);
  return api("upload",{p:dir,name:rel,offset:off,total:file.size},{method:"POST",body:blob}).then(function(d){off=end;
   var pct=file.size?Math.round(off*100/file.size):100;msg("Upload ("+(i+1)+"/"+n+"): "+esc(rel)+" — "+pct+"%<div class=prog><div style='width:"+pct+"%'></div></div>");
   if(off<file.size)return next();return d})}
 return next()}
function uploadAll(items){if(!items.length)return;var i=0;
 (function step(){if(i>=items.length){msg("✔ "+items.length+" file(s) upload ho gayi.");load(cur,1);return}
  uploadOne(items[i],i,items.length).then(function(){i++;step()}).catch(function(e){msg("⚠ "+esc(items[i].rel||items[i].file.name)+": "+esc(e.message));load(cur,1)})})()}
function fromList(list){return Array.prototype.slice.call(list).map(function(f){return{file:f,rel:f.webkitRelativePath||f.name}})}
$("up").onchange=function(){uploadAll(fromList(this.files));this.value=""};
$("upd").onchange=function(){uploadAll(fromList(this.files));this.value=""};
function walkEntry(entry,prefix,out){return new Promise(function(res){
 if(entry.isFile){entry.file(function(f){out.push({file:f,rel:prefix+f.name});res()},function(){res()})}
 else if(entry.isDirectory){var rd=entry.createReader();var all=[];
  (function more(){rd.readEntries(function(ents){if(!ents.length){Promise.all(all.map(function(en){return walkEntry(en,prefix+entry.name+"/",out)})).then(function(){res()})}else{all=all.concat(Array.prototype.slice.call(ents));more()}},function(){res()})})()}
 else res()})}
$("mk").onclick=function(){var n=prompt("Naye folder ka naam:");if(!n)return;api("mkdir",{p:cur,name:n},{method:"POST"}).then(function(){load(cur)}).catch(function(e){msg("⚠ "+esc(e.message))})};
$("rf").onclick=function(){load(cur)};
var card=$("card");["dragenter","dragover"].forEach(function(t){card.addEventListener(t,function(e){e.preventDefault();card.classList.add("drop")})});
["dragleave","drop"].forEach(function(t){card.addEventListener(t,function(e){e.preventDefault();card.classList.remove("drop")})});
card.addEventListener("drop",function(e){var dt=e.dataTransfer;if(!dt)return;
 var ents=dt.items?Array.prototype.slice.call(dt.items).map(function(x){return x.webkitGetAsEntry?x.webkitGetAsEntry():null}).filter(Boolean):[];
 if(!ents.length){uploadAll(fromList(dt.files||[]));return}
 var out=[];msg("Files gin rahe hain…");Promise.all(ents.map(function(en){return walkEntry(en,"",out)})).then(function(){uploadAll(out)})});
load("");
})();
</script></body></html>`;

// --- v23: AUTO SYNC  Files (browser) <-> a normal PC folder ----------------
// When FILES_ROOT is set (e.g. /mnt/e/SCB-Files = E:\SCB-Files), every LIVE
// profile's Files folder is kept in step with FILES_ROOT/<profile name>:
//   - drop an image into E:\SCB-Files\youtube  -> a few seconds later it
//     is in the cloud Chrome at Home -> Files;
//   - anything Chrome saves into Files (downloads go there by default,
//     see setChromeDownloadDir) -> a few seconds later it is on E:.
// No Windows folder is mounted into the container (that broke the KasmVNC
// screen, 2026-12-11); the host copies files across instead.
// Rules, kept deliberately simple and safe:
//   - a file is copied only once it has stopped changing (same size and
//     time on two polls in a row), so half-written files never travel;
//   - same file on both sides -> the newer one wins; the copy gets the
//     source's modified time, so it does not bounce back;
//   - v26: DELETES ARE SYNCED. A file both sides already had (remembered
//     in .scb-sync-state.json) that disappears on one side is deleted on
//     the other — unless the other copy was changed meanwhile, then that
//     copy wins and comes back. Deleting the whole PC folder deletes the
//     synced files on the browser side and the folder is NOT recreated
//     until something new appears (or Files (PC) is pressed).
//     Nothing is deleted when E: / the sync root is not reachable.
//   - partial downloads (.crdownload), uploads in progress (.scbpart),
//     .scb* control files and Windows clutter are skipped.
const SYNC_ROOT = (process.env.FILES_ROOT || "").replace(/\/+$/, "");
const SYNC_INTERVAL_MS = Math.max(2000, Number(process.env.FILES_SYNC_INTERVAL_MS || 4000));
const SYNC_MAX_ENTRIES = 50000;
const syncBusy = new Set(); // storageKey
const syncSnap = new Map(); // storageKey -> { a: Map, b: Map } previous polls
const syncLastErr = new Map(); // storageKey -> last error text (log once)

function cleanFolderName(raw) {
  const n = String(raw || "").replace(/[<>:"/\\|?*\x00-\x1f]/g, " ").replace(/\s+/g, " ").trim().replace(/[. ]+$/, "");
  return n.slice(0, 60);
}

// The PC folder of a profile. Its name is chosen ONCE (from the profile's
// name at launch, else the storageKey) and remembered in the profile dir,
// so renaming the profile later never moves or splits the folder.
// Without a known profile name (no label yet, nothing remembered) it
// returns null and the sync waits — the folder is never named after the
// opaque storageKey. A folder that an earlier build DID name after the
// storageKey is renamed to the profile's name once a label arrives.
function syncDirFor(storageKey, label) {
  if (!SYNC_ROOT) return null;
  const marker = path.join(PROFILE_ROOT, storageKey, ".scb-sync-folder");
  let name = null;
  try { name = fs.readFileSync(marker, "utf8").trim() || null; } catch { /* first time */ }
  const wantedLabel = cleanFolderName(label);
  if (name === storageKey && wantedLabel && wantedLabel !== storageKey) {
    const from = path.join(SYNC_ROOT, storageKey);
    const to = path.join(SYNC_ROOT, wantedLabel);
    try {
      if (!fs.existsSync(to)) { if (fs.existsSync(from)) fs.renameSync(from, to); fs.writeFileSync(marker, wantedLabel + "\n"); name = wantedLabel; }
    } catch (e) { console.error("[sync] rename to profile name failed: " + ((e && e.message) || e)); }
  }
  if (!name && !wantedLabel) return null;
  if (!name) {
    const wanted = wantedLabel;
    name = wanted;
    const owner = (n) => { try { return fs.readFileSync(path.join(SYNC_ROOT, n, ".scb-profile"), "utf8").trim(); } catch { return null; } };
    const o = owner(name);
    if (o && o !== storageKey) name = `${wanted} (${storageKey.slice(0, 6)})`;
    try { fs.writeFileSync(marker, name + "\n"); } catch { /* retried next time */ }
  }
  const dir = path.join(SYNC_ROOT, name);
  if (!dir.startsWith(SYNC_ROOT + path.sep)) return null;
  try {
    fs.mkdirSync(dir, { recursive: true });
    const own = path.join(dir, ".scb-profile");
    if (!fs.existsSync(own)) fs.writeFileSync(own, storageKey + "\n");
  } catch (e) {
    return null;
  }
  return dir;
}

function syncStatePath(storageKey) { return path.join(PROFILE_ROOT, storageKey, ".scb-sync-state.json"); }
function syncPausedPath(storageKey) { return path.join(PROFILE_ROOT, storageKey, ".scb-sync-paused"); }
function syncLoadState(storageKey) {
  try { const j = JSON.parse(fs.readFileSync(syncStatePath(storageKey), "utf8")); return { files: new Map(Object.entries(j.files || {})), dirs: new Set(j.dirs || []) }; }
  catch { return { files: new Map(), dirs: new Set() }; }
}
function syncSaveState(storageKey, st) {
  try { fs.writeFileSync(syncStatePath(storageKey), JSON.stringify({ files: Object.fromEntries(st.files), dirs: [...st.dirs] })); } catch { /* next round */ }
}
function sameMeta(m, rec) { return !!m && !!rec && !m.dir && m.size === rec.size && Math.abs(m.mtime - rec.mtime) < 2000; }
// The PC folder path WITHOUT creating it (null if not decided yet).
function syncDirPathOnly(storageKey) {
  try { const n = fs.readFileSync(path.join(PROFILE_ROOT, storageKey, ".scb-sync-folder"), "utf8").trim(); if (n) return path.join(SYNC_ROOT, n); } catch { /* none */ }
  return null;
}
async function rmFileQuiet(p) { try { await fs.promises.unlink(p); return true; } catch { return false; } }
async function rmEmptyDirsUp(root, rel) {
  let r = rel;
  while (r) { try { await fs.promises.rmdir(path.join(root, r)); } catch { return; } r = r.includes("/") ? r.slice(0, r.lastIndexOf("/")) : ""; }
}

function syncSkip(name) {
  return name.startsWith(".scb") || name.endsWith(".scbpart") || name.endsWith(".scbsync") ||
    name.endsWith(".crdownload") || name.endsWith(".part") || name === "desktop.ini" || name === "Thumbs.db" ||
    name === ".DS_Store" || name.startsWith("~$");
}

// rel path -> { dir, size, mtime }   (symlinks are not followed)
async function syncWalk(root) {
  const out = new Map();
  const stack = [""];
  while (stack.length) {
    const rel = stack.pop();
    let ents;
    try { ents = await fs.promises.readdir(path.join(root, rel), { withFileTypes: true }); } catch { continue; }
    for (const d of ents) {
      if (syncSkip(d.name) || d.isSymbolicLink()) continue;
      const r = rel ? rel + "/" + d.name : d.name;
      if (d.isDirectory()) { out.set(r, { dir: true }); if (r.split("/").length < 20) stack.push(r); }
      else if (d.isFile()) {
        let st;
        try { st = await fs.promises.stat(path.join(root, r)); } catch { continue; }
        out.set(r, { dir: false, size: st.size, mtime: st.mtimeMs, atime: st.atimeMs });
      }
      if (out.size > SYNC_MAX_ENTRIES) throw new Error("too many files to sync (> " + SYNC_MAX_ENTRIES + ")");
    }
  }
  return out;
}

function syncStable(prev, rel, cur) {
  const p = prev && prev.get(rel);
  return !!p && !p.dir && p.size === cur.size && p.mtime === cur.mtime;
}

async function syncCopy(fromRoot, toRoot, rel, meta, worldWritable) {
  const src = path.join(fromRoot, rel);
  const dst = path.join(toRoot, rel);
  if (!dst.startsWith(toRoot + path.sep)) return;
  await fs.promises.mkdir(path.dirname(dst), { recursive: true });
  const tmp = dst + ".scbsync";
  await fs.promises.copyFile(src, tmp);
  await fs.promises.rename(tmp, dst);
  const t = meta.mtime / 1000;
  try { await fs.promises.utimes(dst, (meta.atime || meta.mtime) / 1000, t); } catch { /* best effort */ }
  if (worldWritable) { try { await fs.promises.chmod(dst, 0o666); } catch { /* best effort */ } }
}

async function syncOnce(storageKey, label) {
  if (!SYNC_ROOT || syncBusy.has(storageKey)) return;
  syncBusy.add(storageKey);
  try {
    const A = ensureFilesDir(storageKey); // browser side
    // v26: never act when the PC drive / sync root is not reachable.
    if (!fs.existsSync(SYNC_ROOT)) return;
    const state = syncLoadState(storageKey);
    const paused = fs.existsSync(syncPausedPath(storageKey));
    const knownB = syncDirPathOnly(storageKey);
    if (knownB && !fs.existsSync(knownB) && state.files.size + state.dirs.size > 0 && !paused) {
      // The user deleted the whole PC folder -> delete the synced files on
      // the browser side too, then stay paused (folder not recreated).
      let n = 0;
      for (const [rel, rec] of state.files) {
        let st = null;
        try { st = await fs.promises.stat(path.join(A, rel)); } catch { /* gone */ }
        if (st && sameMeta({ size: st.size, mtime: st.mtimeMs }, rec) && await rmFileQuiet(path.join(A, rel))) { n++; await rmEmptyDirsUp(A, rel.includes("/") ? rel.slice(0, rel.lastIndexOf("/")) : ""); }
      }
      for (const d of [...state.dirs].sort((x, y) => y.length - x.length)) { try { await fs.promises.rmdir(path.join(A, d)); } catch { /* not empty */ } }
      syncSaveState(storageKey, { files: new Map(), dirs: new Set() });
      try { fs.writeFileSync(syncPausedPath(storageKey), new Date().toISOString() + "\n"); } catch { /* ignore */ }
      syncSnap.delete(storageKey);
      console.log(`[sync] ${storageKey}: PC folder deleted -> removed ${n} synced file(s) on the browser side; sync paused`);
      return;
    }
    if (paused) {
      // Resume only when something NEW shows up on the browser side.
      const a0 = await syncWalk(A);
      if (![...a0.values()].some((m) => !m.dir)) return;
      try { fs.unlinkSync(syncPausedPath(storageKey)); } catch { /* ignore */ }
    }
    const B = syncDirFor(storageKey, label); // PC side
    if (!B) return; // profile name not known yet — wait for the next launch
    const [a, b] = await Promise.all([syncWalk(A), syncWalk(B)]);
    const prev = syncSnap.get(storageKey) || { a: null, b: null };
    // v26: deletes — a file both sides had last time, now gone on one side
    for (const [rel, rec] of [...state.files]) {
      const ma = a.get(rel), mb = b.get(rel);
      if (!ma && !mb) { state.files.delete(rel); continue; }
      if (ma && !mb && sameMeta(ma, rec)) {
        if (await rmFileQuiet(path.join(A, rel))) { a.delete(rel); await rmEmptyDirsUp(A, rel.includes("/") ? rel.slice(0, rel.lastIndexOf("/")) : ""); }
        state.files.delete(rel); continue;
      }
      if (mb && !ma && sameMeta(mb, rec)) {
        if (await rmFileQuiet(path.join(B, rel))) { b.delete(rel); await rmEmptyDirsUp(B, rel.includes("/") ? rel.slice(0, rel.lastIndexOf("/")) : ""); }
        state.files.delete(rel); continue;
      }
    }
    for (const d of [...state.dirs].sort((x, y) => y.length - x.length)) {
      const inA = a.has(d), inB = b.has(d);
      if (inA && !inB) { try { await fs.promises.rmdir(path.join(A, d)); a.delete(d); } catch { /* has files */ } }
      else if (inB && !inA) { try { await fs.promises.rmdir(path.join(B, d)); b.delete(d); } catch { /* has files */ } }
      if (!a.has(d) && !b.has(d)) state.dirs.delete(d);
    }
    // folders first (both ways)
    for (const [rel, m] of a) if (m.dir && !b.has(rel)) await fs.promises.mkdir(path.join(B, rel), { recursive: true });
    for (const [rel, m] of b) if (m.dir && !a.has(rel)) {
      await fs.promises.mkdir(path.join(A, rel), { recursive: true });
      try { await fs.promises.chmod(path.join(A, rel), 0o777); } catch { /* best effort */ }
    }
    // files
    const rels = new Set([...a.keys(), ...b.keys()]);
    for (const rel of rels) {
      const ma = a.get(rel);
      const mb = b.get(rel);
      if ((ma && ma.dir) || (mb && mb.dir)) continue;
      if (ma && !mb) { if (syncStable(prev.a, rel, ma)) await syncCopy(A, B, rel, ma, false); continue; }
      if (mb && !ma) { if (syncStable(prev.b, rel, mb)) await syncCopy(B, A, rel, mb, true); continue; }
      if (ma.size === mb.size && Math.abs(ma.mtime - mb.mtime) < 2000) continue; // same
      if (ma.mtime > mb.mtime) { if (syncStable(prev.a, rel, ma)) await syncCopy(A, B, rel, ma, false); }
      else if (syncStable(prev.b, rel, mb)) await syncCopy(B, A, rel, mb, true);
    }
    // remember what we saw (re-walk is not needed: copies made this round
    // got the source's mtime, so next round sees them as "same")
    syncSnap.set(storageKey, { a, b });
    // v26: remember files/dirs that are now on BOTH sides (base for deletes)
    const [a2, b2] = await Promise.all([syncWalk(A), syncWalk(B)]);
    const files = new Map(), dirs = new Set();
    for (const [rel, ma] of a2) {
      const mb = b2.get(rel);
      if (!mb) continue;
      if (ma.dir && mb.dir) dirs.add(rel);
      else if (!ma.dir && !mb.dir && ma.size === mb.size && Math.abs(ma.mtime - mb.mtime) < 2000) files.set(rel, { size: ma.size, mtime: ma.mtime });
    }
    syncSaveState(storageKey, { files, dirs });
    syncLastErr.delete(storageKey);
  } catch (e) {
    const msg = (e && e.message) || String(e);
    if (syncLastErr.get(storageKey) !== msg) {
      console.error(`[sync] ${storageKey}: ${msg}`);
      syncLastErr.set(storageKey, msg);
    }
  } finally {
    syncBusy.delete(storageKey);
  }
}

if (SYNC_ROOT) {
  console.log(`[sync] Files <-> PC folder sync ON: ${SYNC_ROOT} (every ${SYNC_INTERVAL_MS} ms, live profiles only)`);
  setInterval(() => {
    const seen = new Set();
    for (const s of sessions.values()) {
      if (!s.storageKey || seen.has(s.storageKey)) continue;
      seen.add(s.storageKey);
      syncOnce(s.storageKey, s.label).catch(() => { /* logged inside */ });
    }
    // v23.2: also while a Files manager page is open (cookie still valid),
    // so a STOPPED profile's files reach the PC too.
    const now = Date.now();
    for (const [h, c] of filesCookies) {
      if (c.exp <= now) { filesCookies.delete(h); continue; }
      if (seen.has(c.storageKey)) continue;
      seen.add(c.storageKey);
      syncOnce(c.storageKey, c.label).catch(() => { /* logged inside */ });
    }
  }, SYNC_INTERVAL_MS).unref();
}

// Chrome's download folder -> the profile's Files folder, so downloads
// (e.g. finished videos) land where the sync and the Files manager see
// them. Only an EXISTING Preferences file is touched (a brand-new profile
// keeps Chrome's defaults — creating the file as root would lock Chrome
// out of it), and only when the user has not picked another folder.
// v24.6: mark the last Chrome exit as clean — no "Restore pages?" bubble
// after a crash, a host restart or a self-heal restart (tabs still come
// back via --restore-last-session).
function markChromeCleanExit(profileDir, sub = "chromium") {
  const pref = path.join(profileDir, sub, "Default", "Preferences");
  try {
    const data = JSON.parse(fs.readFileSync(pref, "utf8"));
    if (!data || typeof data !== "object") return;
    const pr = (data.profile && typeof data.profile === "object") ? data.profile : {};
    if (pr.exit_type === "Normal" && pr.exited_cleanly === true) return;
    pr.exit_type = "Normal"; pr.exited_cleanly = true; data.profile = pr;
    fs.writeFileSync(pref, JSON.stringify(data));
  } catch { /* no profile yet */ }
}

function setChromeDownloadDir(profileDir, sub = "chromium") {
  const pref = path.join(profileDir, sub, "Default", "Preferences");
  let data;
  try { data = JSON.parse(fs.readFileSync(pref, "utf8")); } catch { return; }
  if (!data || typeof data !== "object") return;
  const dl = (data.download && typeof data.download === "object") ? data.download : {};
  const cur = typeof dl.default_directory === "string" ? dl.default_directory : "";
  if (cur && !/\/Downloads\/?$/.test(cur) && cur !== "/profile/Files") return; // user's own choice
  if (cur === "/profile/Files" && dl.prompt_for_download === false) return;
  dl.default_directory = "/profile/Files";
  dl.prompt_for_download = false;
  data.download = dl;
  const sv = (data.savefile && typeof data.savefile === "object") ? data.savefile : {};
  sv.default_directory = "/profile/Files";
  data.savefile = sv;
  try { fs.writeFileSync(pref, JSON.stringify(data)); } catch (e) { console.error("[files] download folder not set: " + ((e && e.message) || e)); }
}

// --- stream gate ------------------------------------------------------------
// v23.4: a session accepts SEVERAL stream cookies at once (PC, phone,
// a second browser, a second tab after a new token). Before, opening the
// stream anywhere replaced the one remembered cookie, so every other
// viewer's next reconnect was refused: "Rabta toot gaya" (found live
// 2026-12-12). Each redeemed token adds one cookie (12 h); the newest 8
// are kept.
const STREAM_COOKIES_MAX = 8;
function addStreamCookie(s) {
  const value = hashToken(crypto.randomBytes(32).toString("hex"));
  if (!(s.streamCookies instanceof Map)) s.streamCookies = new Map();
  const now = Date.now();
  for (const [v, exp] of s.streamCookies) if (exp <= now) s.streamCookies.delete(v);
  s.streamCookies.set(value, now + 12 * 60 * 60 * 1000);
  while (s.streamCookies.size > STREAM_COOKIES_MAX) s.streamCookies.delete(s.streamCookies.keys().next().value);
  s.streamCookieHash = value; // kept for older readers
  s.streamCookieExpiresAt = now + 12 * 60 * 60 * 1000;
  return value;
}
function streamCookieValues(req) {
  const cookie = req.headers.cookie || "";
  const out = [];
  const re = new RegExp(`${STREAM_COOKIE}=([a-f0-9]{64})`, "g");
  let m;
  while ((m = re.exec(cookie))) out.push(m[1]);
  return out;
}
function sessionHasCookie(s, values) {
  if (!s) return false;
  const now = Date.now();
  for (const v of values) {
    if (s.streamCookies instanceof Map) {
      const exp = s.streamCookies.get(v);
      if (exp && exp > now) return true;
    }
    if (s.streamCookieHash === v && now < (s.streamCookieExpiresAt || 0)) return true;
  }
  return false;
}

function streamCookieHashFrom(req) {
  const cookie = req.headers.cookie || "";
  const m = cookie.match(new RegExp(`${STREAM_COOKIE}=([a-f0-9]{64})`));
  return m ? m[1] : null;
}

// The KasmVNC client dials its RFB websocket at the host ROOT (/websockify),
// not under /s/<session>/ — so a root upgrade is authenticated by looking up
// which live session the presented stream cookie belongs to (ported from the
// Codespace gate, where this was found live).
function sessionByStreamCookie(req) {
  const values = streamCookieValues(req);
  if (!values.length) return null;
  for (const s of sessions.values()) {
    if (sessionHasCookie(s, values)) return s;
  }
  return null;
}

function streamCookieOk(req, sessionId) {
  const cookie = req.headers.cookie || "";
  const m = cookie.match(new RegExp(`${STREAM_COOKIE}=([a-f0-9]{64})`));
  if (!m) return false;
  const s = sessions.get(sessionId);
  return sessionHasCookie(s, streamCookieValues(req));
}

// Dead stream tab (v19): a stream link whose session is gone (stopped,
// replaced, or never existed) used to land on a bare JSON error. A human in
// a browser now gets a small friendly page instead; API-ish requests keep
// the exact JSON errors (and status codes) they have always had. The page
// is served with HTTP 404 — from the visitor's side the link is simply
// gone, whatever the underlying reason was.
const DASHBOARD_URL = "https://secure-cloud-browser.vercel.app/dashboard";
function wantsHtml(req) {
  return (req.headers.accept || "").includes("text/html");
}
function sendDeadTabPage(res) {
  const html = `<!doctype html>
<html lang="ur">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Session khatam ho gaya hai — Secure Cloud Browser</title>
<style>
  body { margin: 0; min-height: 100vh; display: flex; align-items: center; justify-content: center; background: #09090b; color: #e4e4e7; font-family: system-ui, -apple-system, "Segoe UI", sans-serif; padding: 24px; box-sizing: border-box; }
  .card { max-width: 430px; width: 100%; border: 1px solid rgba(255,255,255,.1); background: rgba(255,255,255,.04); border-radius: 20px; padding: 28px; text-align: center; }
  h1 { font-size: 20px; margin: 0 0 10px; color: #fff; }
  p { font-size: 14px; line-height: 1.65; color: #a1a1aa; margin: 0 0 8px; }
  a.btn { display: inline-block; margin-top: 14px; padding: 10px 22px; border-radius: 999px; background: linear-gradient(90deg, #6366f1, #8b5cf6); color: #fff; font-size: 14px; font-weight: 600; text-decoration: none; }
</style>
</head>
<body>
  <div class="card">
    <h1>Session khatam ho gaya hai</h1>
    <p>Ye stream wala link ab kaam nahi karta — session band ho chuka hai ya is ki jagah naya session shuru ho gaya hai.</p>
    <p>This session has ended, so this stream link is no longer valid.</p>
    <p><strong style="color:#e4e4e7">Dashboard se dobara Start karo</strong> — wahan se browser phir khul jayega.</p>
    <a class="btn" href="${DASHBOARD_URL}">Dashboard kholo</a>
  </div>
</body>
</html>`;
  res.writeHead(404, { "content-type": "text/html; charset=utf-8" });
  res.end(html);
}

// --- v20 stream auto-reconnect ------------------------------------------------
// Injected into the served KasmVNC index page (right after <head>, so it
// runs before the client — a deferred ES module — creates its socket).
// It wraps window.WebSocket, watches the client's own /websockify socket,
// and when that socket closes for any reason other than the page itself
// going away, it shows a small overlay and reloads the stream URL: the
// 12 h stream cookie makes the reload reconnect to the SAME live session
// (Chrome and its tabs live on the PC — only the screen's wire dropped).
// Retries back off 3 s -> 10 s -> 20 s; after ~2 minutes of failures it
// stops reloading and shows the dead-session message instead. If the
// session was genuinely stopped, the reload lands on the gate's friendly
// dead-tab page — which deliberately contains NO reconnect script, so
// the loop ends there. Signal used: the WebSocket close event itself
// (robust against any client UI change); limits: if a future KasmVNC
// build stops using the global WebSocket constructor (e.g. moves the
// socket into a worker), the watcher would see nothing and the old
// behaviour (client error screen) returns.
const SCB_RECONNECT_JS = `(function () {
  if (window.__scbReconnect) return;
  window.__scbReconnect = true;
  var GIVE_UP_MS = 600000;
  var DELAYS = [1500, 3000, 5000, 8000, 10000];
  var KEY_N = "scb_rc_n", KEY_SINCE = "scb_rc_since";
  var unloading = false;
  window.addEventListener("beforeunload", function () { unloading = true; });
  function card(inner) {
    return '<div style="max-width:430px;width:100%;border:1px solid rgba(255,255,255,.12);background:rgba(255,255,255,.05);border-radius:20px;padding:28px;text-align:center;">' + inner + "</div>";
  }
  function overlay(html) {
    var el = document.getElementById("scb-reconnect-overlay");
    if (!el) {
      el = document.createElement("div");
      el.id = "scb-reconnect-overlay";
      el.style.cssText = "position:fixed;inset:0;z-index:99999;display:flex;align-items:center;justify-content:center;background:rgba(9,9,11,.88);color:#e4e4e7;font-family:system-ui,sans-serif;padding:24px;box-sizing:border-box;";
      (document.body || document.documentElement).appendChild(el);
    }
    el.innerHTML = html;
    return el;
  }
  function hideOverlay() {
    var el = document.getElementById("scb-reconnect-overlay");
    if (el && el.parentNode) el.parentNode.removeChild(el);
  }
  var openCount = 0, pending = null;
  function onOpen() {
    openCount++;
    if (pending) { clearTimeout(pending); pending = null; }
    try { sessionStorage.removeItem(KEY_N); sessionStorage.removeItem(KEY_SINCE); } catch (e) {}
    hideOverlay();
  }
  // v24.7: KasmVNC opens/closes helper sockets while the screen keeps
  // working. Only treat it as a drop when NO websockify socket is left
  // open, re-checked after a short grace period — otherwise the page
  // was refreshing on a perfectly working screen.
  function onCloseRaw(ev, wasOpen) {
    if (wasOpen) openCount = Math.max(0, openCount - 1);
    if (unloading || openCount > 0) return;
    if (pending) clearTimeout(pending);
    pending = setTimeout(function () { pending = null; if (openCount === 0) onClose(ev); }, 2500);
  }
  function onClose(ev) {
    if (unloading) return;
    // v24.3: tell the host the screen dropped (and why) — plain HTTP, so it
    // shows up in the host log even when the websocket never arrived.
    try {
      var base = location.pathname.replace(/[^/]*$/, "");
      var code = ev && typeof ev.code === "number" ? ev.code : 0;
      var q = "c=" + code + "&n=" + (sessionStorage.getItem(KEY_N) || "0") + "&t=" + Date.now();
      (new Image()).src = base + "__scb_wsclose?" + q;
    } catch (e) {}
    var now = Date.now();
    var since = 0, n = 0;
    try {
      since = parseInt(sessionStorage.getItem(KEY_SINCE) || "0", 10) || 0;
      n = parseInt(sessionStorage.getItem(KEY_N) || "0", 10) || 0;
      if (!since) { since = now; sessionStorage.setItem(KEY_SINCE, String(since)); }
    } catch (e) {}
    if (now - since >= GIVE_UP_MS) {
      overlay(card('<h1 style="font-size:20px;margin:0 0 10px;color:#fff;">Session khatam ho gaya hai</h1>' +
        '<p style="font-size:14px;line-height:1.65;color:#a1a1aa;margin:0 0 8px;">Kafi der se rabta wapas nahi aya \\u2014 session band ho chuka ho sakta hai.</p>' +
        '<p style="font-size:14px;line-height:1.65;color:#a1a1aa;margin:0;"><strong style="color:#e4e4e7">Dashboard se dobara Start karo</strong></p>' +
        '<a href="https://secure-cloud-browser.vercel.app/dashboard" style="display:inline-block;margin-top:14px;padding:10px 22px;border-radius:999px;background:linear-gradient(90deg,#6366f1,#8b5cf6);color:#fff;font-size:14px;font-weight:600;text-decoration:none;">Dashboard kholo</a>'));
      return;
    }
    var delay = DELAYS[Math.min(n, DELAYS.length - 1)];
    try { sessionStorage.setItem(KEY_N, String(n + 1)); } catch (e) {}
    overlay(card('<h1 style="font-size:20px;margin:0 0 10px;color:#fff;">Rabta toot gaya</h1>' +
      '<p style="font-size:14px;line-height:1.65;color:#a1a1aa;margin:0;">Dobara jud raha hai\\u2026 (koshish ' + (n + 1) + ')</p>' +
      '<p style="font-size:13px;line-height:1.6;color:#71717a;margin:8px 0 0;">Browser aur us ke tabs PC par mehfooz chal rahe hain \\u2014 ye sirf screen ka rabta hai.</p>'));
    setTimeout(function () { location.reload(); }, delay);
  }
  var NativeWS = window.WebSocket;
  if (!NativeWS || NativeWS.__scbWrapped) return;
  function WrappedWS(url, protocols) {
    var ws = protocols !== undefined ? new NativeWS(url, protocols) : new NativeWS(url);
    try {
      if (String(url).indexOf("websockify") !== -1) {
        var opened = false;
        ws.addEventListener("open", function () { opened = true; onOpen(); });
        ws.addEventListener("close", function (ev) { onCloseRaw(ev, opened); opened = false; });
      }
    } catch (e) {}
    return ws;
  }
  WrappedWS.prototype = NativeWS.prototype;
  WrappedWS.CONNECTING = NativeWS.CONNECTING;
  WrappedWS.OPEN = NativeWS.OPEN;
  WrappedWS.CLOSING = NativeWS.CLOSING;
  WrappedWS.CLOSED = NativeWS.CLOSED;
  WrappedWS.__scbWrapped = true;
  window.WebSocket = WrappedWS;
})();`;

function proxyHttp(req, res, session) {
  const upstreamPath = req.url.replace(/^\/s\/[^/]+/, "") || "/";
  // v24.3: screen-drop beacon from the reconnect watcher (log only).
  if (upstreamPath.split("?")[0].endsWith("/__scb_wsclose")) {
    const q = (upstreamPath.split("?")[1] || "").replace(/[^a-z0-9=&]/gi, "").slice(0, 80);
    console.log(`[ws] ${new Date().toISOString()} CLIENT-CLOSE session=${String(session.sessionId).slice(0, 8)} ${q} wsOpen=${session.streamWsCount || 0}`);
    res.writeHead(204, { "cache-control": "no-store" });
    res.end();
    return;
  }
  const up = http.request(
    { host: "127.0.0.1", port: session.hostPort, path: upstreamPath, method: req.method, headers: { ...req.headers, authorization: KASM_BASIC } },
    (upRes) => {
      // v20 auto-reconnect: inject the watcher into the KasmVNC index
      // page — only HTML, only unencoded, only the index (the same
      // discipline as the Codespace gate's paste-fix injection, except
      // the script goes right after <head> so it patches WebSocket
      // before the deferred client module runs).
      const ct = upRes.headers["content-type"] || "";
      const upPathOnly = upstreamPath.split("?")[0];
      const isIndex = upPathOnly === "/" || upPathOnly === "/index.html";
      if (ct.indexOf("text/html") !== -1 && !upRes.headers["content-encoding"] && isIndex) {
        const chunks = [];
        upRes.on("data", (c) => chunks.push(c));
        upRes.on("end", () => {
          try {
            let body = Buffer.concat(chunks).toString("utf8");
            if (body.indexOf("scb-reconnect") === -1) {
              const tag = '<script data-scb="scb-reconnect">' + SCB_RECONNECT_JS + "</script>";
              const headOpen = body.match(/<head[^>]*>/i);
              if (headOpen) {
                const at = body.indexOf(headOpen[0]) + headOpen[0].length;
                body = body.slice(0, at) + tag + body.slice(at);
              } else if (body.indexOf("</body>") !== -1) {
                body = body.replace("</body>", tag + "</body>");
              } else {
                body = tag + body;
              }
            }
            const out = { ...upRes.headers };
            delete out["content-length"];
            res.writeHead(upRes.statusCode, out);
            res.end(body);
          } catch (e) {
            if (!res.headersSent) res.writeHead(upRes.statusCode, upRes.headers);
            res.end(Buffer.concat(chunks));
          }
        });
        upRes.on("error", () => { if (!res.headersSent) sendJson(res, 502, { error: "browser stream unreachable" }); });
        return;
      }
      res.writeHead(upRes.statusCode, upRes.headers);
      upRes.pipe(res);
    }
  );
  up.on("error", () => { if (!res.headersSent) sendJson(res, 502, { error: "browser stream unreachable" }); });
  req.pipe(up);
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, "http://localhost");
  const parts = url.pathname.split("/").filter(Boolean);
  try {
    // v26.1: real browsers report a dropped/failed screen with a plain GET
    // (HTTP still works when websockets do not). Recorded before the stream
    // gate so it always counts; the tunnel watchdog reads /health/screen.
    if (parts[0] === "s" && parts[1] && parts[2] === "__scb_wsclose") {
      screenHealth.closes.push(Date.now());
      if (screenHealth.closes.length > 50) screenHealth.closes.shift();
      console.log(`[ws] ${new Date().toISOString()} CLIENT-CLOSE session=${String(parts[1]).slice(0, 8)} ${String(url.search || "").replace(/[^a-z0-9=&]/gi, "").slice(0, 60)}`);
      res.writeHead(204, { "cache-control": "no-store" }); res.end(); return;
    }
    if (url.pathname === "/health/screen") {
      const now = Date.now();
      const recent = screenHealth.closes.filter((t) => now - t < 180000).length;
      const failing = recent >= 3 && now - screenHealth.lastAccept > 120000;
      return sendJson(res, 200, { failing, recentDrops: recent, lastAcceptAgoSec: screenHealth.lastAccept ? Math.round((now - screenHealth.lastAccept) / 1000) : null });
    }
    if (parts[0] === "health" && parts[1] === "wsprobe" && /^wdprobe-[a-z0-9]{4,32}$/.test(parts[2] || "")) {
      return sendJson(res, 200, { seen: wsProbeSeen.has(parts[2]) });
    }
    if (url.pathname === "/health") {
      return sendJson(res, 200, { ok: true, docker: await dockerAvailable(), image: IMAGE, publicBase: PUBLIC_BASE });
    }

    // Stream gate: /s/:sessionId/:rawToken  or  /s/:sessionId/... (cookie)
    if (parts[0] === "s" && parts[1]) {
      const sessionId = parts[1];
      const s = sessions.get(sessionId);
      if (!s) {
        if (wantsHtml(req)) return sendDeadTabPage(res);
        return sendJson(res, 404, { error: "session not found" });
      }
      // (1) Token redemption — only while a token is outstanding and only
      // for the exact token-URL shape /s/<sessionId>/<token> (3 segments).
      // It must run even when a stream cookie rides along: the 12 h cookie
      // survives the stream tab being closed, so a re-"Open browser" click
      // arrives with BOTH a fresh token and a valid cookie — skipping
      // redemption then proxied "/<token>" to KasmVNC as a path, which
      // answered its bare 404 (found live 2026-10-28). An earlier fix
      // attempt treated EVERY third segment as a token and 302-ed the
      // client's own asset requests (/s/<id>/assets/...) back to the root
      // — the page loaded unstyled and the client errored. Hence the
      // outstanding-hash check first; everything else falls through to
      // the cookie-gated proxy below.
      if (parts.length === 3 && s.streamTokenHash) {
        const raw = decodeURIComponent(parts[2]);
        const ok = hashToken(raw) === s.streamTokenHash && Date.now() < (s.streamExpiresAt || 0);
        if (ok) {
          s.streamTokenHash = null; // single-use
          addStreamCookie(s);
          // Cookie lifetime = session lifetime (12h cap), not the token's
          // 5 min — see the note in hf-space/gate.js (a 5-min cookie turned
          // every transient socket drop into a permanent disconnect).
          res.writeHead(302, {
            location: `/s/${sessionId}/?autoconnect=true`,
            // Path=/ (NOT /s/): the KasmVNC client dials its websocket at
            // the host ROOT (/websockify), so the browser must send this
            // cookie there too. With Path=/s/ the cookie never leaves /s/,
            // the root upgrade is rejected, and the stream dies with
            // "Failed to connect to server" (found live on the PC host
            // 2026-10-28; the Codespace gate had this right).
            // autoconnect=true: the client connects on load — Start opens
            // the browser directly, no Connect click.
            "set-cookie": `${STREAM_COOKIE}=${s.streamCookieHash}; HttpOnly; Path=/; Max-Age=43200; SameSite=Lax`
          });
          return res.end();
        }
        if (!streamCookieOk(req, sessionId)) {
          if (wantsHtml(req)) return sendDeadTabPage(res);
          return sendJson(res, 403, { error: "stream token invalid or expired" });
        }
        // Stale token in the URL, but this browser already holds a valid
        // stream cookie for the session — send it to the session page
        // instead of proxying the dead token segment as a path.
        res.writeHead(302, { location: `/s/${sessionId}/?autoconnect=true` });
        return res.end();
      }
      // (2) A token-shaped URL (no file extension — real client files
      // like screen.html always have one) with a valid cookie but no
      // token outstanding is a dead leftover link: redirect to the
      // session page instead of proxying the segment.
      if (parts.length === 3 && streamCookieOk(req, sessionId) && !/\.[a-z0-9]+$/i.test(parts[2])) {
        res.writeHead(302, { location: `/s/${sessionId}/?autoconnect=true` });
        return res.end();
      }
      if (!streamCookieOk(req, sessionId)) {
        if (wantsHtml(req)) return sendDeadTabPage(res);
        return sendJson(res, 403, { error: "stream token required" });
      }
      return proxyHttp(req, res, s);
    }

    // v22: Files manager — authorized by its own single-use token ->
    // 12 h cookie (scoped to /f), never by the internal token.
    if (parts[0] === "f") {
      if (await handleFiles(req, res, url, parts)) return;
    }

    // v21: code access (DevTools) — authorized by the scoped agent
    // token in the path, NOT by the internal token. Placed with the
    // other self-authorized surface (the /s/ stream gate above).
    if (parts[0] === "cdp" && parts[1]) {
      const rawToken = decodeURIComponent(parts[1]);
      const rec = agentTokenRecord(rawToken);
      if (!rec) return sendJson(res, 403, { error: "agent token invalid or expired" });
      const s = await findLiveProfileSession(rec.profileId);
      if (!s) return sendJson(res, 409, { error: "no_live_session", message: "Is profile ka browser chal nahi raha - pehle site se Start karo." });
      if (s.browser !== "chromium") return sendJson(res, 400, { error: "code_access_chromium_only", message: "Code access sirf Chrome profiles ke liye hai." });
      if (!cdpTargets(s).length) return sendJson(res, 409, { error: "code_access_unavailable", message: "Is session par code access uplabdh nahi - browser Stop karke dobara Start karo." });
      const subPath = "/" + parts.slice(2).join("/") + (url.search || "");
      return proxyCdpHttp(req, res, s, rawToken, subPath === "/" ? "/json/version" : subPath);
    }

    if (!authed(req)) return sendJson(res, 401, { error: "unauthorized" });

    if (req.method === "POST" && url.pathname === "/containers") {
      return sendJson(res, 201, await launch(await readBody(req)));
    }
    if (req.method === "GET" && parts[0] === "containers" && parts[1]) {
      const st = await containerStatus(parts[1]);
      return sendJson(res, 200, { status: st, session: st === "running" ? sessionInfo(sessions.get(parts[1])) : null });
    }
    if (req.method === "POST" && parts[0] === "containers" && parts[2] === "stop") {
      await stop(parts[1]);
      return sendJson(res, 200, { ok: true });
    }
    if (req.method === "POST" && parts[0] === "containers" && parts[2] === "stream-token") {
      const s = sessions.get(parts[1]);
      if (!s) return sendJson(res, 404, { error: "session not found" });
      const body = await readBody(req);
      s.streamTokenHash = body.tokenHash;
      s.streamExpiresAt = new Date(body.expiresAt).getTime();
      return sendJson(res, 200, { ok: true });
    }
    if (req.method === "POST" && parts[0] === "profiles" && parts[1] === "delete") {
      return sendJson(res, 200, await deleteProfile(await readBody(req)));
    }
    if (req.method === "POST" && parts[0] === "profiles" && parts[2] === "reconnect") {
      const pid = safeKey(parts[1]);
      if (!pid) return sendJson(res, 400, { error: "invalid profileId" });
      const handle = await reconnect(pid);
      return sendJson(res, 200, { handle, session: handle ? sessionInfo(sessions.get(handle.sessionId)) : null });
    }
    // v20: restart only the browser inside the profile's running
    // container (session + profile data untouched).
    if (req.method === "POST" && parts[0] === "profiles" && parts[2] === "restart-browser") {
      const pid = safeKey(parts[1]);
      if (!pid) return sendJson(res, 400, { error: "invalid profileId" });
      return sendJson(res, 200, await restartBrowser(pid));
    }
    // v20: Inbox upload — raw bytes, name in x-file-name, the profile's
    // storageKey in x-storage-key (a live session's key wins over it).
    if (req.method === "POST" && parts[0] === "profiles" && parts[2] === "inbox") {
      const pid = safeKey(parts[1]);
      if (!pid) return sendJson(res, 400, { error: "invalid profileId" });
      const data = await readRawBody(req, INBOX_MAX_BYTES);
      return sendJson(res, 200, await inboxUpload(pid, req.headers["x-storage-key"], req.headers["x-file-name"], data));
    }
    // v20: sign-in estimate — presence booleans only, never values.
    if (req.method === "POST" && parts[0] === "profiles" && parts[2] === "login-check") {
      const pid = safeKey(parts[1]);
      if (!pid) return sendJson(res, 400, { error: "invalid profileId" });
      const body = await readBody(req);
      return sendJson(res, 200, await loginCheck(pid, body && body.storageKey));
    }
    // v22: single-use token for the Files manager of one profile.
    if (req.method === "POST" && parts[0] === "profiles" && parts[2] === "files-token") {
      const pid = safeKey(parts[1]);
      if (!pid) return sendJson(res, 400, { error: "invalid profileId" });
      const body = await readBody(req);
      return sendJson(res, 200, await mintFilesToken(pid, body && body.storageKey, body && body.label));
    }
    // v21: mint / revoke a scoped code-access token for one profile.
    if (req.method === "POST" && parts[0] === "profiles" && parts[2] === "agent-token") {
      const pid = safeKey(parts[1]);
      if (!pid) return sendJson(res, 400, { error: "invalid profileId" });
      const body = await readBody(req);
      const minted = mintAgentToken(pid, body && body.ttlMinutes);
      return sendJson(res, 200, { ok: true, profileId: pid, token: minted.token, expiresAt: minted.expiresAt });
    }
    if (req.method === "DELETE" && parts[0] === "profiles" && parts[2] === "agent-token") {
      const pid = safeKey(parts[1]);
      if (!pid) return sendJson(res, 400, { error: "invalid profileId" });
      return sendJson(res, 200, { ok: true, revoked: revokeAgentTokens(pid) });
    }
    return sendJson(res, 404, { error: "not found" });
  } catch (e) {
    // Errors may carry a full JSON body (the 409 session_in_use contract);
    // everything else keeps the plain { error } shape.
    return sendJson(res, e.http || 500, e.body || { error: e.message || "internal error" });
  }
});

// WebSocket proxying for the streaming protocol (KasmVNC / noVNC).
// v23.3: one log line per screen/code-access socket attempt, so a
// "Rabta toot gaya" can be traced (cookie missing? session unknown?
// container port refused?). No cookie or token VALUES are logged.
function wsLog(msg) { console.log(`[ws] ${new Date().toISOString()} ${msg}`); }
// v25.1: websocket probes from the tunnel watchdog. A probe upgrade to
// /s/wdprobe-<id>/websockify that ARRIVES here is recorded, so the
// watchdog can tell "tunnel passes websockets" from "tunnel drops them"
// (plain HTTP kept working while screens failed).
const wsProbeSeen = new Map();
const screenHealth = { closes: [], lastAccept: 0 }; // v26.1
server.on("upgrade", (req, socket, head) => {
  const parts = req.url.split("/").filter(Boolean);
  if (parts[0] === "s" && /^wdprobe-[a-z0-9]{4,32}$/.test(parts[1] || "")) {
    wsProbeSeen.set(parts[1], Date.now());
    if (wsProbeSeen.size > 200) wsProbeSeen.delete(wsProbeSeen.keys().next().value);
    socket.destroy(); return;
  }
  const hasStreamCookie = /scb_stream=[a-f0-9]{64}/.test(req.headers.cookie || "");
  const sessionId = parts[0] === "s" ? parts[1] : null;
  let s = null;
  let upstreamPath;
  let targetPort = null;
  let targetHost = "127.0.0.1";
  let kasmAuth = true;
  let countStream = true;
  if (sessionId) {
    s = sessions.get(sessionId);
    if (!s || !streamCookieOk(req, sessionId)) {
      wsLog(`REFUSED path=/s/${String(sessionId).slice(0, 8)}… session=${s ? "known" : "UNKNOWN"} cookie=${hasStreamCookie ? (s ? "WRONG/EXPIRED" : "present") : "MISSING"} sessions=${sessions.size}`);
      socket.destroy(); return;
    }
    upstreamPath = req.url.replace(/^\/s\/[^/]+/, "") || "/";
    targetPort = s.hostPort;
  } else if (parts[0] === "websockify" && parts.length === 1) {
    // KasmVNC client connects to wss://<host>/websockify at the ROOT.
    s = sessionByStreamCookie(req);
    if (!s) {
      wsLog(`REFUSED path=/websockify cookie=${hasStreamCookie ? "NO MATCHING SESSION" : "MISSING"} sessions=${sessions.size}`);
      socket.destroy(); return;
    }
    upstreamPath = req.url;
    targetPort = s.hostPort;
  } else if (parts[0] === "cdp" && parts[1]) {
    // v21: code-access socket — authorized by the scoped agent token,
    // proxied to the container's DevTools port. It is NOT a stream
    // screen: the stream counters below belong to the KasmVNC gate,
    // and the KasmVNC basic-auth header must not leak into DevTools.
    const rec = agentTokenRecord(decodeURIComponent(parts[1]));
    if (!rec) { socket.destroy(); return; }
    s = [...sessions.values()].find((x) => x.profileId === rec.profileId && cdpTargets(x).length) || null;
    if (!s) { socket.destroy(); return; }
    upstreamPath = req.url.replace(/^\/cdp\/[^/]+/, "") || "/";
    const tg = cdpTargets(s)[0];
    targetHost = tg.host;
    targetPort = tg.port;
    kasmAuth = false;
    countStream = false;
  } else { socket.destroy(); return; }
  // v19 stream truth: this session's screen is now connected. The count is
  // released exactly once when either side of the proxy ends, closes or
  // errors — and ending one side tears down the other: a pipe left
  // half-open (viewer gone, container still holding its end) would
  // otherwise keep the session "connected" — and locked — forever.
  // TCP keepalive is on so a silently-dead viewer (laptop lid, lost
  // network) is reaped by the OS instead of locking the session forever;
  // a live but idle viewer is untouched (keepalive probes are answered
  // by its kernel).
  if (countStream) {
    s.streamWsCount = (s.streamWsCount || 0) + 1;
    s.lastStreamSeenAt = Date.now();
  }
  socket.setKeepAlive(true, 30000);
  if (countStream) { screenHealth.lastAccept = Date.now(); wsLog(`ACCEPT stream session=${s.sessionId.slice(0, 8)} port=${targetPort} path=${upstreamPath.split("?")[0]}`); }
  let gotUpstreamBytes = false;
  const up = net.connect(targetPort, targetHost, () => {
    const headers = { ...req.headers, host: `${targetHost}:${targetPort}` };
    if (kasmAuth) headers.authorization = KASM_BASIC;
    const lines = [`${req.method} ${upstreamPath} HTTP/1.1`];
    for (const [k, v] of Object.entries(headers)) lines.push(`${k}: ${v}`);
    up.write(lines.join("\r\n") + "\r\n\r\n");
    up.pipe(socket);
    if (kasmAuth) {
      if (head && head.length) up.write(head);
      socket.pipe(up);
    } else {
      // v21.6: CDP socket — client ke frames same-session guard se guzrenge
      // (stream sockets par guard nahi lagta, woh pehle ki tarah seedha pipe).
      const guard = makeCdpGuard(socket, up);
      if (head && head.length) guard(head);
      socket.on("data", guard);
    }
  });
  up.setKeepAlive(true, 30000);
  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    if (countStream) {
      s.streamWsCount = Math.max(0, (s.streamWsCount || 1) - 1);
      s.lastStreamSeenAt = Date.now();
    }
  };
  const teardown = () => { release(); socket.destroy(); up.destroy(); };
  up.once("data", (d) => {
    gotUpstreamBytes = true;
    if (countStream) wsLog(`UPSTREAM said: ${d.toString("latin1").split("\r\n")[0].slice(0, 80)}`);
  });
  up.on("error", (e) => { if (countStream) wsLog(`UPSTREAM error: ${(e && (e.code || e.message)) || e} (bytes=${gotUpstreamBytes})`); });
  if (countStream) {
    up.on("data", () => { s.lastStreamSeenAt = Date.now(); });
    socket.on("data", () => { s.lastStreamSeenAt = Date.now(); });
  }
  up.on("end", teardown);
  socket.on("end", teardown);
  up.on("close", teardown);
  socket.on("close", teardown);
  up.on("error", teardown);
  socket.on("error", teardown);
});

// --- v24.4: self-heal loop ---------------------------------------------------
// Every minute, for every live session:
//   * container gone/exited  -> forget the session (dashboard shows Stopped);
//   * browser process missing twice in a row -> restart the browser in place
//     (at most 3 times per 10 minutes per session, so a broken profile can
//     never loop forever);
//   * its country exit container stopped -> start it again.
const HEAL_EVERY_MS = 60000;
const healState = new Map(); // sessionId -> { misses, restarts: [timestamps] }
let healRunning = false;
async function browserAlive(s) {
  const ff = s.browser === "firefox";
  const patExpr = ff ? "A='-profile /profile/firefo'; B='x'; PAT=\"$A$B\""
    : s.browser === "opera" ? "A='user-data-dir=/profile/oper'; B='a'; PAT=\"$A$B\""
    : "A='user-data-dir=/profile/chromi'; B='um'; PAT=\"$A$B\"";
  const probe = `${patExpr}; for d in /proc/[0-9]*; do c=$(tr '\\0' ' ' < "$d/cmdline" 2>/dev/null); case "$c" in *"$PAT"*) exit 0;; esac; done; exit 3`;
  const r = await dockerCode(["exec", s.containerId, "sh", "-c", probe], 30000);
  // v24.8: only a clean "not found" (3) counts as dead; a slow or failed
  // probe on a busy laptop is "unknown" and never triggers a restart.
  return r.code === 0 ? true : r.code === 3 ? false : null;
}
async function healOnce() {
  if (healRunning) return;
  healRunning = true;
  try {
    for (const [sid, s] of [...sessions]) {
      const age = Date.now() - (s.startedAt || 0);
      if (age < 90000) continue; // let a fresh start settle first
      const st = await docker(["inspect", "--format", "{{.State.Status}}", s.containerId], 10000).catch(() => "gone");
      if (st !== "running") {
        console.log(`[heal] ${new Date().toISOString()} session ${sid.slice(0, 8)} container ${st} - removed from live list`);
        sessions.delete(sid); healState.delete(sid);
        continue;
      }
      const h = healState.get(sid) || { misses: 0, restarts: [] };
      const alive = await browserAlive(s);
      if (alive === true) { h.misses = 0; }
      else if (alive === false) {
        h.misses += 1;
        h.restarts = h.restarts.filter((t) => Date.now() - t < 1800000);
        if (h.misses >= 3 && h.restarts.length < 2) {
          console.log(`[heal] ${new Date().toISOString()} session ${sid.slice(0, 8)} browser not running - restarting it`);
          h.restarts.push(Date.now()); h.misses = 0;
          try { await restartBrowser(s.profileId); console.log(`[heal] session ${sid.slice(0, 8)} browser back`); }
          catch (e) { console.error(`[heal] session ${sid.slice(0, 8)} restart failed: ${(e && e.message) || e}`); }
        }
      }
      healState.set(sid, h);
      if (s.country && s.browser !== "firefox") {
        // v24.6: keep the exit up AND make sure Chrome's policy points at
        // its current fixed address (old sessions used a container IP).
        const want = await prepareCountry(s.country).catch(() => null);
        if (want) {
          const pf = path.join(NET_DIR, `policy-${sid}.json`);
          let cur = "";
          try { cur = fs.readFileSync(pf, "utf8"); } catch { /* none */ }
          if (cur && cur.indexOf(want.proxy) === -1) {
            console.log(`[heal] ${new Date().toISOString()} session ${sid.slice(0, 8)} proxy moved to ${want.proxy} - updating Chrome`);
            writeNetPolicy(sid, want.proxy);
            s.via = want.via;
            try { await restartBrowser(s.profileId); } catch (e) { console.error(`[heal] proxy update restart: ${(e && e.message) || e}`); }
          }
        } else {
          console.error(`[heal] exit for ${s.country} not available`);
        }
      }
    }
    for (const sid of [...healState.keys()]) if (!sessions.has(sid)) healState.delete(sid);
  } catch (e) {
    console.error("[heal] " + ((e && e.message) || e));
  } finally { healRunning = false; }
}
setInterval(() => { healOnce(); }, HEAL_EVERY_MS);

server.listen(PORT, () => {
  console.log(`SCB orchestrator listening on :${PORT} (image: ${IMAGE}, profiles: ${PROFILE_ROOT})`);
});
