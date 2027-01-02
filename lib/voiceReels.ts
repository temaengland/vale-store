import "server-only";
import { promises as fs } from "fs";
import path from "path";
import { supabaseAdmin } from "@/lib/supabaseAdmin";

// Voice Reels (from Carat & Co) — your video + your voice. Files live in Supabase Storage
// ONLY while a Reel is being made: the uploaded video, the finished Reel and
// its cover are deleted as soon as Instagram has published it (or when you
// press Discard). Anything left behind is removed after 24 hours.
// Kept in app_settings:
//   voice_reel_draft:<productId>  — the Reel being made (paths, text, Instagram container)
//   voice_reel_posted:<productId> — posted Reel (media id, link, date)

export const BUCKET = "media";
// Update 192: largest video accepted from the phone (it is trimmed and compressed on the server).
export const MAX_UPLOAD = "300MB";
export const MAX_UPLOAD_BYTES = 300 * 1024 * 1024;
const DRAFT = "voice_reel_draft:";
const POSTED = "voice_reel_posted:";
const MAX_AGE_MS = 24 * 60 * 60 * 1000;

export type ReelDraft = {
  folder: string;
  src: string; // uploaded video
  voice?: string; // your own voice file (mp3), if uploaded
  final?: boolean; // the uploaded video is already the finished Reel
  files: string[]; // every file of this draft in the bucket (for deleting)
  duration?: number;
  script?: string;
  caption?: string;
  words?: number; // update 196: target length of the voice-over (for the 'status' check)
  out?: string; // finished Reel
  cover?: string;
  containerId?: string;
  at: string;
};
export type ReelPosted = { mediaId: string; permalink?: string; at: string };

const db = () => supabaseAdmin();

let bucketReady = false;
async function ensureBucket() {
  if (bucketReady) return;
  const { data } = await db().storage.getBucket(BUCKET);
  if (!data) {
    const { error } = await db().storage.createBucket(BUCKET, { public: true, fileSizeLimit: MAX_UPLOAD });
    if (error && !/exist/i.test(error.message)) throw new Error(`storage: ${error.message}`);
  } else if (!data.file_size_limit || data.file_size_limit < MAX_UPLOAD_BYTES) {
    // Update 192: phone videos are often over 50 MB — raise the folder limit (needs the
    // project's Storage "Upload file size limit" to be at least this in Supabase).
    await db().storage.updateBucket(BUCKET, { public: true, fileSizeLimit: MAX_UPLOAD }).catch(() => {});
  }
  bucketReady = true;
}

async function read<T>(key: string): Promise<T | null> {
  const { data } = await db().from("app_settings").select("value").eq("key", key).maybeSingle();
  if (!data) return null;
  try {
    return JSON.parse(data.value) as T;
  } catch {
    return null;
  }
}
async function write(key: string, value: unknown) {
  const { error } = await db()
    .from("app_settings")
    .upsert({ key, value: JSON.stringify(value), updated_at: new Date().toISOString() });
  if (error) throw new Error(error.message);
}
async function remove(key: string) {
  await db().from("app_settings").delete().eq("key", key);
}

export function publicUrl(p: string) {
  return db().storage.from(BUCKET).getPublicUrl(p).data.publicUrl;
}

export const getDraft = (productId: string) => read<ReelDraft>(`${DRAFT}${productId}`);
export const saveDraft = (productId: string, d: ReelDraft) => write(`${DRAFT}${productId}`, d);

/** Deletes the draft's files from Storage and the draft itself. */
export async function discardDraft(productId: string) {
  const d = await getDraft(productId);
  if (d?.files?.length) await db().storage.from(BUCKET).remove(d.files).catch(() => {});
  await remove(`${DRAFT}${productId}`);
}

/** Starts a new Reel: removes any old draft, returns a signed upload address for the video. */
export async function startDraft(productId: string, filename: string) {
  await ensureBucket();
  await discardDraft(productId);
  const ext = (filename.toLowerCase().match(/\.(mp4|mov|m4v|webm)$/) || [".mp4"])[0];
  const folder = `voice-reels/${productId}-${Date.now()}`;
  const src = `${folder}/source${ext}`;
  const { data, error } = await db().storage.from(BUCKET).createSignedUploadUrl(src);
  if (error || !data) throw new Error(error?.message || "Could not prepare the upload.");
  await saveDraft(productId, { folder, src, files: [src], at: new Date().toISOString() });
  return data.signedUrl;
}

/** Update 26: signed upload address for your own voice file (mp3) in the current draft. */
export async function voiceUploadUrl(productId: string, filename: string) {
  const d = await getDraft(productId);
  if (!d) throw new Error("Upload the video first.");
  const ext = (filename.toLowerCase().match(/\.(mp3|m4a|wav|aac)$/) || [".mp3"])[0];
  const p = `${d.folder}/voice-${Date.now()}${ext}`;
  const { data, error } = await db().storage.from(BUCKET).createSignedUploadUrl(p);
  if (error || !data) throw new Error(error?.message || "Could not prepare the upload.");
  await saveDraft(productId, { ...d, voice: p, files: [...d.files, p] });
  return data.signedUrl;
}

/** Downloads a file of the draft into a local folder. */
export async function download(p: string, dir: string, name: string) {
  const { data, error } = await db().storage.from(BUCKET).download(p);
  if (error || !data) throw new Error("The uploaded video wasn't found — upload it again.");
  const file = path.join(dir, name);
  await fs.writeFile(file, Buffer.from(await data.arrayBuffer()));
  return file;
}

export async function upload(p: string, file: string, contentType: string) {
  const body = await fs.readFile(file);
  const { error } = await db().storage.from(BUCKET).upload(p, body, { contentType, upsert: true });
  if (error) throw new Error(`storage: ${error.message}`);
}

export async function markPosted(productId: string, info: ReelPosted) {
  await write(`${POSTED}${productId}`, info);
  await discardDraft(productId);
}

async function listPrefixed<T>(prefix: string) {
  const { data } = await db().from("app_settings").select("key, value").like("key", `${prefix}%`);
  const out: Record<string, T> = {};
  for (const r of (data || []) as { key: string; value: string }[]) {
    try {
      out[r.key.slice(prefix.length)] = JSON.parse(r.value);
    } catch {
      /* skip */
    }
  }
  return out;
}

export const listPosted = () => listPrefixed<ReelPosted>(POSTED);
export const listDrafts = () => listPrefixed<ReelDraft>(DRAFT);

/** Removes Reels that were started but never published (older than 24 h). */
export async function cleanupOldDrafts() {
  const drafts = await listDrafts();
  let removed = 0;
  for (const [id, d] of Object.entries(drafts)) {
    if (Date.now() - new Date(d.at).getTime() > MAX_AGE_MS) {
      await discardDraft(id);
      removed++;
    }
  }
  return removed;
}
