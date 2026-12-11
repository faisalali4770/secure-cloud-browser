import { NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { getSessionUserId } from "@/lib/auth/session";
import { getOrchestratorFor, OrchestratorHttpError } from "@/lib/browser/orchestrator";
import { resolveOrchestratorBaseDetailed } from "@/lib/browser/host-endpoint";

// POST /api/browser/files { profileId } — open the Files manager of one of
// the caller's own profiles (v22 host feature).
//
// Each profile has a "Files" folder on the PC's real disk (by default
// C:\SCB-Files\<storageKey>), mounted into the cloud browser at
// /home/browser/Files. The file manager itself is served by the PC host,
// so uploads/downloads go browser -> tunnel -> PC directly and never pass
// through Vercel (whose request bodies are capped at ~4.5 MB).
//
// This route only checks ownership and asks the host for a single-use,
// 5-minute token; the returned filesUrl trades it for a 12 h cookie on
// the host. A pre-v22 host answers 404 -> an honest "host purana hai".

const HOST_OUTDATED = {
  error: "host_outdated",
  message: "Host purana hai — pehle PC par naya server.js (v22) lagao, phir Files kaam karega."
};

export async function POST(req: Request) {
  const userId = await getSessionUserId();
  if (!userId) return NextResponse.json({ error: "Not signed in." }, { status: 401 });

  const body = (await req.json().catch(() => null)) as Record<string, unknown> | null;
  const profileId = body && typeof body.profileId === "string" ? body.profileId : undefined;
  if (!profileId) return NextResponse.json({ error: "profileId is required." }, { status: 400 });

  const resolved = await resolveOrchestratorBaseDetailed();
  if (!resolved) {
    return NextResponse.json(
      { error: "Browser host is not connected yet. Start the host on your PC first." },
      { status: 503 }
    );
  }

  const profile = await prisma.browserProfile.findFirst({ where: { id: profileId, ownerId: userId } });
  if (!profile) return NextResponse.json({ error: "Profile not found." }, { status: 404 });

  try {
    const minted = await getOrchestratorFor(resolved.base).mintFilesToken(profile.id, profile.storageKey, profile.name);
    // Same public-base rule as the stream link in /api/browser/launch.
    const publicBase = resolved.fromHeartbeat
      ? resolved.base
      : (process.env.ORCHESTRATOR_PUBLIC_URL || resolved.base).replace(/\/$/, "");
    await prisma.auditLog.create({
      data: { actorId: userId, action: "files.open", targetType: "BrowserProfile", targetId: profile.id }
    }).catch(() => undefined);
    return NextResponse.json({
      filesUrl: `${publicBase}/f/${encodeURIComponent(minted.token)}`,
      expiresAt: minted.expiresAt
    });
  } catch (e) {
    if (e instanceof OrchestratorHttpError) {
      if (e.status === 404 && e.hostError !== "profile not found on this host") {
        return NextResponse.json(HOST_OUTDATED, { status: 409 });
      }
      if (e.hostError === "files_root_unavailable") {
        return NextResponse.json(
          { error: "files_root_unavailable", message: "PC par Files folder nahi ban saka — host ki FILES_ROOT setting check karo." },
          { status: 502 }
        );
      }
    }
    return NextResponse.json({ error: "Files nahi khul sake — host ne jawab nahi diya." }, { status: 502 });
  }
}
