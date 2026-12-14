import { randomBytes } from "crypto";
import { NextResponse } from "next/server";
import { isAdminAuthed } from "@/lib/adminAuth";
import { gcalAuthorizeUrl, gcalConfigured } from "@/lib/gcal";

// Update 182: connect Google Calendar for booked lead visits.
export const dynamic = "force-dynamic";

export async function GET() {
  if (!isAdminAuthed()) return NextResponse.redirect("https://www.charmchase.co.uk/admin");
  if (!gcalConfigured())
    return NextResponse.json({ error: "Add GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET in Vercel first." }, { status: 400 });
  const state = randomBytes(16).toString("hex");
  const res = NextResponse.redirect(gcalAuthorizeUrl(state));
  res.cookies.set("gcal_oauth_state", state, { httpOnly: true, secure: true, sameSite: "lax", path: "/", maxAge: 600 });
  return res;
}
