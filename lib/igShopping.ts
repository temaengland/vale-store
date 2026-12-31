import "server-only";
import { supabaseAdmin } from "@/lib/supabaseAdmin";

// Product tags on Instagram posts and Reels (Instagram Shopping).
// Publishing still goes through the Instagram-login token (lib/instagram.ts);
// right after a post/Reel is published, the site tags the piece on it through
// the Facebook Graph API ("Instagram API with Facebook Login"), using the
// CharmChase Facebook Page linked to the CharmChase Instagram.
//
// Env (Vercel):
//   FB_USER_TOKEN     — secret: long-lived (60-day) Facebook user token from the
//                       "CharmChase Publisher" app with instagram_basic,
//                       instagram_shopping_tag_products, catalog_management,
//                       pages_show_list, pages_read_engagement, business_management.
//                       The site swaps it ONCE for the Page token, which does not
//                       expire, and keeps that in app_settings (fb_page_token).
//   META_CATALOG_ID   — the CharmChase catalogue ID from Commerce Manager.
//   INSTAGRAM_USER_ID — already set.
// A failed tag never blocks posting: the post goes out without a tag.

const GRAPH = `https://graph.facebook.com/${(process.env.FB_GRAPH_VERSION || "v23.0").trim()}`;
const PAGE_TOKEN_KEY = "fb_page_token";

type GraphError = { error?: { message?: string } };

async function fb(path: string, token: string, params: Record<string, string> = {}, method: "GET" | "POST" = "GET") {
  const url = new URL(`${GRAPH}/${path}`);
  const body = new URLSearchParams({ ...params, access_token: token });
  const res =
    method === "GET"
      ? await fetch(`${url}?${body}`, { cache: "no-store" })
      : await fetch(url, { method: "POST", body, cache: "no-store" });
  const data = (await res.json().catch(() => ({}))) as GraphError & Record<string, unknown>;
  if (!res.ok || data.error) throw new Error(data.error?.message || `Facebook ${res.status}`);
  return data as Record<string, unknown>;
}

export function taggingConfigured() {
  return Boolean((process.env.FB_USER_TOKEN || "").trim() && (process.env.META_CATALOG_ID || "").trim());
}

async function readSetting(key: string) {
  const { data } = await supabaseAdmin().from("app_settings").select("value").eq("key", key).maybeSingle();
  return (data?.value as string | undefined) || null;
}
async function writeSetting(key: string, value: string) {
  await supabaseAdmin().from("app_settings").upsert({ key, value, updated_at: new Date().toISOString() });
}

/** Page token of the Facebook Page linked to the CharmChase Instagram (cached; doesn't expire). */
export async function pageToken(forceRefresh = false) {
  if (!forceRefresh) {
    const saved = await readSetting(PAGE_TOKEN_KEY);
    if (saved) return saved;
  }
  const userToken = (process.env.FB_USER_TOKEN || "").trim();
  if (!userToken) throw new Error("FB_USER_TOKEN is not set.");
  const igId = (process.env.INSTAGRAM_USER_ID || "").trim();
  const d = await fb("me/accounts", userToken, { fields: "id,name,access_token,instagram_business_account", limit: "100" });
  const pages = (d.data || []) as { id: string; name: string; access_token: string; instagram_business_account?: { id: string } }[];
  const page = pages.find((p) => p.instagram_business_account?.id === igId) || pages.find((p) => /charm/i.test(p.name));
  if (!page) throw new Error("No Facebook Page linked to the CharmChase Instagram was found for this token.");
  await writeSetting(PAGE_TOKEN_KEY, page.access_token);
  return page.access_token;
}

/** Catalogue product id for one of our pieces (the feed's g:id is our database id). */
export async function catalogProduct(productId: string, token: string) {
  const catalogId = (process.env.META_CATALOG_ID || "").trim();
  const d = await fb(`${catalogId}/products`, token, {
    filter: JSON.stringify({ retailer_id: { eq: productId } }),
    fields: "id,retailer_id,review_status,visibility",
  });
  const item = ((d.data || []) as { id: string; review_status?: string }[])[0];
  if (!item) throw new Error("This piece isn't in the Meta catalogue yet (it syncs every hour).");
  if (item.review_status && !/approved/i.test(item.review_status))
    throw new Error(`Meta hasn't approved this piece for the shop yet (${item.review_status}).`);
  return item.id;
}

/**
 * Tags the piece on an already published post/Reel. Photos need a spot on the
 * picture (we use the centre); Reels don't.
 */
export async function tagProduct(mediaId: string, productId: string, kind: "photo" | "reel") {
  if (!taggingConfigured()) return { tagged: false, reason: "not configured" };
  try {
    let token = await pageToken();
    let catalogId: string;
    try {
      catalogId = await catalogProduct(productId, token);
    } catch (e) {
      // A stale Page token → get a fresh one once.
      if (/token|session|OAuth/i.test(e instanceof Error ? e.message : "")) {
        token = await pageToken(true);
        catalogId = await catalogProduct(productId, token);
      } else throw e;
    }
    const tag: Record<string, unknown> = { product_id: catalogId };
    let target = mediaId;
    if (kind === "photo") {
      Object.assign(tag, { x: 0.5, y: 0.5 });
      // A carousel is tagged on its first photo.
      const m = await fb(mediaId, token, { fields: "media_type,children{id}" });
      const kids = ((m.children as { data?: { id: string }[] } | undefined)?.data || []).map((c) => c.id);
      if (m.media_type === "CAROUSEL_ALBUM" && kids[0]) target = kids[0];
    }
    await fb(`${target}/product_tags`, token, { updated_tags: JSON.stringify([tag]) }, "POST");
    return { tagged: true };
  } catch (e) {
    return { tagged: false, reason: e instanceof Error ? e.message : String(e) };
  }
}

/** Is the Instagram account allowed to tag products? (for the admin status line) */
export async function taggingStatus() {
  if (!taggingConfigured()) return { configured: false };
  try {
    const token = await pageToken();
    const igId = (process.env.INSTAGRAM_USER_ID || "").trim();
    const d = await fb(igId, token, { fields: "shopping_product_tag_eligibility,username" });
    return { configured: true, eligible: Boolean(d.shopping_product_tag_eligibility), username: d.username };
  } catch (e) {
    return { configured: true, eligible: false, error: e instanceof Error ? e.message : String(e) };
  }
}
