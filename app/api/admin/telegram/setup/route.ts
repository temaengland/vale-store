import { NextResponse } from "next/server";
import { isAdminAuthed } from "@/lib/adminAuth";
import { telegramConfigured, tg } from "@/lib/telegram";
import { chatId } from "@/lib/leadAgent";
import { gcalConfigured, gcalConnected } from "@/lib/gcal";

// Update 182: one-time setup — open charmchase.co.uk/api/admin/telegram/setup
// while logged in to admin. Points the bot at this site and shows what's still
// missing for the lead assistant.
export const dynamic = "force-dynamic";

export async function GET() {
  if (!isAdminAuthed()) return NextResponse.redirect("https://www.charmchase.co.uk/admin");
  const secret = (process.env.TELEGRAM_WEBHOOK_SECRET || "").trim();
  const status: Record<string, unknown> = {
    telegram_token: telegramConfigured(),
    telegram_webhook_secret: Boolean(secret),
    anthropic_key: Boolean((process.env.ANTHROPIC_API_KEY || "").trim()),
    gmail_sending: Boolean(process.env.GMAIL_USER && process.env.GMAIL_APP_PASSWORD),
    google_oauth_client: gcalConfigured(),
  };
  if (telegramConfigured() && secret) {
    try {
      await tg("setWebhook", {
        url: "https://www.charmchase.co.uk/api/telegram/webhook",
        secret_token: secret,
        allowed_updates: ["message", "callback_query"],
        drop_pending_updates: true,
      });
      const me = await tg<{ username: string }>("getMe", {});
      status.webhook = "set";
      status.bot = `https://t.me/${me.username}`;
    } catch (e) {
      status.webhook = `error: ${e instanceof Error ? e.message : e}`;
    }
  }
  status.bot_started = Boolean(await chatId().catch(() => null));
  status.calendar_connected = await gcalConnected().catch(() => false);
  status.next_steps = [
    !status.bot_started ? "Open the bot link above and press Start." : null,
    !status.calendar_connected ? "Connect Google Calendar: https://www.charmchase.co.uk/api/admin/gcal/connect" : null,
  ].filter(Boolean);
  return NextResponse.json(status);
}
