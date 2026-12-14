import "server-only";

// Update 182: Telegram bot that sends Artem a card for every new lead with the
// drafted reply and buttons. Env (Vercel): TELEGRAM_BOT_TOKEN,
// TELEGRAM_WEBHOOK_SECRET. The chat id is saved automatically the first time
// Artem presses Start in the bot (see app/api/telegram/webhook).

export type InlineButton = { text: string; callback_data?: string; url?: string };

function token() {
  return (process.env.TELEGRAM_BOT_TOKEN || "").trim();
}

export function telegramConfigured() {
  return Boolean(token());
}

export async function tg<T = unknown>(method: string, body: Record<string, unknown>): Promise<T> {
  const res = await fetch(`https://api.telegram.org/bot${token()}/${method}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
    cache: "no-store",
  });
  const data = await res.json().catch(() => ({}));
  if (!data.ok) throw new Error(`Telegram ${method}: ${data.description || res.status}`);
  return data.result as T;
}

export function esc(s: string) {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

export async function sendText(chatId: string | number, html: string, buttons?: InlineButton[][], extra: Record<string, unknown> = {}) {
  return tg<{ message_id: number }>("sendMessage", {
    chat_id: chatId,
    text: html.slice(0, 4000),
    parse_mode: "HTML",
    disable_web_page_preview: true,
    ...(buttons ? { reply_markup: { inline_keyboard: buttons } } : {}),
    ...extra,
  });
}

export async function editText(chatId: string | number, messageId: number, html: string, buttons?: InlineButton[][]) {
  return tg("editMessageText", {
    chat_id: chatId,
    message_id: messageId,
    text: html.slice(0, 4000),
    parse_mode: "HTML",
    disable_web_page_preview: true,
    reply_markup: { inline_keyboard: buttons || [] },
  }).catch((e) => {
    // "message is not modified" is harmless
    if (!String(e).includes("not modified")) throw e;
  });
}

export async function answerCallback(id: string, text?: string) {
  return tg("answerCallbackQuery", { callback_query_id: id, ...(text ? { text } : {}) }).catch(() => {});
}

export async function askReply(chatId: string | number, html: string, placeholder: string) {
  return sendText(chatId, html, undefined, {
    reply_markup: { force_reply: true, input_field_placeholder: placeholder.slice(0, 64) },
  });
}
