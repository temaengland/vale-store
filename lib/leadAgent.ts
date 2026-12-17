import "server-only";
import nodemailer from "nodemailer";
import { supabaseAdmin } from "@/lib/supabaseAdmin";
import { esc, sendText, editText, tg, type InlineButton } from "@/lib/telegram";

// Update 182: lead assistant.
// New lead (site form, or a customer message forwarded to the Telegram bot)
// → Claude drafts a reply → Artem gets a Telegram card with the draft and
// buttons (send by email / open WhatsApp with the text / edit / book visit /
// skip). Nothing is sent to a customer without Artem pressing a button.
// Lead state lives in app_settings under "lead:<inquiry id>" (no new tables).

const TZ = "Europe/London";
const PREFIX = "lead:";
const CHAT_KEY = "tg_chat_id";

export type Lead = {
  id: string;
  source: "form" | "forwarded" | "email";
  name: string;
  phone: string;
  email: string;
  location: string;
  situation: string;
  when: string;
  contact: string;
  items: string;
  photos: string[];
  draft: string;
  summaryRu: string;
  flagsRu: string;
  status: "pending" | "email_sent" | "whatsapp_sent" | "skipped" | "booked";
  tgMessageId?: number;
  visit?: { start: string; link: string };
  createdAt: string;
  replyTo?: { messageId: string; subject: string };
};

const db = () => supabaseAdmin();

// ---------- settings ----------

export async function getSetting(key: string) {
  const { data } = await db().from("app_settings").select("value").eq("key", key).maybeSingle();
  return (data?.value as string | undefined) ?? null;
}

export async function setSetting(key: string, value: string) {
  const { error } = await db().from("app_settings").upsert({ key, value, updated_at: new Date().toISOString() });
  if (error) throw new Error(error.message);
}

export async function delSetting(key: string) {
  await db().from("app_settings").delete().eq("key", key);
}

export async function chatId() {
  const fromEnv = (process.env.TELEGRAM_CHAT_ID || "").trim();
  return fromEnv || (await getSetting(CHAT_KEY));
}

export async function saveChatId(id: string) {
  await setSetting(CHAT_KEY, id);
}

export async function loadLead(id: string): Promise<Lead | null> {
  const v = await getSetting(PREFIX + id);
  if (!v) return null;
  try {
    return JSON.parse(v) as Lead;
  } catch {
    return null;
  }
}

export async function saveLead(l: Lead) {
  await setSetting(PREFIX + l.id, JSON.stringify(l));
}

async function upcomingVisits() {
  const { data } = await db().from("app_settings").select("value").like("key", `${PREFIX}%`);
  const now = londonNow().iso;
  const out: string[] = [];
  for (const r of data || []) {
    try {
      const l = JSON.parse(r.value) as Lead;
      if (l.visit && l.visit.start >= now) out.push(`${l.visit.start} (${l.location})`);
    } catch {
      /* skip */
    }
  }
  return out.sort();
}

// ---------- time & availability ----------

function londonNow() {
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: TZ,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    weekday: "long",
    hour12: false,
  }).formatToParts(new Date());
  const g = (t: string) => parts.find((p) => p.type === t)?.value || "";
  return {
    iso: `${g("year")}-${g("month")}-${g("day")}T${g("hour")}:${g("minute")}`,
    pretty: `${g("weekday")} ${g("day")}/${g("month")}/${g("year")} ${g("hour")}:${g("minute")}`,
  };
}

/** Artem's visiting windows for the next 14 days, as plain text for the AI. */
function availabilityText() {
  const lines: string[] = [];
  const start = new Date();
  for (let i = 1; i <= 14; i++) {
    const d = new Date(start.getTime() + i * 86400000);
    const wd = new Intl.DateTimeFormat("en-GB", { timeZone: TZ, weekday: "long" }).format(d);
    const label = new Intl.DateTimeFormat("en-GB", { timeZone: TZ, weekday: "long", day: "numeric", month: "long" }).format(d);
    const win =
      wd === "Sunday" ? "any time" : wd === "Saturday" ? "before 9am, or after 4pm" : "after 4pm (around 5pm is ideal)";
    lines.push(`${label}: ${win}`);
  }
  return lines.join("\n");
}

// ---------- AI ----------

async function claude(prompt: string, maxTokens = 2500) {
  const key = (process.env.ANTHROPIC_API_KEY || "").trim();
  if (!key) throw new Error("ANTHROPIC_API_KEY is not set in Vercel.");
  const model = (process.env.LEADS_AI_MODEL || "claude-sonnet-5-5").trim();
  const res = await fetch("https://api.anthropic.com/v1/messages", {
    method: "POST",
    headers: { "x-api-key": key, "anthropic-version": "2023-06-01", "content-type": "application/json" },
    body: JSON.stringify({ model, max_tokens: maxTokens, messages: [{ role: "user", content: prompt }] }),
    cache: "no-store",
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`Claude ${res.status}: ${data?.error?.message || ""}`);
  const text = (Array.isArray(data?.content) ? data.content : [])
    .filter((b: { type?: string }) => b?.type === "text")
    .map((b: { text?: string }) => b.text || "")
    .join("");
  if (!text.includes("{")) throw new Error(`Claude returned no JSON (stop: ${data?.stop_reason || "?"}) ${text.slice(0, 120)}`);
  return text;
}

function parseJson<T>(text: string): T {
  return JSON.parse(text.slice(text.indexOf("{"), text.lastIndexOf("}") + 1)) as T;
}

const RULES = `You are the assistant of Tim (Artem), who runs CharmChase, an antiques & vintage business in Evesham, Worcestershire, UK.
Service: "we buy before your house clearance" — Tim visits, values items and pays on the spot for single pieces or whole lots, no commission (unlike auctions).
Writing rules for the reply to the customer:
- British English, warm, polite, short (WhatsApp-friendly, 60–130 words). Sign off exactly: "Kind regards,\\nTim\\nCharmChase".
- Greet by first name. Thank them for getting in touch. If the situation is a death/probate or moving into care, add one short, kind line (e.g. "I'm sorry for your loss" only for probate).
- If they sent no photos, ask politely for photos of the items (general shots plus close-ups of any maker's marks, labels or signatures). Explain it helps plan the visit.
- If photos were sent, thank them and say Tim will take a look.
- Suggest a visit only in Tim's windows below, offer 2–3 concrete options, and say there's no rush. If the customer is far (outside Worcestershire, Gloucestershire, Warwickshire, Oxfordshire), ask for photos first and do NOT propose dates yet.
- Never promise free collection, a van, removals, clearing rubbish, a price or a valuation figure. Never mention opening hours or the shop being open. Never invent facts.
- Do not mention AI.`;

type Draft = { reply: string; summary_ru: string; flags_ru: string };

export async function draftFor(l: Lead): Promise<Draft> {
  const visits = await upcomingVisits();
  const prompt = `${RULES}

Now (UK): ${londonNow().pretty}
Tim's visiting windows:
${availabilityText()}
Already booked visits (avoid clashes, allow 2h travel either side): ${visits.length ? visits.join("; ") : "none"}

Lead:
Name: ${l.name || "(unknown)"}
Town/postcode: ${l.location || "(unknown)"}
Situation: ${l.situation || "(not given)"}
How soon: ${l.when || "(not given)"}
Prefers contact by: ${l.contact || "(not given)"}
What they have / their message: ${l.items}
Photos sent: ${l.photos.length}

Return JSON only:
{"reply": "<the message to send the customer>",
 "summary_ru": "<1–2 sentences in Russian for Tim: who, where (county, rough drive time from Evesham), what they have>",
 "flags_ru": "<short Russian notes for Tim: e.g. далеко / пианино трудно продать / нет фото / срочно; empty string if nothing>"}`;
  const d = parseJson<Draft>(await claude(prompt));
  return { reply: String(d.reply || "").trim(), summary_ru: String(d.summary_ru || ""), flags_ru: String(d.flags_ru || "") };
}

export async function reviseDraft(l: Lead, instruction: string) {
  const prompt = `${RULES}

Current draft to the customer:
"""
${l.draft}
"""
Tim's instruction (may be in Russian), or a full replacement text:
"""
${instruction}
"""
If it's a full replacement in English, tidy it lightly and keep it. Otherwise apply the instruction to the draft.
Return JSON only: {"reply": "<new message>"}`;
  return String(parseJson<{ reply: string }>(await claude(prompt)).reply || "").trim();
}

/** Turns "пт 18 дек 17:00" / "Saturday 5pm" etc. into a UK local start time. */
export async function parseVisit(text: string) {
  const prompt = `Now in the UK: ${londonNow().pretty}.
Tim wrote when he will visit a customer: "${text}" (may be Russian or English).
Return JSON only: {"start": "YYYY-MM-DDTHH:MM", "minutes": <visit length, default 60>} using UK local time, the nearest future date that matches.
If you cannot tell the date and time, return {"error": "<short Russian explanation>"}`;
  return parseJson<{ start?: string; minutes?: number; error?: string }>(await claude(prompt, 800));
}

/** Customer message forwarded/pasted into the bot → structured lead. */
export async function extractFromMessage(text: string) {
  const prompt = `This is a message from a potential customer of an antiques dealer (forwarded by the dealer). Extract details.
Message:
"""
${text}
"""
Return JSON only: {"name": "", "phone": "", "email": "", "location": "", "situation": "", "when": "", "items": "<what they want to sell, in their words>"}. Use "" when unknown.`;
  return parseJson<Record<string, string>>(await claude(prompt, 1200));
}

// ---------- the card ----------

export function waLink(phone: string, text: string) {
  let n = phone.replace(/[^\d+]/g, "");
  if (n.startsWith("+")) n = n.slice(1);
  else if (n.startsWith("00")) n = n.slice(2);
  else if (n.startsWith("0")) n = "44" + n.slice(1);
  if (n.length < 10) return null;
  return `https://wa.me/${n}?text=${encodeURIComponent(text)}`;
}

const STATUS_RU: Record<Lead["status"], string> = {
  pending: "⏳ ждёт твоего решения",
  email_sent: "✅ ответ отправлен на почту",
  whatsapp_sent: "✅ отправлено в WhatsApp",
  skipped: "❌ пропущено",
  booked: "📅 визит в календаре",
};

export function card(l: Lead): { html: string; buttons: InlineButton[][] } {
  const rows: (string | null)[] = [
    `<b>🏠 Новая заявка${l.source === "forwarded" ? " (переслано)" : l.source === "email" ? " с почты" : " с сайта"}</b>`,
    `<b>${esc(l.name || "Без имени")}</b>${l.location ? " · " + esc(l.location) : ""}`,
    l.phone ? `📞 ${esc(l.phone)}` : null,
    l.email && l.email.includes("@") ? `✉️ ${esc(l.email)}` : null,
    l.situation ? `Ситуация: ${esc(l.situation)}` : null,
    l.when ? `Срок: ${esc(l.when)}` : null,
    l.contact ? `Связь: ${esc(l.contact)}` : null,
    `Что есть: ${esc(l.items.slice(0, 700))}`,
    l.photos.length ? `Фото: ${l.photos.map((p, i) => `<a href="${esc(p)}">${i + 1}</a>`).join(" ")}` : "Фото: нет",
    "",
    l.summaryRu ? `🧭 ${esc(l.summaryRu)}` : null,
    l.flagsRu ? `⚠️ ${esc(l.flagsRu)}` : null,
    "",
    `<b>Ответ клиенту:</b>`,
    `<blockquote>${esc(l.draft)}</blockquote>`,
    l.visit ? `📅 Визит: ${esc(l.visit.start.replace("T", " "))}${l.visit.link ? ` · <a href="${esc(l.visit.link)}">календарь</a>` : ""}` : null,
    `Статус: ${STATUS_RU[l.status]}`,
  ];
  const html = rows.filter((x): x is string => x !== null).join("\n").replace(/\n{3,}/g, "\n\n").trim();

  const buttons: InlineButton[][] = [];
  const wa = l.phone ? waLink(l.phone, l.draft) : null;
  const hasEmail = Boolean(l.email && l.email.includes("@"));
  const pref = (l.contact || "").toLowerCase();
  const wantsWa = Boolean(wa) && (pref.includes("whatsapp") || pref.includes("phone") || !hasEmail);
  const sent = l.status !== "pending";
  if (wantsWa && wa) {
    buttons.push([{ text: sent ? "📱 WhatsApp" : "✅ Отправить в WhatsApp", url: wa }]);
    const alt: InlineButton[] = [{ text: "✔️ Отправил в WA", callback_data: `ws:${l.id}` }];
    if (hasEmail) alt.push({ text: "✉️ Лучше email", callback_data: `em:${l.id}` });
    buttons.push(alt);
  } else if (hasEmail) {
    buttons.push([{ text: sent ? "✉️ Email" : "✅ Отправить на email", callback_data: `em:${l.id}` }]);
    if (wa) buttons.push([{ text: "📱 Лучше WhatsApp", url: wa }, { text: "✔️ Отправил в WA", callback_data: `ws:${l.id}` }]);
  }
  buttons.push([
    { text: "✏️ Изменить", callback_data: `ed:${l.id}` },
    { text: "📅 Визит", callback_data: `vi:${l.id}` },
    { text: "❌ Пропустить", callback_data: `sk:${l.id}` },
  ]);
  return { html, buttons };
}

export async function postCard(l: Lead) {
  const chat = await chatId();
  if (!chat) return;
  const { html, buttons } = card(l);
  if (l.tgMessageId) {
    await editText(chat, l.tgMessageId, html, buttons);
    return;
  }
  // Update 188: if Telegram refuses the card (formatting, a too-long WhatsApp
  // link…), fall back step by step so a lead is never silently lost.
  let m: { message_id: number } | null = null;
  try {
    m = await sendText(chat, html, buttons);
  } catch (e1) {
    console.error("lead card (html) failed", l.id, e1);
    const safeButtons = buttons.map((row) => row.filter((b) => !b.url || b.url.length < 1500)).filter((r) => r.length);
    try {
      m = await sendText(chat, html, safeButtons);
    } catch (e2) {
      console.error("lead card (no long links) failed", l.id, e2);
      const plain = html.replace(/<[^>]+>/g, "").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");
      m = await tg<{ message_id: number }>("sendMessage", {
        chat_id: chat,
        text: plain.slice(0, 4000),
        reply_markup: { inline_keyboard: safeButtons },
      });
    }
  }
  l.tgMessageId = m.message_id;
  await saveLead(l);
}

// ---------- entry points ----------

export async function processNewLead(l: Lead) {
  try {
    const d = await draftFor(l);
    l.draft = d.reply;
    l.summaryRu = d.summary_ru;
    l.flagsRu = d.flags_ru;
  } catch (e) {
    l.draft = l.draft || "(не удалось подготовить ответ — нажми «Изменить» и напиши, что ответить)";
    l.flagsRu = `Ошибка ИИ: ${e instanceof Error ? e.message : e}`;
  }
  await saveLead(l);
  try {
    await postCard(l);
  } catch (e) {
    console.error("lead card failed completely", l.id, e);
    throw e;
  }
}

/** Update 188: rebuild a lead from its Enquiries row (for re-sending a card). */
export function leadFromInquiry(row: { id: string; name: string; email: string; phone: string | null; message: string; created_at: string }): Lead {
  const msg = row.message || "";
  const line = (label: string) => (msg.match(new RegExp(`^${label}:\\s*(.*)$`, "m"))?.[1] || "").trim();
  const photos = (msg.split(/\n\s*Photos:\s*\n/)[1] || "").split("\n").map((x) => x.trim()).filter((x) => x.startsWith("http"));
  const blocks = msg.split(/\n\n/);
  const items = (blocks[1] && !blocks[1].startsWith("Photos:") ? blocks[1] : msg).trim();
  return {
    id: String(row.id),
    source: "form",
    name: row.name || "",
    phone: row.phone || "",
    email: row.email && row.email.includes("@") ? row.email : "",
    location: line("Location"),
    situation: line("Situation"),
    when: line("Needs clearing"),
    contact: line("Best way to contact"),
    items,
    photos,
    draft: "",
    summaryRu: "",
    flagsRu: "",
    status: "pending",
    createdAt: row.created_at,
  };
}

export function emailConfigured() {
  return Boolean(process.env.GMAIL_USER && process.env.GMAIL_APP_PASSWORD);
}

export async function sendLeadEmail(l: Lead) {
  if (!emailConfigured()) throw new Error("GMAIL_USER / GMAIL_APP_PASSWORD не настроены в Vercel.");
  const user = process.env.GMAIL_USER as string;
  const transport = nodemailer.createTransport({
    service: "gmail",
    auth: { user, pass: (process.env.GMAIL_APP_PASSWORD as string).replace(/\s+/g, "") },
  });
  const html = `<div style="font-family:Georgia,serif;font-size:15px;line-height:1.55;color:#332E27">${l.draft
    .split("\n")
    .map((x) => esc(x) || "&nbsp;")
    .join("<br>")}<br><br><span style="color:#8a7f70;font-size:13px">CharmChase · charmchase.co.uk · 07918 527790</span></div>`;
  await transport.sendMail({
    from: `"Tim — CharmChase" <${user}>`,
    to: l.email,
    bcc: user,
    replyTo: user,
    subject: l.replyTo?.subject ? (/^re:/i.test(l.replyTo.subject) ? l.replyTo.subject : `Re: ${l.replyTo.subject}`) : "Your enquiry — CharmChase",
    ...(l.replyTo?.messageId ? { inReplyTo: l.replyTo.messageId, references: [l.replyTo.messageId] } : {}),
    text: `${l.draft}\n\nCharmChase · charmchase.co.uk · 07918 527790`,
    html,
  });
}
