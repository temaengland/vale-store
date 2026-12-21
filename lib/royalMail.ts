// Royal Mail Click & Drop API integration.
// Docs: https://api.parcel.royalmail.com (swagger: /doc/v1/click-and-drop-api-v1.yaml)
// API key is stored in ROYAL_MAIL_API_KEY environment variable
// (Click & Drop → Settings → Integrations → "CharmChase Website – Click & Drop API").
//
// Update 189: rewritten to the real Click & Drop request format
// ({ items: [ { recipient: { address: {...} }, orderDate, subtotal, ... } ] }).
// The old format was rejected, so no site order ever reached Click & Drop.
// Without an OBA (business credit) account Click & Drop can't return a label
// through the API — the order arrives in Click & Drop with the service
// pre-selected, and postage is paid there (then QR / print as usual).

const CLICKDROP_API = "https://api.parcel.royalmail.com/api/v1";
export const CLICKDROP_ORDERS_URL = "https://business.parcel.royalmail.com/orders/";

export type PackageFormat = "letter" | "largeLetter" | "smallParcel" | "mediumParcel" | "parcel";

export type RoyalMailShipmentInput = {
  recipientName: string;
  addressLine1: string;
  addressLine2?: string;
  city: string;
  county?: string;
  postcode: string;
  countryCode: string; // GB, US, etc.
  phone?: string;
  email?: string;
  weightGrams: number;
  packageFormat: PackageFormat;
  serviceCode: string; // Click & Drop code, e.g. "SD1OLP", "TOLP48"
  orderReference: string; // our order ref, e.g. CC-ABC123 (max 40)
  items: { name: string; price: number }[]; // price in pence
  subtotal: number; // pence
  shippingCharged: number; // pence
  total: number; // pence
  notes?: string;
};

export type RoyalMailShipmentResult = {
  orderIdentifier: number;
  trackingNumber: string;
  serviceCode: string | null; // null = service could not be set, choose in Click & Drop
  note?: string;
};

function apiKey() {
  const key = (process.env.ROYAL_MAIL_API_KEY || "").trim();
  if (!key) throw new Error("ROYAL_MAIL_API_KEY is not set.");
  return key;
}

const pounds = (pence: number) => Math.round(pence) / 100;
const cut = (s: string | undefined | null, n: number) => (s ?? "").trim().slice(0, n);

type ApiError = { errorCode?: number; errorMessage?: string; fields?: { fieldName?: string; value?: string }[] };
type CreateOrdersResponse = {
  successCount?: number;
  errorsCount?: number;
  createdOrders?: { orderIdentifier: number; orderReference?: string; trackingNumber?: string }[];
  failedOrders?: { errors?: ApiError[] }[];
};

function buildOrder(input: RoyalMailShipmentInput, withService: boolean) {
  const weight = Math.min(30000, Math.max(1, Math.round(input.weightGrams || 500)));
  const perItem = Math.max(1, Math.round(weight / Math.max(1, input.items.length)));
  return {
    orderReference: cut(input.orderReference, 40),
    recipient: {
      address: {
        fullName: cut(input.recipientName, 210) || "Customer",
        addressLine1: cut(input.addressLine1, 100),
        addressLine2: cut(input.addressLine2, 100) || undefined,
        city: cut(input.city, 100),
        county: cut(input.county, 100) || undefined,
        postcode: cut(input.postcode, 20),
        countryCode: cut(input.countryCode || "GB", 3),
      },
      phoneNumber: cut(input.phone, 25) || undefined,
      emailAddress: cut(input.email, 254) || undefined,
    },
    orderDate: new Date().toISOString(),
    subtotal: pounds(input.subtotal),
    shippingCostCharged: pounds(input.shippingCharged),
    total: pounds(input.total),
    currencyCode: "GBP",
    specialInstructions: cut(input.notes, 500) || undefined,
    packages: [
      {
        weightInGrams: weight,
        packageFormatIdentifier: input.packageFormat,
        contents: input.items.map((it) => ({
          name: cut(it.name, 800),
          quantity: 1,
          unitValue: pounds(it.price),
          unitWeightInGrams: perItem,
        })),
      },
    ],
    postageDetails: {
      sendNotificationsTo: "recipient",
      receiveEmailNotification: Boolean(input.email),
      receiveSmsNotification: Boolean(input.phone),
      ...(withService && input.serviceCode ? { serviceCode: input.serviceCode } : {}),
    },
    tags: [{ key: "Source", value: "charmchase.co.uk" }],
  };
}

function errorText(errs: ApiError[] | undefined) {
  return (errs || [])
    .map((e) =>
      [e.errorMessage, (e.fields || []).map((f) => f.fieldName).filter(Boolean).join(", ")].filter(Boolean).join(" — ")
    )
    .filter(Boolean)
    .join("; ");
}

async function postOrder(input: RoyalMailShipmentInput, withService: boolean) {
  const res = await fetch(`${CLICKDROP_API}/orders`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: apiKey() },
    body: JSON.stringify({ items: [buildOrder(input, withService)] }),
    cache: "no-store",
  });
  const text = await res.text().catch(() => "");
  if (res.status === 401 || res.status === 403) {
    throw new Error(`Click & Drop rejected the API key (${res.status}). Check ROYAL_MAIL_API_KEY in Vercel.`);
  }
  let data: CreateOrdersResponse | ApiError[] | null = null;
  try {
    data = JSON.parse(text);
  } catch {
    /* not JSON */
  }
  if (data && !Array.isArray(data)) {
    const created = data.createdOrders?.[0];
    if (created?.orderIdentifier) return { created, error: null as string | null };
  }
  const errs = Array.isArray(data) ? data : data?.failedOrders?.[0]?.errors;
  const msg = errorText(errs) || `HTTP ${res.status} ${text.slice(0, 300)}`;
  return { created: null, error: msg };
}

export async function createShipment(input: RoyalMailShipmentInput): Promise<RoyalMailShipmentResult> {
  const first = await postOrder(input, true);
  if (first.created) {
    return {
      orderIdentifier: first.created.orderIdentifier,
      trackingNumber: first.created.trackingNumber ?? "",
      serviceCode: input.serviceCode || null,
    };
  }
  // The service may not be enabled on the account — create the order anyway,
  // the service is then picked in Click & Drop.
  if (input.serviceCode) {
    const second = await postOrder(input, false);
    if (second.created) {
      return {
        orderIdentifier: second.created.orderIdentifier,
        trackingNumber: second.created.trackingNumber ?? "",
        serviceCode: null,
        note: `Service ${input.serviceCode} not accepted (${first.error}).`,
      };
    }
    throw new Error(`Click & Drop: ${second.error || first.error}`);
  }
  throw new Error(`Click & Drop: ${first.error}`);
}

/** Checks that the API key works. 401/403 → bad key; anything else → key accepted. */
export async function checkConnection(orderIdentifier = "1"): Promise<{ ok: boolean; status: number; body: string }> {
  const res = await fetch(`${CLICKDROP_API}/orders/${encodeURIComponent(orderIdentifier)}`, {
    headers: { Authorization: apiKey() },
    cache: "no-store",
  });
  const body = (await res.text().catch(() => "")).slice(0, 1500);
  return { ok: res.status !== 401 && res.status !== 403, status: res.status, body };
}

// Map our Stripe shipping_rate display_name to a Click & Drop service code
// (online-price codes — e.g. Click & Drop order 1001 was SD1OLP).
export function shippingNameToServiceCode(displayName: string): string {
  const n = displayName.toLowerCase();
  // Update 130: Special Delivery compensation level follows the order value.
  if (n.includes("special delivery")) {
    if (n.includes("£2,500")) return "SD3OLP";
    if (n.includes("£1,000")) return "SD2OLP";
    return "SD1OLP";
  }
  if (n.includes("tracked 24")) return "TOLP24";
  return "TOLP48"; // Royal Mail Tracked 48
}

export function serviceLabel(code: string | null): string {
  switch (code) {
    case "SD1OLP": return "Special Delivery by 1pm (£750)";
    case "SD2OLP": return "Special Delivery by 1pm (£1,000)";
    case "SD3OLP": return "Special Delivery by 1pm (£2,500)";
    case "TOLP24": return "Tracked 24";
    case "TOLP48": return "Tracked 48";
    default: return code ?? "не выбрана";
  }
}

/** Update 130: orders delivered "by arrangement" / "arranged personally" get no automatic label. */
export function needsManualDelivery(displayName: string): boolean {
  return /arrang/i.test(displayName);
}
