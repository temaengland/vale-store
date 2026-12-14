import { NextRequest, NextResponse } from "next/server";
import { supabaseAdmin } from "@/lib/supabaseAdmin";
import { answerCallback, askReply, esc, sendText } from "@/lib/telegram";
import { createVisitEvent, gcalConnected, googleTemplateLink } from "@/lib/gcal";
import {
  chatId,
  delSetting,
  extractFromMessage,
  getSetting,
  loadLead,
  parseVisit,
  postCard,
  processNewLead,
  reviseDraft,
  saveChatId,
  saveLead,
  sendLeadEmail,
  setSetting,
  type Lead,
} from "@/lib/leadAgent";

// Update 182: Telegram bot webhook (lead assistant). Telegram calls this for
// every message / button press in the bot. Only Artem's chat is obeyed.
export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

type TgMessage = {
  message_id: number;
  chat: { id: number };
  text?: string;
  caption?: string;
  reply_to_message?: { message_id: number };
  forward_origin?: unknown;
};

const ok = () => NextResponse.json({ ok: true });
const PENDING = "tgp:";

export async function POST(req: NextRequest) {
  const secret = (process.env.TELEGRAM_WEBHOOK_SECRET || "").trim();
  if (!secret || req.headers.get("x-telegram-bot-api-secret-token") !== secret) {
    return NextResponse.json({ error: "forbidden" }, { status: 403 });
  }
  const update = await req.json().catch(() => ({}));
  try {
    if (update.callback_query) await onButton(update.callback_query);
    else if (update.message) await onMessage(update.message as TgMessage);
  } catch (e) {
    const chat = await chatId().catch(() => null);
    if (chat) await sendText(chat, `⚠️ Ошибка: ${esc(e instanceof Error ? e.message : String(e))}`).catch(() => {});
  }
  return ok();
}

async function onMessage(m: TgMessage) {
  const from = String(m.chat.id);
  const mine = await chatId();
  const text = (m.text || m.caption || "").trim();

  if (text.startsWith("/start")) {
    if (!mine) {
      await saveChatId(from);
      await sendText(
        from,
        "✅ Бот подключён к CharmChase.\n\nСюда будут приходить новые заявки с сайта с готовым ответом и кнопками.\n\nЕсли клиент написал в WhatsApp — просто перешли или вставь сюда его сообщение (с номером телефона), и я подготовлю ответ."
      );
    } else if (mine === from) {
      await sendText(from, "Бот уже подключён ✅");
    }
    return;
  }
  if (!mine || mine !== from || !text) return;

  // Reply to an "edit" / "visit" prompt
  if (m.reply_to_message) {
    const key = PENDING + m.reply_to_message.message_id;
    const raw = await getSetting(key);
    if (raw) {
      const p = JSON.parse(raw) as { type: "edit" | "visit"; leadId: string };
      const lead = await loadLead(p.leadId);
      if (!lead) return;
      if (p.type === "edit") {
        lead.draft = await reviseDraft(lead, text);
        lead.status = "pending";
        await saveLead(lead);
        await postCard(lead);
        await sendText(from, "✏️ Ответ обновлён — смотри карточку выше.");
      } else {
        const v = await parseVisit(text);
        if (!v.start) {
          await sendText(from, `Не понял дату: ${esc(v.error || "")}. Нажми «Записать визит» ещё раз.`);
          return;
        }
        const ev = {
          start: v.start,
          minutes: v.minutes || 60,
          title: `Визит: ${lead.name || "клиент"} — ${lead.location}`,
          location: lead.location,
          description: [
            `Phone: ${lead.phone}`,
            lead.email && lead.email.includes("@") ? `Email: ${lead.email}` : "",
            lead.situation ? `Situation: ${lead.situation}` : "",
            `Items: ${lead.items}`,
            lead.photos.length ? `Photos:\n${lead.photos.join("\n")}` : "",
          ]
            .filter(Boolean)
            .join("\n"),
        };
        // Calendar connected → add automatically; otherwise a one-tap "add to Google Calendar" button.
        const auto = await gcalConnected().catch(() => false);
        const created = auto ? await createVisitEvent(ev) : null;
        lead.visit = { start: v.start, link: created?.link || "" };
        lead.status = "booked";
        await saveLead(lead);
        await postCard(lead);
        if (created) {
          await sendText(from, `📅 Записал в календарь: ${esc(v.start.replace("T", " "))}`);
        } else {
          await sendText(from, `📅 Визит: <b>${esc(v.start.replace("T", " "))}</b>\nНажми кнопку — событие откроется в Google Календаре, останется нажать «Сохранить».`, [
            [{ text: "➕ В Google Календарь", url: googleTemplateLink(ev) }],
          ]);
        }
      }
      await delSetting(key);
      return;
    }
  }

  // Anything else = a customer message pasted/forwarded from WhatsApp etc.
  const x = await extractFromMessage(text);
  const lead: Lead = {
    id: "",
    source: "forwarded",
    name: x.name || "",
    phone: x.phone || "",
    email: x.email || "",
    location: x.location || "",
    situation: x.situation || "",
    when: x.when || "",
    contact: "WhatsApp",
    items: x.items || text,
    photos: [],
    draft: "",
    summaryRu: "",
    flagsRu: x.phone ? "" : "в сообщении нет номера телефона — кнопки WhatsApp не будет, ответь клиенту в том же чате",
    status: "pending",
    createdAt: new Date().toISOString(),
  };
  const { data, error } = await supabaseAdmin()
    .from("inquiries")
    .insert([
      {
        name: lead.name || "WhatsApp lead",
        email: lead.email || "(no email given)",
        phone: lead.phone,
        message: `FORWARDED LEAD\n\n${text}`,
        product_slug: "before-clearance",
        product_name: "House clearance lead (forwarded)",
      },
    ])
    .select("id")
    .single();
  if (error) throw new Error(error.message);
  lead.id = String(data.id);
  await processNewLead(lead);
}

async function onButton(q: { id: string; data?: string; message?: { chat: { id: number } } }) {
  const mine = await chatId();
  const from = String(q.message?.chat.id || "");
  if (!mine || mine !== from) return answerCallback(q.id);
  const [act, id] = String(q.data || "").split(":");
  const lead = id ? await loadLead(id) : null;
  if (!lead) return answerCallback(q.id, "Заявка не найдена");

  if (act === "em") {
    if (lead.status === "email_sent") return answerCallback(q.id, "Уже отправлено");
    await sendLeadEmail(lead);
    lead.status = "email_sent";
    await saveLead(lead);
    await postCard(lead);
    await markInquiry(lead.id, "contacted");
    return answerCallback(q.id, "Письмо отправлено ✅");
  }
  if (act === "ws") {
    lead.status = "whatsapp_sent";
    await saveLead(lead);
    await postCard(lead);
    await markInquiry(lead.id, "contacted");
    return answerCallback(q.id, "Отмечено ✅");
  }
  if (act === "sk") {
    lead.status = "skipped";
    await saveLead(lead);
    await postCard(lead);
    await markInquiry(lead.id, "lost");
    return answerCallback(q.id, "Пропущено");
  }
  if (act === "ed" || act === "vi") {
    await answerCallback(q.id);
    const m =
      act === "ed"
        ? await askReply(
            from,
            `✏️ <b>${esc(lead.name || "Клиент")}</b>: ответь на это сообщение — напиши, что поменять (можно по-русски), или вставь свой текст целиком.`,
            "Например: добавь, что можем в субботу утром"
          )
        : await askReply(
            from,
            `📅 <b>${esc(lead.name || "Клиент")}</b>: ответь на это сообщение — когда визит?`,
            "Например: пт 18 дек 17:00"
          );
    await setSetting(PENDING + m.message_id, JSON.stringify({ type: act === "ed" ? "edit" : "visit", leadId: lead.id }));
    return;
  }
  return answerCallback(q.id);
}

async function markInquiry(id: string, status: string) {
  await supabaseAdmin().from("inquiries").update({ status }).eq("id", id);
}
