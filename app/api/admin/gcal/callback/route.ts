import { NextRequest, NextResponse } from "next/server";
import { isAdminAuthed } from "@/lib/adminAuth";
import { gcalConnectWithCode } from "@/lib/gcal";

// Update 182: Google sends you back here after "Allow" (Calendar).
export const dynamic = "force-dynamic";

export async function GET(req: NextRequest) {
  const done = (msg: string, status = 200) => {
    const res = NextResponse.json({ calendar: msg }, { status });
    res.cookies.delete("gcal_oauth_state");
    return res;
  };
  if (!isAdminAuthed()) return done("Log in to admin first, then open /api/admin/gcal/connect again.", 401);
  const code = req.nextUrl.searchParams.get("code");
  const state = req.nextUrl.searchParams.get("state");
  if (!code) return done(req.nextUrl.searchParams.get("error") || "Google did not allow access.", 400);
  if (!state || state !== req.cookies.get("gcal_oauth_state")?.value) return done("Connection expired — try again.", 400);
  try {
    await gcalConnectWithCode(code);
    return done("connected ✅ — booked visits will now appear in your Google Calendar.");
  } catch (e) {
    return done(e instanceof Error ? e.message : "Connection failed.", 500);
  }
}
