import "server-only";
import Stripe from "stripe";
import { stripe } from "@/lib/stripe";
import { supabaseAdmin } from "@/lib/supabaseAdmin";
import {
  createShipment,
  shippingNameToServiceCode,
  needsManualDelivery,
  serviceLabel,
  CLICKDROP_ORDERS_URL,
  type PackageFormat,
} from "@/lib/royalMail";
import { parcelSize, type ShipItem } from "@/lib/shipping";
import { esc, sendText, telegramConfigured } from "@/lib/telegram";
import { chatId, getSetting, setSetting } from "@/lib/leadAgent";

// Update 189: send a paid site order to Royal Mail Click & Drop and tell Artem
// in Telegram. Used by the Stripe webhook and by the admin retry endpoint
// /api/admin/orders/royal-mail?session=<stripe session id>.
// Done orders are remembered in app_settings "clickdrop:<session id>" so the
// same order is never created twice in Click & Drop (unless force).

const SITE = "https://www.charmchase.co.uk";
const DONE_PREFIX = "clickdrop:";

export type LabelOutcome =
  | { status: "created"; orderIdentifier: number; serviceCode: string | null; trackingNumber: string; note?: string }
  | { status: "skipped"; reason: string }
  | { status: "error"; error: string };

export function orderRefFor(s: Stripe.Checkout.Session) {
  const pi = typeof s.payment_intent === "string" ? s.payment_intent : s.payment_intent?.id ?? s.id;
  return "CC-" + pi.replace(/^pi_/, "").slice(0, 6).toUpperCase();
}

async function notify(html: string, buttons?: { text: string; url: string }[][]) {
  if (!telegramConfigured()) return;
  try {
    const chat = await chatId();
    if (chat) await sendText(chat, html, buttons);
  } catch (e) {
    console.error("Telegram order notification failed:", e);
  }
}

const money = (pence: number) => "£" + (pence / 100).toFixed(2).replace(/\.00$/, "");

export async function sendOrderToClickDrop(
  sessionId: string,
  opts: { force?: boolean; notifyTelegram?: boolean } = {}
): Promise<LabelOutcome> {
  const notifyOn = opts.notifyTelegram !== false;
  const doneKey = DONE_PREFIX + sessionId;
  let ref = sessionId.slice(-8);
  let itemsLine = "";

  try {
    if (!opts.force) {
      const done = await getSetting(doneKey);
      if (done) return { status: "skipped", reason: `already sent to Click & Drop (order ${done})` };
    }

    const s = await stripe().checkout.sessions.retrieve(sessionId, {
      expand: ["line_items", "line_items.data.price.product"],
    });
    ref = orderRefFor(s);
    const lineItems = s.line_items?.data ?? [];
    itemsLine = lineItems.map((li) => `• ${esc(li.description ?? "Item")} — ${money(li.amount_total ?? 0)}`).join("\n");

    const shippingName = s.shipping_cost?.shipping_rate
      ? (await stripe().shippingRates.retrieve(s.shipping_cost.shipping_rate as string)).display_name ?? ""
      : "";
    const ship = s.collected_information?.shipping_details;
    const buyer = esc(s.customer_details?.name ?? ship?.name ?? "—");

    if (needsManualDelivery(shippingName)) {
      if (notifyOn) {
        await notify(
          `🛒 <b>Новый заказ ${ref}</b> — ${money(s.amount_total ?? 0)}\n${itemsLine}\n\n🚚 ${esc(shippingName)}\nПокупатель: ${buyer}${
            s.customer_details?.phone ? `, ${esc(s.customer_details.phone)}` : ""
          }\nЭтикетка Royal Mail не нужна — свяжись с покупателем по доставке.`
        );
      }
      return { status: "skipped", reason: "manual delivery — no Royal Mail label" };
    }
    if (!ship?.address) return { status: "skipped", reason: "no shipping address on the order" };
    if (!process.env.ROYAL_MAIL_API_KEY) throw new Error("ROYAL_MAIL_API_KEY is not set in Vercel.");

    // Weight and parcel size from the products (500 g per item if no weight entered).
    const slugs = lineItems
      .map((li) => {
        const p = li.price?.product;
        return typeof p === "object" && p && "metadata" in p ? (p as Stripe.Product).metadata?.slug : undefined;
      })
      .filter((x): x is string => Boolean(x));
    const { data: prods } = slugs.length
      ? await supabaseAdmin()
          .from("products")
          .select("slug, price, category, weight_grams, length_cm, width_cm, height_cm")
          .in("slug", slugs)
      : { data: [] as ShipItem[] };
    const list = (prods ?? []) as (ShipItem & { slug: string })[];
    const weight = list.length
      ? list.reduce((sum, p) => sum + (p.weight_grams || 500), 0)
      : Math.max(1, lineItems.length) * 500;
    const sizes = list.map(parcelSize);
    const packageFormat: PackageFormat =
      sizes.includes("large") ? "parcel" : sizes.includes("medium") || weight > 2000 ? "mediumParcel" : "smallParcel";

    const subtotal = lineItems.reduce((sum, li) => sum + (li.amount_total ?? 0), 0);
    const shippingCharged = s.shipping_cost?.amount_total ?? 0;
    const serviceCode = shippingNameToServiceCode(shippingName);

    const result = await createShipment({
      recipientName: ship.name ?? s.customer_details?.name ?? "Customer",
      addressLine1: ship.address.line1 ?? "",
      addressLine2: ship.address.line2 ?? undefined,
      city: ship.address.city ?? "",
      county: ship.address.state ?? undefined,
      postcode: ship.address.postal_code ?? "",
      countryCode: ship.address.country ?? "GB",
      phone: s.customer_details?.phone ?? undefined,
      email: s.customer_details?.email ?? undefined,
      weightGrams: weight,
      packageFormat,
      serviceCode,
      orderReference: ref,
      items: lineItems.map((li) => ({ name: li.description ?? "Item", price: li.amount_total ?? 0 })),
      subtotal,
      shippingCharged,
      total: s.amount_total ?? subtotal + shippingCharged,
      notes: s.custom_fields?.find((f) => f.key === "delivery_notes")?.text?.value ?? undefined,
    });

    await setSetting(doneKey, String(result.orderIdentifier));
    await supabaseAdmin()
      .from("orders")
      .update({ tracking_number: result.trackingNumber || null, label_url: CLICKDROP_ORDERS_URL })
      .eq("stripe_session_id", sessionId);

    if (notifyOn) {
      const fmt = packageFormat === "smallParcel" ? "Small parcel" : packageFormat === "mediumParcel" ? "Medium parcel" : "Parcel";
      await notify(
        `📦 <b>Новый заказ ${ref}</b> — ${money(s.amount_total ?? 0)}\n${itemsLine}\n\n` +
          `Отправлен в Click &amp; Drop: заказ <b>#${result.orderIdentifier}</b>\n` +
          `Кому: ${buyer}, ${esc(ship.address.postal_code ?? "")}\n` +
          `Служба: ${esc(serviceLabel(result.serviceCode))}${result.serviceCode ? "" : " — выбери в Click &amp; Drop"}\n` +
          `Вес: ${weight} г · ${fmt} — проверь перед оплатой\n\n` +
          `Дальше: Click &amp; Drop → заказ #${result.orderIdentifier} → оплатить → QR-код (Labels to Go).`,
        [[{ text: "Открыть Click & Drop", url: CLICKDROP_ORDERS_URL }]]
      );
    }
    return { status: "created", ...result };
  } catch (e) {
    const error = e instanceof Error ? e.message : String(e);
    console.error("Royal Mail Click & Drop order failed:", error);
    if (notifyOn) {
      await notify(
        `⚠️ <b>Заказ ${ref}</b> не ушёл в Click &amp; Drop\n${itemsLine}\n\nОшибка: <code>${esc(error.slice(0, 600))}</code>\n\n` +
          `Повторить: открой ссылку ниже (нужен вход в админку) или создай заказ в Click &amp; Drop вручную.`,
        [[{ text: "🔁 Повторить", url: `${SITE}/api/admin/orders/royal-mail?session=${encodeURIComponent(sessionId)}` }]]
      );
    }
    return { status: "error", error };
  }
}
