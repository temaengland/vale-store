import { NextRequest, NextResponse } from "next/server";
import { isAdminAuthed } from "@/lib/adminAuth";
import { checkConnection } from "@/lib/royalMail";
import { sendOrderToClickDrop } from "@/lib/orderLabel";

// Update 189 (admin only):
//   /api/admin/orders/royal-mail?check=1[&order=1001] — is the Click & Drop API key accepted?
//   /api/admin/orders/royal-mail?session=cs_...       — send a paid order to Click & Drop again
//                                                        (add &force=1 if it was already sent)
export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

export async function GET(req: NextRequest) {
  if (!isAdminAuthed()) return NextResponse.json({ error: "Unauthorized — log in to /admin first" }, { status: 401 });
  const q = req.nextUrl.searchParams;

  if (q.get("check")) {
    try {
      const r = await checkConnection(q.get("order") || "1");
      return NextResponse.json({
        keyAccepted: r.ok,
        httpStatus: r.status,
        meaning: r.ok
          ? "API key works (404 just means that order number doesn't exist)"
          : "Click & Drop rejected the key — create a new one in Click & Drop → Settings → Integrations and put it in Vercel",
        response: r.body,
      });
    } catch (e) {
      return NextResponse.json({ keyAccepted: false, error: e instanceof Error ? e.message : String(e) }, { status: 500 });
    }
  }

  const session = q.get("session");
  if (!session) return NextResponse.json({ error: "Add ?check=1 or ?session=<stripe checkout session id>" }, { status: 400 });
  const result = await sendOrderToClickDrop(session, { force: q.get("force") === "1" });
  return NextResponse.json(result, { status: result.status === "error" ? 500 : 200 });
}
