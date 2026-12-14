import { NextResponse } from "next/server";
import { createHash, randomBytes, timingSafeEqual } from "crypto";
import { prisma } from "@/lib/prisma";
import { getSessionUserId } from "@/lib/auth/session";

// /api/host/repair — one-click "Repair PC" (v27).
//
// The PC runs a small Windows-side Repair Agent (scheduled task) that
// POLLS this route over outbound HTTPS, so it still works when the
// tunnel, WSL or the host are down. The site never sends commands: it
// only raises a "repair requested" flag; the agent runs a FIXED repair
// script that lives on the PC. Agent auth = a random repair key shown
// ONCE to the user at pairing and pasted into the PC setup; only its
// SHA-256 is stored here.
//
// State lives in HostEndpoint rows (no schema migration needed):
//   id "repair-key"     url = JSON { hash, by }
//   id "repair-request" url = JSON { id, at, by }
//   id "repair-result"  url = JSON { id, at, ok, steps }
//   id "repair-agent"   url = ISO time the agent last checked in

const ROW = { key: "repair-key", req: "repair-request", res: "repair-result", agent: "repair-agent", prog: "repair-progress" } as const;
const REQUEST_COOLDOWN_MS = 90_000;

async function getRow(id: string): Promise<{ url: string; updatedAt: Date } | null> {
  try { return await prisma.hostEndpoint.findUnique({ where: { id }, select: { url: true, updatedAt: true } }); }
  catch { return null; }
}
async function setRow(id: string, url: string): Promise<void> {
  await prisma.hostEndpoint.upsert({ where: { id }, create: { id, url }, update: { url } });
}
function parse<T>(s: string | undefined | null): T | null {
  if (!s) return null;
  try { return JSON.parse(s) as T; } catch { return null; }
}
function sha256(s: string): string { return createHash("sha256").update(s).digest("hex"); }
function sameHex(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  try { return timingSafeEqual(Buffer.from(a, "hex"), Buffer.from(b, "hex")); } catch { return false; }
}

type KeyRow = { hash: string; by: string };
type ReqRow = { id: string; at: string; by: string };
type ResRow = { id: string; at: string; ok: boolean; steps: { name: string; ok: boolean; note?: string }[] };
type ProgRow = { id: string; at: string; steps: { name: string; ok: boolean; note?: string }[]; current: string | null };
function cleanSteps(v: unknown) {
  return Array.isArray(v) ? (v as unknown[]).slice(0, 12).map((x) => {
    const o = (x && typeof x === "object" ? x : {}) as Record<string, unknown>;
    return { name: String(o.name ?? "").slice(0, 60), ok: o.ok === true, note: o.note ? String(o.note).slice(0, 160) : undefined };
  }) : [];
}

// Agent auth: header x-repair-key must hash to the stored key.
async function agentAuthorized(req: Request): Promise<boolean> {
  const key = req.headers.get("x-repair-key") || "";
  if (key.length < 32 || key.length > 128) return false;
  const row = parse<KeyRow>((await getRow(ROW.key))?.url);
  return !!row && sameHex(sha256(key), row.hash);
}

// GET — signed-in user: status of the repair feature.
//       agent (x-repair-key): "is a repair pending?"
export async function GET(req: Request) {
  if (req.headers.get("x-repair-key")) {
    if (!(await agentAuthorized(req))) return NextResponse.json({ error: "Unauthorized." }, { status: 401 });
    await setRow(ROW.agent, new Date().toISOString()).catch(() => undefined);
    const rq = parse<ReqRow>((await getRow(ROW.req))?.url);
    const rs = parse<ResRow>((await getRow(ROW.res))?.url);
    const pending = !!rq && (!rs || rs.id !== rq.id) && Date.now() - Date.parse(rq.at) < 30 * 60_000;
    return NextResponse.json({ pending, id: pending ? rq!.id : null });
  }

  const userId = await getSessionUserId();
  if (!userId) return NextResponse.json({ error: "Not signed in." }, { status: 401 });
  const key = parse<KeyRow>((await getRow(ROW.key))?.url);
  const rq = parse<ReqRow>((await getRow(ROW.req))?.url);
  const rs = parse<ResRow>((await getRow(ROW.res))?.url);
  const agentRow = await getRow(ROW.agent);
  const pg = parse<ProgRow>((await getRow(ROW.prog))?.url);
  return NextResponse.json({
    progress: pg && rq && pg.id === rq.id && (!rs || rs.id !== rq.id) ? pg : null,
    paired: !!key,
    pairedByYou: !!key && key.by === userId,
    agentLastSeenAt: agentRow?.url ?? null,
    request: rq ? { id: rq.id, at: rq.at } : null,
    result: rs ?? null
  });
}

// POST — signed-in user: { action: "request" } or { action: "pair" }.
//        agent (x-repair-key): { action: "result", id, ok, steps }.
export async function POST(req: Request) {
  const body = (await req.json().catch(() => null)) as Record<string, unknown> | null;

  if (req.headers.get("x-repair-key")) {
    if (!(await agentAuthorized(req))) return NextResponse.json({ error: "Unauthorized." }, { status: 401 });
    if (body?.action === "progress" && typeof body.id === "string") {
      const row: ProgRow = { id: String(body.id).slice(0, 40), at: new Date().toISOString(), steps: cleanSteps(body.steps), current: body.current ? String(body.current).slice(0, 120) : null };
      await setRow(ROW.prog, JSON.stringify(row));
      return NextResponse.json({ ok: true });
    }
    if (body?.action !== "result" || typeof body.id !== "string") return NextResponse.json({ error: "Bad result." }, { status: 400 });
    const steps = cleanSteps(body.steps);
    const row: ResRow = { id: String(body.id).slice(0, 40), at: new Date().toISOString(), ok: body.ok === true, steps };
    await setRow(ROW.res, JSON.stringify(row));
    return NextResponse.json({ ok: true });
  }

  const userId = await getSessionUserId();
  if (!userId) return NextResponse.json({ error: "Not signed in." }, { status: 401 });

  if (body?.action === "pair") {
    const cur = parse<KeyRow>((await getRow(ROW.key))?.url);
    if (cur && cur.by !== userId) {
      return NextResponse.json({ error: "Repair is already set up by another account." }, { status: 403 });
    }
    const key = randomBytes(32).toString("hex");
    await setRow(ROW.key, JSON.stringify({ hash: sha256(key), by: userId } satisfies KeyRow));
    return NextResponse.json({ key });
  }

  if (body?.action === "request") {
    const cur = parse<KeyRow>((await getRow(ROW.key))?.url);
    if (!cur) return NextResponse.json({ error: "Repair is not set up on the PC yet." }, { status: 400 });
    const last = parse<ReqRow>((await getRow(ROW.req))?.url);
    if (last && Date.now() - Date.parse(last.at) < REQUEST_COOLDOWN_MS) {
      return NextResponse.json({ ok: true, id: last.id, note: "A repair was just requested — it is on its way." });
    }
    const row: ReqRow = { id: randomBytes(8).toString("hex"), at: new Date().toISOString(), by: userId };
    await setRow(ROW.req, JSON.stringify(row));
    return NextResponse.json({ ok: true, id: row.id });
  }

  return NextResponse.json({ error: "Unknown action." }, { status: 400 });
}
