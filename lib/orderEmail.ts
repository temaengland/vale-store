import "server-only";
import nodemailer from "nodemailer";

// Update 181: "Thank you for your purchase" email sent to the buyer right after
// a successful payment on the site (called from the Stripe webhook). Sent from
// charmchaseuk@gmail.com through Gmail with an app password, with a copy to
// the shop. If GMAIL_USER / GMAIL_APP_PASSWORD are not set, nothing is sent.

export type OrderEmailItem = { name: string; price: number; image?: string | null };

export type OrderEmailData = {
  to: string;
  customerName: string | null;
  orderRef: string;
  paidAt: Date;
  items: OrderEmailItem[];
  shippingAmount: number; // pence
  shippingName: string;
  total: number; // pence
  address: {
    name?: string | null;
    line1?: string | null;
    line2?: string | null;
    city?: string | null;
    postcode?: string | null;
    country?: string | null;
  } | null;
  deliveryNotes: string | null;
  manualDelivery: boolean;
  trackingNumber?: string | null;
  paymentRef: string;
};

const SITE = "https://www.charmchase.co.uk";
const PHONE = "07918 527790";
const SHOP_EMAIL = "charmchaseuk@gmail.com";
const INK = "#332E27";
const BRASS = "#AD8A4E";

function esc(s: string) {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}
function gbp(pence: number) {
  return "£" + (pence / 100).toLocaleString("en-GB", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}
function longDate(d: Date) {
  return d.toLocaleDateString("en-GB", { day: "numeric", month: "long", year: "numeric", timeZone: "Europe/London" });
}
function shortDateTime(d: Date) {
  return d.toLocaleString("en-GB", { day: "numeric", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit", timeZone: "Europe/London" });
}
function firstName(full: string | null) {
  const n = (full || "").trim().split(/\s+/)[0];
  return n ? n.charAt(0).toUpperCase() + n.slice(1) : "";
}

export function buildOrderEmail(d: OrderEmailData) {
  const hello = firstName(d.customerName) ? `Dear ${esc(firstName(d.customerName))},` : "Hello,";
  const one = d.items.length === 1;
  const subtotal = d.items.reduce((s, i) => s + i.price, 0);
  const delivery = d.shippingAmount > 0 ? gbp(d.shippingAmount) : "FREE";
  const addr = d.address
    ? [d.address.name, d.address.line1, d.address.line2, d.address.city, d.address.postcode, d.address.country && d.address.country !== "GB" ? d.address.country : null]
        .filter(Boolean)
        .map((x) => esc(String(x)))
        .join("<br>")
    : "";

  const next: string[] = [];
  if (d.manualDelivery) {
    next.push("We'll be in touch shortly to arrange a delivery day and time that suits you.");
  } else {
    next.push(`We'll pack your order with care and send it by ${esc(d.shippingName || "tracked delivery")}.`);
    next.push(
      d.trackingNumber
        ? `Your tracking number is <b>${esc(d.trackingNumber)}</b>.`
        : "You'll receive your tracking details as soon as it's on its way."
    );
  }
  if (d.deliveryNotes) next.push(`We've noted your delivery instructions: “${esc(d.deliveryNotes)}”.`);
  next.push(`You can return your item within 14 days of delivery — see our <a href="${SITE}/returns" style="color:${BRASS}">Returns policy</a>.`);

  const sans = "Arial,Helvetica,sans-serif";
  const serif = "Georgia,'Times New Roman',serif";

  const itemRows = d.items
    .map(
      (i) => `<tr>
  ${
    i.image
      ? `<td width="96" valign="top" style="padding:16px 16px 16px 0"><img src="${esc(i.image)}" width="96" height="96" alt="" style="display:block;width:96px;height:96px;object-fit:cover;border-radius:4px;border:0"></td>`
      : ""
  }
  <td valign="top" style="padding:16px 0;font-family:${serif};font-size:16px;line-height:1.35;color:${INK}">${esc(i.name)}<div style="font-family:${sans};font-size:12px;color:#6E6C67;margin-top:6px">Quantity: 1</div></td>
  <td valign="top" align="right" style="padding:16px 0 16px 12px;font-family:${serif};font-size:16px;color:${INK};white-space:nowrap">${gbp(i.price)}</td>
</tr>`
    )
    .join("");

  const html = `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head>
<body style="margin:0;padding:0;background:#EFECE6">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#EFECE6"><tr><td align="center" style="padding:24px 8px">
<table role="presentation" width="600" cellpadding="0" cellspacing="0" style="max-width:600px;width:100%;background:#FFFDF9;border:1px solid #D9CFBF"><tr><td style="padding:14px">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="border:1px solid ${BRASS}"><tr><td style="padding:32px 32px 28px">

<div style="text-align:center;font-family:${serif};font-size:30px;letter-spacing:1px;color:${INK}">CharmChase</div>
<div style="text-align:center;font-family:${serif};font-size:9px;letter-spacing:3px;color:${BRASS};margin-top:4px;border-top:1px solid ${BRASS};display:inline-block;padding-top:5px;width:100%">CURATED ANTIQUES &amp; VINTAGE</div>

<h1 style="font-family:${serif};font-weight:normal;text-align:center;font-size:24px;color:${INK};margin:28px 0 6px">Thank you for your purchase</h1>
<p style="text-align:center;font-family:${sans};font-size:13px;color:#6E6C67;margin:0">Your payment has been received</p>
<p style="text-align:center;font-family:${sans};font-size:12px;letter-spacing:1.5px;color:${BRASS};margin:14px 0 24px">ORDER ${esc(d.orderRef)} &nbsp;·&nbsp; ${esc(longDate(d.paidAt).toUpperCase())}</p>

<p style="font-family:${sans};font-size:14px;line-height:1.6;color:#3d3830;margin:0 0 12px">${hello}</p>
<p style="font-family:${sans};font-size:14px;line-height:1.6;color:#3d3830;margin:0">Thank you for choosing CharmChase. Your payment has been received and your ${one ? "item is" : "items are"} now reserved for you. We'll prepare ${one ? "it" : "them"} with care for delivery.</p>

<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="border-top:1px solid #E1DDD7;border-bottom:1px solid #E1DDD7;margin-top:20px">${itemRows}</table>

<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="font-family:${sans};font-size:14px;color:${INK};margin-top:6px">
<tr><td style="padding:6px 0">${one ? "Item" : "Items"}</td><td align="right" style="padding:6px 0">${gbp(subtotal)}</td></tr>
<tr><td style="padding:6px 0 10px;border-bottom:1px solid ${BRASS}">Delivery — ${esc(d.shippingName || "standard")}</td><td align="right" style="padding:6px 0 10px;border-bottom:1px solid ${BRASS}">${delivery}</td></tr>
<tr><td style="padding:10px 0 0;font-family:${serif};font-size:18px">Total paid</td><td align="right" style="padding:10px 0 0;font-family:${serif};font-size:18px">${gbp(d.total)}</td></tr>
</table>

<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin-top:24px"><tr>
<td width="50%" valign="top" style="background:#F5F3EE;padding:14px 16px;font-family:${sans};font-size:13px;line-height:1.55;color:${INK}"><div style="font-family:${serif};font-size:12px;letter-spacing:1.5px;color:${BRASS};margin-bottom:6px">DELIVERY ADDRESS</div>${addr || "—"}</td>
<td width="12" style="background:#FFFDF9"></td>
<td width="50%" valign="top" style="background:#F5F3EE;padding:14px 16px;font-family:${sans};font-size:13px;line-height:1.55;color:${INK}"><div style="font-family:${serif};font-size:12px;letter-spacing:1.5px;color:${BRASS};margin-bottom:6px">PAYMENT</div>Paid online, ${esc(shortDateTime(d.paidAt))}<br>Amount: ${gbp(d.total)}<br>Ref: ${esc(d.paymentRef)}</td>
</tr></table>

<div style="font-family:${serif};font-size:16px;color:${INK};margin:24px 0 8px">What happens next</div>
<ul style="margin:0;padding-left:20px">${next.map((n) => `<li style="font-family:${sans};font-size:13px;line-height:1.6;color:#3d3830">${n}</li>`).join("")}</ul>

<p style="font-family:${sans};font-size:14px;line-height:1.6;color:#3d3830;margin:20px 0 0">If you have any questions about your order, simply reply to this email or call us on ${PHONE}.</p>
<p style="font-family:${serif};font-size:15px;color:${INK};margin:24px 0 0">With warm regards,<br>Tim<br><span style="font-family:${sans};font-size:12px;color:#6E6C67">CharmChase</span></p>

<div style="text-align:center;border-top:1px solid #E1DDD7;margin-top:28px;padding-top:16px;font-family:${sans};font-size:12px;color:#6E6C67;line-height:1.7"><a href="${SITE}" style="color:${BRASS};text-decoration:none">www.charmchase.co.uk</a> &nbsp;·&nbsp; ${SHOP_EMAIL} &nbsp;·&nbsp; ${PHONE}<br>CharmChase Antiques, Evesham, Worcestershire</div>

</td></tr></table></td></tr></table></td></tr></table></body></html>`;

  const text = [
    `${hello.replace(/&amp;/g, "&")}`,
    "",
    "Thank you for your purchase from CharmChase — your payment has been received.",
    `Order ${d.orderRef}, ${longDate(d.paidAt)}`,
    "",
    ...d.items.map((i) => `${i.name} — ${gbp(i.price)}`),
    `Delivery (${d.shippingName || "standard"}): ${delivery}`,
    `Total paid: ${gbp(d.total)}`,
    "",
    d.manualDelivery
      ? "We'll be in touch shortly to arrange a delivery day and time that suits you."
      : "We'll send your tracking details as soon as your order is on its way.",
    "",
    `Questions? Reply to this email or call ${PHONE}.`,
    "",
    "With warm regards,",
    "Tim — CharmChase",
    SITE,
  ].join("\n");

  return { subject: `Thank you for your purchase — CharmChase order ${d.orderRef}`, html, text };
}

export function orderEmailConfigured() {
  return Boolean(process.env.GMAIL_USER && process.env.GMAIL_APP_PASSWORD);
}

export async function sendOrderEmail(d: OrderEmailData) {
  if (!orderEmailConfigured()) return { sent: false, reason: "not configured" };
  const user = process.env.GMAIL_USER as string;
  const transport = nodemailer.createTransport({
    service: "gmail",
    auth: { user, pass: (process.env.GMAIL_APP_PASSWORD as string).replace(/\s+/g, "") },
  });
  const { subject, html, text } = buildOrderEmail(d);
  await transport.sendMail({
    from: `"CharmChase" <${user}>`,
    to: d.to,
    bcc: user,
    replyTo: user,
    subject,
    html,
    text,
  });
  return { sent: true };
}
