import "server-only";
import { ImapFlow } from "imapflow";
import { simpleParser } from "mailparser";
import { supabaseAdmin } from "@/lib/supabaseAdmin";
import { getSetting, setSetting, processNewLead, type Lead } from "@/lib/leadAgent";

// Update 184: checks the shop mailbox (charmchaseuk@gmail.com, via the same
// Gmail app password used for sending) 3 times a day. New emails from people
// who want to sell / have items valued become lead cards in the Telegram bot.
// Nothing is marked as read or changed in the mailbox.

const LAST_UID = "mail_last_uid";
const SKIP_FROM =
  /(no-?reply|donotreply|do-not-reply|notifications?@|mailer-daemon|postmaster|bounce|newsletter|@formsubmit\.co|@(?:[\w-]+\.)*(?:ebay|etsy|stripe|paypal|facebook|facebookmail|instagram|amazon|royalmail|parcel2go|shiply|vercel|github|supabase|google)\.(?:com|co\.uk|io))/i;

async function claude(prompt: string) {
  const key = (process.env.ANTHROPIC_API_KEY || "").trim();
  if (!key) throw new Error("ANTHROPIC_API_KEY is not set.");
  const model = (process.env.LEADS_AI_MODEL || "claude-sonnet-5-5").trim();
  const res = await fetch("https://api.anthropic.com/v1/messages", {
    method: "POST",
    headers: { "x-api-key": key, "anthropic-version": "2023-06-01", "content-type": "application/json" },
    body: JSON.stringify({ model, max_tokens: 1500, messages: [{ role: "user", content: prompt }] }),
    cache: "no-store",
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`Claude ${res.status}`);
  const t = (Array.isArray(data?.content) ? data.content : [])
    .filter((b: { type?: string }) => b?.type === "text")
    .map((b: { text?: string }) => b.text || "")
    .join("");
  if (!t.includes("{")) throw new Error(`Claude returned no JSON (stop: ${data?.stop_reason || "?"})`);
  return JSON.parse(t.slice(t.indexOf("{"), t.lastIndexOf("}") + 1));
}

type Classified = {
  is_lead: boolean;
  name: string;
  phone: string;
  location: string;
  situation: string;
  when: string;
  contact: string;
  items: string;
};

async function classify(from: string, subject: string, body: string): Promise<Classified> {
  return claude(`An email arrived at CharmChase (antiques dealer in Evesham, UK, who buys items from people's homes before house clearances).
From: ${from}
Subject: ${subject}
Body:
"""
${body.slice(0, 4000)}
"""
Is this a real person who wants to SELL items, get items valued, or get help with a house/estate/downsizing (i.e. a buying lead for the dealer)? Ignore adverts, newsletters, suppliers, invoices, delivery updates, platform notifications and spam.
Return JSON only:
{"is_lead": true/false, "name": "", "phone": "", "location": "town or postcode if given", "situation": "", "when": "how soon, if said", "contact": "Email or WhatsApp or Phone — how they prefer to be contacted; Email if they don't say", "items": "what they want to sell, in their words"}`);
}

export async function checkMailForLeads() {
  const user = (process.env.GMAIL_USER || "").trim();
  const pass = (process.env.GMAIL_APP_PASSWORD || "").replace(/\s+/g, "");
  if (!user || !pass) return { ok: false, reason: "GMAIL_USER / GMAIL_APP_PASSWORD not set" };

  const client = new ImapFlow({ host: "imap.gmail.com", port: 993, secure: true, auth: { user, pass }, logger: false });
  await client.connect();
  const found: string[] = [];
  let checked = 0;
  try {
    const lock = await client.getMailboxLock("INBOX");
    try {
      const saved = Number((await getSetting(LAST_UID)) || 0);
      const status = await client.status("INBOX", { uidNext: true });
      const maxUid = Number(status.uidNext || 1) - 1;
      if (!saved) {
        // First run: start from now, don't process the whole old inbox.
        await setSetting(LAST_UID, String(maxUid));
        return { ok: true, firstRun: true, checked: 0, leads: [] };
      }
      if (maxUid <= saved) return { ok: true, checked: 0, leads: [] };

      let last = saved;
      for await (const msg of client.fetch(`${saved + 1}:*`, { uid: true, source: true, envelope: true }, { uid: true })) {
        if (msg.uid <= saved) continue;
        last = Math.max(last, msg.uid);
        checked++;
        const fromAddr = msg.envelope?.from?.[0]?.address || "";
        const fromName = msg.envelope?.from?.[0]?.name || "";
        if (!fromAddr || fromAddr.toLowerCase() === user.toLowerCase() || SKIP_FROM.test(fromAddr)) continue;
        if (!msg.source) continue;
        const mail = await simpleParser(msg.source);
        if (mail.headers.get("list-unsubscribe")) continue; // newsletters
        const subject = mail.subject || "";
        const body = (mail.text || "").trim();
        if (!body) continue;

        let c: Classified;
        try {
          c = await classify(`${fromName} <${fromAddr}>`, subject, body);
        } catch {
          continue;
        }
        if (!c.is_lead) continue;

        const name = c.name || fromName || "";
        const { data, error } = await supabaseAdmin()
          .from("inquiries")
          .insert([
            {
              name: name || fromAddr,
              email: fromAddr,
              phone: c.phone || "",
              message: `EMAIL LEAD\nSubject: ${subject}\n\n${body.slice(0, 5000)}`,
              product_slug: "before-clearance",
              product_name: "House clearance lead (email)",
            },
          ])
          .select("id")
          .single();
        if (error) continue;

        const attachments = (mail.attachments || []).filter((a) => a.contentType?.startsWith("image/")).length;
        const lead: Lead = {
          id: String(data.id),
          source: "email",
          name,
          phone: c.phone || "",
          email: fromAddr,
          location: c.location || "",
          situation: c.situation || "",
          when: c.when || "",
          contact: c.contact || "Email",
          items: c.items || body.slice(0, 1500),
          photos: [],
          draft: "",
          summaryRu: "",
          flagsRu: attachments ? `в письме ${attachments} фото — посмотри их в почте` : "",
          status: "pending",
          createdAt: new Date().toISOString(),
          replyTo: { messageId: mail.messageId || "", subject },
        };
        await processNewLead(lead);
        found.push(name || fromAddr);
      }
      await setSetting(LAST_UID, String(last));
    } finally {
      lock.release();
    }
  } finally {
    await client.logout().catch(() => {});
  }
  return { ok: true, checked, leads: found };
}
