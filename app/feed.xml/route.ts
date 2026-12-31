import { getAllProducts } from "@/lib/data";
import { cheapestUkPrice } from "@/lib/shipping";
import { Product } from "@/lib/products";
import { isFeedRestricted, makerBrand, jewelleryAttributes } from "@/lib/shop";

// Product feed for Google Merchant Center (free Shopping listings)
// and Meta Commerce Manager (Instagram / Facebook Shop).
//   Google: https://www.charmchase.co.uk/feed.xml
//   Meta:   https://www.charmchase.co.uk/feed.xml?platform=meta
// Rebuilt at most once an hour, so new items appear automatically.

export const revalidate = 3600;

const BASE_URL = "https://www.charmchase.co.uk";

const GOOGLE_CATEGORY: Record<Product["category"], string> = {
  furniture: "Furniture",
  jewelry: "Apparel & Accessories > Jewelry",
  watches: "Apparel & Accessories > Jewelry > Watches",
  silver: "Home & Garden > Decor",
  ceramics: "Home & Garden > Decor",
  decor: "Home & Garden > Decor",
  art: "Home & Garden > Decor > Artwork",
};

const CATEGORY_NAME: Record<Product["category"], string> = {
  furniture: "Furniture",
  jewelry: "Jewellery",
  watches: "Watches & Clocks",
  silver: "Silver",
  ceramics: "Ceramics & Glass",
  decor: "Decor",
  art: "Art & Decor",
};

// Update 195: typical packed weight (grams) when an item has no weight entered.
const DEFAULT_WEIGHT_G: Record<Product["category"], number> = {
  jewelry: 250,
  watches: 400,
  silver: 1000,
  ceramics: 2000,
  decor: 2000,
  art: 3000,
  furniture: 25000,
};

// Same limits as checkout (Royal Mail Medium Parcel): 61×46×46 cm, 20 kg.
const LARGE_ITEM_UK_DELIVERY_PENCE = 7000; // £70 flat courier estimate for Google/Meta
function isLargeItem(p: Product) {
  const dims = [p.length_cm, p.width_cm, p.height_cm].filter(Boolean) as number[];
  if (dims.length > 0) {
    const s = [...dims].sort((a, b) => b - a);
    if (s[0] > 61 || (s[1] ?? 0) > 46 || (s[2] ?? 0) > 46) return true;
  }
  return !!(p.weight_grams && p.weight_grams > 20000);
}

function esc(s: string) {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function absUrl(u: string) {
  return u.startsWith("http") ? u : `${BASE_URL}${u.startsWith("/") ? "" : "/"}${u}`;
}

function priceBand(pence: number) {
  const gbp = pence / 100;
  if (gbp < 100) return "under_100";
  if (gbp < 300) return "100_300";
  if (gbp < 1000) return "300_1000";
  return "over_1000";
}

function itemXml(p: Product, isMeta: boolean): string | null {
  const photos = (p.images && p.images.length ? p.images : p.image ? [p.image] : []).map(absUrl);
  if (!photos.length) return null; // both platforms reject items without a photo

  const title = p.name.slice(0, 150);
  const description = (p.description || p.name).replace(/\s+/g, " ").trim().slice(0, 5000);
  const productType = [CATEGORY_NAME[p.category], p.subcategory, p.era].filter(Boolean).join(" > ");

  // Google/Meta limit ids to 50 chars. Use the database UUID (36 chars),
  // which never changes; fall back to a trimmed slug for seed data.
  const dbId = (p as Product & { id?: string }).id;
  const itemId = dbId ? String(dbId) : p.slug.slice(0, 50);

  const lines = [
    `<g:id>${esc(itemId)}</g:id>`,
    `<g:title>${esc(title)}</g:title>`,
    `<g:description>${esc(description)}</g:description>`,
    `<g:link>${BASE_URL}/product/${encodeURIComponent(p.slug)}</g:link>`,
    `<g:image_link>${esc(photos[0])}</g:image_link>`,
    ...photos.slice(1, 11).map((u) => `<g:additional_image_link>${esc(u)}</g:additional_image_link>`),
    `<g:availability>in stock</g:availability>`,
    `<g:price>${(p.price / 100).toFixed(2)} GBP</g:price>`,
    `<g:condition>used</g:condition>`,
    `<g:google_product_category>${esc(
      p.category === "watches" && /clock/i.test(`${p.subcategory || ""} ${p.name}`)
        ? "Home & Garden > Decor > Clocks" // update 157: clocks are decor, not watches
        : GOOGLE_CATEGORY[p.category]
    )}</g:google_product_category>`,
    `<g:product_type>${esc(productType)}</g:product_type>`,
    `<g:identifier_exists>no</g:identifier_exists>`,
    // Update 177: price band, so Google Ads can bid by price (e.g. leave out items under £100).
    `<g:custom_label_0>${priceBand(p.price)}</g:custom_label_0>`,
  ];
  // Meta requires a brand; Google: the maker when known (update 157), else none.
  const maker = makerBrand(p.name);
  if (maker) lines.push(`<g:brand>${esc(maker)}</g:brand>`);
  else if (isMeta) lines.push(`<g:brand>CharmChase</g:brand>`);
  // Update 157: Google asks for these in Apparel & Accessories (jewellery, watches).
  if (p.category === "jewelry" || p.category === "watches") {
    if (!(p.category === "watches" && /clock/i.test(`${p.subcategory || ""} ${p.name}`))) {
      const a = jewelleryAttributes(p.name, p.description || "");
      lines.push(`<g:gender>${a.gender}</g:gender>`, `<g:age_group>${a.ageGroup}</g:age_group>`);
      if (a.material) lines.push(`<g:material>${esc(a.material)}</g:material>`);
      if (a.color) lines.push(`<g:color>${esc(a.color)}</g:color>`);
    }
  }
  // Dispatch within 1–2 working days (update 157).
  lines.push(`<g:min_handling_time>1</g:min_handling_time>`, `<g:max_handling_time>2</g:max_handling_time>`);
  // Update 195: Merchant Center rejected items without a weight ("Missing shipping weight"),
  // so items with no weight entered get a typical packed weight for their section.
  lines.push(`<g:shipping_weight>${p.weight_grams || DEFAULT_WEIGHT_G[p.category] || 1000} g</g:shipping_weight>`);

  // UK delivery price shown on Google/Meta — update 130: same rules as the
  // site and checkout (lib/shipping.ts). Large items without a courier price
  // still show the £70 furniture courier estimate.
  const ship = cheapestUkPrice(p);
  const ukShippingPence = isLargeItem(p) && ship.amount === 0 ? LARGE_ITEM_UK_DELIVERY_PENCE : ship.amount;
  lines.push(
    `<g:shipping><g:country>GB</g:country><g:service>${ship.service}</g:service><g:price>${(ukShippingPence / 100).toFixed(2)} GBP</g:price></g:shipping>`
  );

  return `<item>\n${lines.map((l) => "  " + l).join("\n")}\n</item>`;
}

export async function GET(request: Request) {
  const isMeta = new URL(request.url).searchParams.get("platform") === "meta";
  const all = await getAllProducts();

  const items = all
    .filter((p) => !p.status || p.status === "available") // only things that can be bought
    // Update 116: Google Shopping / Meta don't accept tortoiseshell, ivory,
    // weapons (powder flasks, swords…) etc. — kept on the site, left out here
    // so one listing can't get the Merchant Center account suspended.
    .filter((p) => !isFeedRestricted(p))
    .map((p) => itemXml(p, isMeta))
    .filter(Boolean)
    .join("\n");

  const xml = `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0" xmlns:g="http://base.google.com/ns/1.0">
<channel>
<title>CharmChase — Antiques &amp; Vintage</title>
<link>${BASE_URL}</link>
<description>Antique and vintage furniture, jewellery, watches, silver, ceramics and art from Evesham, Worcestershire.</description>
${items}
</channel>
</rss>`;

  return new Response(xml, {
    headers: {
      "Content-Type": "application/xml; charset=utf-8",
      "Cache-Control": "public, s-maxage=3600, stale-while-revalidate=86400",
    },
  });
}
