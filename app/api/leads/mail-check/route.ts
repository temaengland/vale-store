import { NextRequest, NextResponse } from "next/server";
import { isAdminAuthed } from "@/lib/adminAuth";
import { checkMailForLeads } from "@/lib/mailLeads";

// Update 184: checks charmchaseuk@gmail.com for new seller enquiries and sends
// them to the Telegram bot as lead cards. Vercel Cron runs it 3 times a day
// (see vercel.json); can also be opened manually while logged in to admin.
// Auth: admin cookie, or header "Authorization: Bearer <CRON_SECRET>".

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 300;

function allowed(req: NextRequest) {
  if (isAdminAuthed()) return true;
  const secret = (process.env.CRON_SECRET || "").trim();
  return Boolean(secret) && req.headers.get("authorization") === `Bearer ${secret}`;
}

export async function GET(req: NextRequest) {
  if (!allowed(req)) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  try {
    return NextResponse.json(await checkMailForLeads());
  } catch (e) {
    return NextResponse.json({ ok: false, error: e instanceof Error ? e.message : String(e) }, { status: 500 });
  }
}
