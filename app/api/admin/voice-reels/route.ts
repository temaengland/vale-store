import { NextRequest, NextResponse } from "next/server";
import { isAdminAuthed } from "@/lib/adminAuth";
import { supabaseAdmin } from "@/lib/supabaseAdmin";
import { containerStatus, createReelContainer, getToken, isConfigured as igConfigured, publishContainer } from "@/lib/instagram";
import { ai, writeReelText } from "@/lib/voiceReelAi";
import { pickTrack } from "@/lib/reels";
import { tagProduct } from "@/lib/igShopping";
import { speak, voiceConfigured } from "@/lib/voiceReelVoice";
import { cleanup, frames, normalizeSource, probe, reencode, render, workDir } from "@/lib/voiceReelVideo";
import {
  cleanupOldDrafts,
  discardDraft,
  download,
  getDraft,
  listPosted,
  markPosted,
  publicUrl,
  saveDraft,
  startDraft,
  voiceUploadUrl,
  upload,
} from "@/lib/voiceReels";
import { promises as fs } from "fs";
import path from "path";

// Voice Reels (from Carat & Co): Items → "Voice Reel". Steps (each one a POST with { action, productId }):
//   upload  → signed address; the browser sends the video straight to Storage
//   script  → Claude writes the voice-over + caption from the piece and video frames
//   build   → ElevenLabs reads the text in your voice, the site makes the Reel (preview)
//   publish → Instagram starts processing the Reel
//   check   → asked every few seconds; publishes when Instagram is ready, then deletes all files
//   discard → deletes everything for this Reel

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 300;
// Update 192: Reels made from your own video are at most 30 seconds (longer videos are trimmed).
const MAX_REEL_SECONDS = 30;

const msg = (e: unknown) => (e instanceof Error ? e.message : String(e));

export async function GET() {
  if (!isAdminAuthed()) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  await cleanupOldDrafts().catch(() => 0);
  return NextResponse.json({
    ready: { instagram: igConfigured(), claude: Boolean(ai().key), voice: voiceConfigured() },
    posted: await listPosted().catch(() => ({})),
  });
}

async function piece(productId: string) {
  const { data, error } = await supabaseAdmin()
    .from("products")
    .select("*")
    .eq("id", productId)
    .single();
  if (error || !data) throw new Error("Item not found.");
  return data;
}

export async function POST(req: NextRequest) {
  if (!isAdminAuthed()) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  let dir = "";
  try {
    const body = (await req.json()) as {
      action?: string;
      productId?: string;
      filename?: string;
      script?: string;
      caption?: string;
      ownVoice?: boolean;
    };
    const productId = String(body.productId || "");
    if (!productId) return NextResponse.json({ error: "Missing item." }, { status: 400 });

    switch (body.action) {
      case "upload": {
        const url = await startDraft(productId, String(body.filename || "video.mp4"));
        return NextResponse.json({ ok: true, url });
      }

      // Update 26: your own voice file from the ElevenLabs app (mp3) instead of the API.
      case "voice-upload": {
        const url = await voiceUploadUrl(productId, String(body.filename || "voice.mp3"));
        return NextResponse.json({ ok: true, url });
      }

      // Update 26: the uploaded video is already the finished Reel — just post it.
      case "ready": {
        const d = await getDraft(productId);
        if (!d) throw new Error("Upload the video first.");
        dir = await workDir();
        const file = await download(d.src, dir, path.basename(d.src));
        const info = await probe(file);
        if (!info.hasVideo || !info.duration) throw new Error("Couldn't read this video.");
        if (info.duration < 3 || info.duration > 90) throw new Error("A Reel posted here must be 3–90 seconds long.");
        let out = d.src;
        // Instagram wants H.264 mp4 — re-save anything else (e.g. an iPhone .mov).
        if (!/\.mp4$/i.test(d.src)) {
          const mp4 = path.join(dir, "final.mp4");
          await reencode(file, mp4);
          out = `${d.folder}/final-${Date.now()}.mp4`;
          await upload(out, mp4, "video/mp4");
        }
        await saveDraft(productId, { ...d, final: true, out, files: Array.from(new Set([...d.files, out])), duration: info.duration });
        return NextResponse.json({ ok: true, previewUrl: publicUrl(out), duration: info.duration });
      }

      // Update 196: what the server has already finished for this draft. On a phone the long
      // steps (writing the text, making the Reel) can lose the connection even though the server
      // completes them — the window then picks up the saved result from here instead of failing.
      case "status": {
        const d = await getDraft(productId);
        if (!d) return NextResponse.json({ ok: true, exists: false });
        return NextResponse.json({
          ok: true,
          exists: true,
          final: Boolean(d.final),
          duration: d.duration ?? null,
          words: d.words ?? null,
          script: d.script ?? null,
          caption: d.caption ?? null,
          out: d.out ?? null,
          previewUrl: d.out ? publicUrl(d.out) : null,
          coverUrl: d.cover ? publicUrl(d.cover) : null,
        });
      }

      case "script": {
        const d = await getDraft(productId);
        if (!d) throw new Error("Upload the video first.");
        dir = await workDir();
        let file = await download(d.src, dir, path.basename(d.src));
        let info = await probe(file);
        if (!info.hasVideo || !info.duration) throw new Error("Couldn't read this video — try an .mp4 or .mov from your phone.");
        if (info.duration < 5) throw new Error("The video is shorter than 5 seconds.");
        // Update 192: longer than 30 s, bigger than 1080p or not .mp4 → trim to 30 s and compress,
        // then work only with the small copy (the original is deleted from Storage at once).
        let draft = d;
        if (info.duration > MAX_REEL_SECONDS + 0.5 || info.width > 1080 || !/\.mp4$/i.test(d.src)) {
          const small = path.join(dir, "source-30.mp4");
          await normalizeSource(file, small, MAX_REEL_SECONDS);
          const newSrc = `${d.folder}/source-30.mp4`;
          await upload(newSrc, small, "video/mp4");
          await supabaseAdmin().storage.from("media").remove([d.src]).catch(() => {});
          draft = { ...d, src: newSrc, files: [...d.files.filter((f) => f !== d.src), newSrc] };
          await fs.unlink(file).catch(() => {});
          file = small;
          info = await probe(file);
          if (!info.hasVideo || !info.duration) throw new Error("Couldn't read this video after trimming — try another file.");
        }
        const shots = await frames(file, info.duration, dir, 6);
        const text = await writeReelText(await piece(productId), shots, info.duration);
        await saveDraft(productId, { ...draft, duration: info.duration, script: text.script, caption: text.caption, words: text.words });
        return NextResponse.json({ ok: true, duration: info.duration, words: text.words, script: text.script, caption: text.caption });
      }

      case "build": {
        const d = await getDraft(productId);
        if (!d) throw new Error("Upload the video first.");
        const script = String(body.script || d.script || "").trim();
        if (!script) throw new Error("The voice-over text is empty.");
        if (script.length > 1500) throw new Error("The voice-over is too long (max 1,500 characters).");
        dir = await workDir();
        const useOwn = Boolean(body.ownVoice && d.voice);
        const [video, voiceData] = await Promise.all([
          download(d.src, dir, path.basename(d.src)),
          useOwn ? Promise.resolve(null) : speak(script),
        ]);
        const voice = useOwn ? await download(d.voice as string, dir, "voice" + path.extname(d.voice as string)) : path.join(dir, "voice.mp3");
        if (voiceData) await fs.writeFile(voice, voiceData);
        // Update 193: light background music, chosen automatically by the piece's period/style
        // from the music library (the same tracks the old Reels used). No track → voice only.
        let music: string | null = null;
        let musicName = "";
        try {
          const p = await piece(productId);
          const track = await pickTrack(
            { id: p.id, name: p.name, description: p.description, era: p.era, category: p.category, subcategory: p.subcategory },
            "auto"
          );
          if (track) {
            const res = await fetch(track.url, { cache: "no-store" });
            if (res.ok) {
              music = path.join(dir, "music" + (path.extname(track.name) || ".mp3"));
              await fs.writeFile(music, Buffer.from(await res.arrayBuffer()));
              musicName = track.name;
            }
          }
        } catch {
          music = null;
        }
        const r = await render({ video, voice, script, dir, music });
        const stamp = Date.now();
        const out = `${d.folder}/reel-${stamp}.mp4`;
        const cover = `${d.folder}/cover-${stamp}.jpg`;
        await upload(out, r.out, "video/mp4");
        await upload(cover, r.cover, "image/jpeg");
        // Remove the previous version of the Reel (if the text was changed and rebuilt).
        const old = [d.out, d.cover].filter(Boolean) as string[];
        if (old.length) await supabaseAdmin().storage.from("media").remove(old).catch(() => {});
        const files = Array.from(new Set([...d.files.filter((f) => !old.includes(f)), out, cover]));
        await saveDraft(productId, {
          ...d,
          files,
          out,
          cover,
          script,
          caption: typeof body.caption === "string" ? body.caption : d.caption,
          containerId: undefined,
        });
        return NextResponse.json({ ok: true, previewUrl: publicUrl(out), coverUrl: publicUrl(cover), duration: r.duration, music: musicName });
      }

      case "publish": {
        if (!igConfigured()) throw new Error("Instagram isn't connected.");
        const d = await getDraft(productId);
        if (!d?.out) throw new Error("Make the Reel first.");
        const caption = String(body.caption ?? d.caption ?? "").trim();
        if (caption.length > 2200) throw new Error("Caption is longer than 2,200 characters.");
        const t = await getToken();
        const containerId = (await createReelContainer(publicUrl(d.out), caption, t.token, { coverUrl: d.cover ? publicUrl(d.cover) : undefined })).id;
        await saveDraft(productId, { ...d, caption, containerId });
        return NextResponse.json({ ok: true, status: "processing" });
      }

      case "check": {
        const d = await getDraft(productId);
        if (!d?.containerId) throw new Error("Nothing is being published.");
        const t = await getToken();
        const s = await containerStatus(d.containerId, t.token);
        if (s.code === "FINISHED") {
          const pub = await publishContainer(d.containerId, t.token);
          const info = { mediaId: pub.mediaId, permalink: pub.permalink, at: new Date().toISOString() };
          await markPosted(productId, info); // also deletes the video files
          // Update 194: tag the item on the Reel (never blocks the post).
          const tag = await tagProduct(pub.mediaId, productId, "reel");
          return NextResponse.json({ ok: true, status: "posted", ...info, tagged: tag.tagged, tagNote: tag.tagged ? undefined : tag.reason });
        }
        if (s.code === "ERROR" || s.code === "EXPIRED")
          throw new Error(`Instagram couldn't process the Reel${s.detail ? `: ${s.detail}` : ""}.`);
        return NextResponse.json({ ok: true, status: "processing" });
      }

      case "discard": {
        await discardDraft(productId);
        return NextResponse.json({ ok: true });
      }

      default:
        return NextResponse.json({ error: "Unknown action." }, { status: 400 });
    }
  } catch (e) {
    return NextResponse.json({ error: msg(e) }, { status: 500 });
  } finally {
    if (dir) await cleanup(dir);
  }
}
