import { NextRequest, NextResponse } from "next/server";
import { isAdminAuthed } from "@/lib/adminAuth";
import { supabaseAdmin } from "@/lib/supabaseAdmin";
import { leadFromInquiry, loadLead, processNewLead } from "@/lib/leadAgent";

// Update 188: re-send a lead card to the Telegram bot.
// Open /api/admin/leads/retry?id=<enquiry id> while logged in to admin.
// Without ?id it re-sends every lead from the last 3 days that has no card.
export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 300;

export async function GET(req: NextRequest) {
  if (!isAdminAuthed()) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  const id = req.nextUrl.searchParams.get("id");
  let q = supabaseAdmin()
    .from("inquiries")
    .select("id, name, email, phone, message, created_at")
    .eq("product_slug", "before-clearance")
    .order("created_at", { ascending: false });
  q = id ? q.eq("id", id) : q.gte("created_at", new Date(Date.now() - 3 * 86400000).toISOString());
  const { data, error } = await q;
  if (error) return NextResponse.json({ error: error.message }, { status: 500 });
  const done: { id: string; name: string; result: string }[] = [];
  for (const row of data || []) {
    const existing = await loadLead(String(row.id));
    if (!id && existing?.tgMessageId) continue; // already has a card
    try {
      await processNewLead(leadFromInquiry(row));
      done.push({ id: row.id, name: row.name, result: "sent" });
    } catch (e) {
      done.push({ id: row.id, name: row.name, result: `error: ${e instanceof Error ? e.message : String(e)}` });
    }
  }
  return NextResponse.json({ ok: true, processed: done });
}
