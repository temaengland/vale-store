import "server-only";
import { supabaseAdmin } from "@/lib/supabaseAdmin";

// Update 182: Google Calendar connection for booked lead visits.
// Uses the same Google OAuth client as Drive backups (GOOGLE_CLIENT_ID /
// GOOGLE_CLIENT_SECRET). Scope calendar.events: the site can only add and edit
// events, not read other Google data. Refresh token lives in app_settings.

const SCOPE = "https://www.googleapis.com/auth/calendar.events";
const TOKEN_KEY = "gcal_refresh";
export const GCAL_REDIRECT = "https://www.charmchase.co.uk/api/admin/gcal/callback";
const TZ = "Europe/London";

function env(n: string) {
  return (process.env[n] || "").trim();
}

export function gcalConfigured() {
  return Boolean(env("GOOGLE_CLIENT_ID") && env("GOOGLE_CLIENT_SECRET"));
}

async function getSetting(key: string) {
  const { data } = await supabaseAdmin().from("app_settings").select("value, updated_at").eq("key", key).maybeSingle();
  return data as { value: string; updated_at: string } | null;
}

export function gcalAuthorizeUrl(state: string) {
  const q = new URLSearchParams({
    client_id: env("GOOGLE_CLIENT_ID"),
    redirect_uri: GCAL_REDIRECT,
    response_type: "code",
    scope: SCOPE,
    access_type: "offline",
    prompt: "consent",
    state,
  });
  return `https://accounts.google.com/o/oauth2/v2/auth?${q}`;
}

async function tokenCall(body: Record<string, string>) {
  const res = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ client_id: env("GOOGLE_CLIENT_ID"), client_secret: env("GOOGLE_CLIENT_SECRET"), ...body }),
    cache: "no-store",
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data.access_token) throw new Error(`Google: ${data.error_description || data.error || res.status}`);
  return data as { access_token: string; refresh_token?: string };
}

export async function gcalConnectWithCode(code: string) {
  const t = await tokenCall({ grant_type: "authorization_code", code, redirect_uri: GCAL_REDIRECT });
  if (!t.refresh_token) throw new Error("Google didn't return a refresh token — remove access in your Google account and connect again.");
  const { error } = await supabaseAdmin()
    .from("app_settings")
    .upsert({ key: TOKEN_KEY, value: t.refresh_token, updated_at: new Date().toISOString() });
  if (error) throw new Error(error.message);
}

export async function gcalConnected() {
  return Boolean(await getSetting(TOKEN_KEY).catch(() => null));
}

async function accessToken() {
  const row = await getSetting(TOKEN_KEY);
  if (!row) throw new Error("Google Calendar is not connected yet — open charmchase.co.uk/api/admin/gcal/connect while logged in to admin.");
  return (await tokenCall({ grant_type: "refresh_token", refresh_token: row.value })).access_token;
}

/** start: local UK time "YYYY-MM-DDTHH:MM" */
export async function createVisitEvent(opts: {
  start: string;
  minutes: number;
  title: string;
  location: string;
  description: string;
}) {
  const token = await accessToken();
  const [d, t] = opts.start.split("T");
  const [y, m, day] = d.split("-").map(Number);
  const [hh, mm] = t.split(":").map(Number);
  const endDate = new Date(Date.UTC(y, m - 1, day, hh, mm + opts.minutes));
  const pad = (n: number) => String(n).padStart(2, "0");
  const end = `${endDate.getUTCFullYear()}-${pad(endDate.getUTCMonth() + 1)}-${pad(endDate.getUTCDate())}T${pad(endDate.getUTCHours())}:${pad(endDate.getUTCMinutes())}:00`;
  const res = await fetch("https://www.googleapis.com/calendar/v3/calendars/primary/events", {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      summary: opts.title,
      location: opts.location,
      description: opts.description,
      start: { dateTime: `${opts.start}:00`, timeZone: TZ },
      end: { dateTime: end, timeZone: TZ },
      reminders: { useDefault: false, overrides: [{ method: "popup", minutes: 120 }, { method: "popup", minutes: 30 }] },
    }),
    cache: "no-store",
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`Calendar ${res.status}: ${data?.error?.message || ""}`);
  return { id: String(data.id), link: String(data.htmlLink || "") };
}

/** No-OAuth fallback: a Google Calendar "new event" link with everything filled in. */
export function googleTemplateLink(opts: { start: string; minutes: number; title: string; location: string; description: string }) {
  const [d, t] = opts.start.split("T");
  const [y, m, day] = d.split("-").map(Number);
  const [hh, mm] = t.split(":").map(Number);
  const e = new Date(Date.UTC(y, m - 1, day, hh, mm + opts.minutes));
  const pad = (n: number) => String(n).padStart(2, "0");
  const fmt = (Y: number, M: number, D: number, H: number, Mi: number) => `${Y}${pad(M)}${pad(D)}T${pad(H)}${pad(Mi)}00`;
  const q = new URLSearchParams({
    action: "TEMPLATE",
    text: opts.title,
    dates: `${fmt(y, m, day, hh, mm)}/${fmt(e.getUTCFullYear(), e.getUTCMonth() + 1, e.getUTCDate(), e.getUTCHours(), e.getUTCMinutes())}`,
    ctz: TZ,
    location: opts.location,
    details: opts.description.slice(0, 1200),
  });
  return `https://calendar.google.com/calendar/render?${q}`;
}
