import "server-only";
import { spawn } from "child_process";
import { promises as fs } from "fs";
import os from "os";
import path from "path";
import sharp from "sharp";

// Voice Reels (ported from Carat & Co updates 24–28): your own video + your voice (ElevenLabs).
//   1. probe()   — length of the uploaded video
//   2. frames()  — a few still frames so Claude can "see" the video
//   3. render()  — vertical 1080×1920 video, its own sound removed, the voice
//                  laid over it (fitted to the length), then a short Carat & Co
//                  end card with the price and the website.
// ffmpeg comes from the "ffmpeg-static" package (shipped with the route, see
// next.config.js). Text on the end card is drawn with sharp + the site fonts.

const FPS = 30;
const VOICE_START = 0.5; // a breath before the voice starts
// Update 193: background music level (0–1) before it dips under the voice.
const MUSIC_VOLUME = "0.22";

const FONT_DIR = path.join(process.cwd(), "assets", "reel");
const SERIF = path.join(FONT_DIR, "PlayfairDisplay_500Medium.ttf");
const SANS = path.join(FONT_DIR, "Inter_500Medium.ttf");
// Brand on the plate at the end of every Reel.
const BRAND_NAME = "CharmChase";
const BRAND_SITE = "charmchase.co.uk";

function ffmpegPath() {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const p = require("ffmpeg-static") as string | null;
  if (!p) throw new Error("ffmpeg is not available on this server.");
  return p;
}

function run(args: string[], timeoutMs: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const p = spawn(ffmpegPath(), args, { stdio: ["ignore", "ignore", "pipe"] });
    let err = "";
    p.stderr.on("data", (d) => {
      err += d.toString();
      if (err.length > 40_000) err = err.slice(-20_000);
    });
    const t = setTimeout(() => {
      p.kill("SIGKILL");
      reject(new Error("Making the video took too long."));
    }, timeoutMs);
    p.on("close", (code) => {
      clearTimeout(t);
      if (code === 0) resolve(err);
      else reject(new Error(`ffmpeg failed: ${err.split("\n").filter(Boolean).slice(-4).join(" | ")}`));
    });
    p.on("error", (e) => {
      clearTimeout(t);
      reject(e);
    });
  });
}

export async function workDir() {
  return fs.mkdtemp(path.join(os.tmpdir(), "reel-"));
}

export async function cleanup(dir: string) {
  await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
}

/** Duration (seconds) and size of a media file. ffmpeg-static has no ffprobe, so read ffmpeg's own report. */
export async function probe(file: string) {
  const info = await new Promise<string>((resolve) => {
    const p = spawn(ffmpegPath(), ["-hide_banner", "-i", file], { stdio: ["ignore", "ignore", "pipe"] });
    let out = "";
    p.stderr.on("data", (d) => (out += d.toString()));
    p.on("close", () => resolve(out));
    p.on("error", () => resolve(out));
  });
  const m = info.match(/Duration: (\d+):(\d+):(\d+(?:\.\d+)?)/);
  const duration = m ? Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]) : 0;
  const size = info.match(/Video:[^\n]*?(\d{2,5})x(\d{2,5})/);
  const rot = /rotate\s*:\s*-?90|displaymatrix: rotation of -?90/i.test(info);
  let width = size ? Number(size[1]) : 0;
  let height = size ? Number(size[2]) : 0;
  if (rot) [width, height] = [height, width];
  return { duration, width, height, hasVideo: /Stream #\d+:\d+[^:]*: Video:/.test(info) };
}

/** `count` evenly spaced JPEG frames (max 768 px), with their time in seconds. */
export async function frames(file: string, duration: number, dir: string, count = 6) {
  const out: { t: number; jpeg: Buffer }[] = [];
  for (let i = 0; i < count; i++) {
    const t = Math.max(0, Math.min(duration - 0.2, ((i + 0.5) / count) * duration));
    const f = path.join(dir, `frame-${i}.jpg`);
    try {
      await run(
        ["-y", "-hide_banner", "-loglevel", "error", "-ss", t.toFixed(2), "-i", file, "-frames:v", "1", "-vf", "scale='min(768,iw)':-2", "-q:v", "4", f],
        20_000
      );
      out.push({ t: Math.round(t * 10) / 10, jpeg: await fs.readFile(f) });
    } catch {
      /* skip a frame that can't be read */
    }
  }
  return out;
}

function esc(s: string) {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

async function textPng(text: string, font: string, fontfile: string, width: number, color: string) {
  return sharp({
    text: {
      text: `<span foreground="${color}">${esc(text)}</span>`,
      font,
      fontfile,
      width,
      align: "centre",
      rgba: true,
      dpi: 72,
    },
  })
    .png()
    .toBuffer();
}

/**
 * Update 192 (CharmChase): makes any phone video fit our Reels — keeps at most
 * the first `maxSeconds` seconds, scales 4K down to 1080 wide, H.264, no sound
 * (the voice replaces it). Big iPhone files become small and fast to work with.
 */
export async function normalizeSource(input: string, output: string, maxSeconds: number) {
  await run(
    ["-y", "-hide_banner", "-loglevel", "error", "-i", input, "-t", String(maxSeconds),
      "-vf", "scale=w='min(1080,iw)':h=-2:flags=bicubic,fps=30,format=yuv420p",
      "-an", "-c:v", "libx264", "-preset", "veryfast", "-crf", "21", "-threads", "2",
      "-movflags", "+faststart", output],
    200_000
  );
}

/** Update 26: re-saves a finished video as Instagram-friendly H.264/AAC mp4 (no other changes). */
export async function reencode(input: string, output: string) {
  await run(
    ["-y", "-hide_banner", "-loglevel", "error", "-i", input,
      "-vf", "scale=w='min(1080,iw)':h=-2:flags=lanczos,format=yuv420p",
      "-c:v", "libx264", "-preset", "veryfast", "-crf", "20", "-c:a", "aac", "-b:a", "160k", "-ar", "48000",
      "-movflags", "+faststart", output],
    240_000
  );
}

/** Speech parts of a voice file: [start, end] seconds between pauses. */
export async function speechSegments(file: string, duration: number) {
  const log = await new Promise<string>((resolve) => {
    const p = spawn(ffmpegPath(), ["-hide_banner", "-i", file, "-af", "silencedetect=noise=-35dB:d=0.18", "-f", "null", "-"], {
      stdio: ["ignore", "ignore", "pipe"],
    });
    let out = "";
    p.stderr.on("data", (d) => (out += d.toString()));
    p.on("close", () => resolve(out));
    p.on("error", () => resolve(out));
  });
  const starts = Array.from(log.matchAll(/silence_start: ([\d.]+)/g)).map((m) => Number(m[1]));
  const ends = Array.from(log.matchAll(/silence_end: ([\d.]+)/g)).map((m) => Number(m[1]));
  const segs: [number, number][] = [];
  let cur = 0;
  for (let i = 0; i < starts.length; i++) {
    if (starts[i] - cur > 0.15) segs.push([cur, starts[i]]);
    cur = ends[i] ?? duration;
  }
  if (duration - cur > 0.15) segs.push([cur, duration]);
  return segs.length ? segs : ([[0, duration]] as [number, number][]);
}

/** Splits the voice-over into subtitle phrases (at commas, full stops, dashes). */
export function phrases(script: string) {
  const raw = script
    .replace(/\s+/g, " ")
    .trim()
    .split(/(?<=[,.;:!?—])\s+/)
    .map((x) => x.trim())
    .filter(Boolean);
  const out: string[] = [];
  for (const r of raw) {
    const prev = out[out.length - 1];
    // Only a single stray word is joined to its neighbour; the timing step joins the rest where needed.
    if (prev && !/[.!?]$/.test(prev) && (prev.split(" ").length < 2 || r.split(" ").length < 2)) out[out.length - 1] = prev + " " + r;
    else out.push(r);
  }
  return out;
}

/**
 * Times for each subtitle. Phrases (split at commas/full stops) are matched to
 * the stretches of speech between pauses so that a subtitle always changes on
 * a pause: neighbouring phrases or speech stretches are joined where needed,
 * choosing the grouping whose lengths fit the speaking speed best.
 */
export function timePhrases(list: string[], segs: [number, number][]) {
  const n = list.length;
  const m = segs.length;
  if (!n) return [];
  const chars = list.map((t) => t.length + 1);
  const speech = segs.reduce((t, [x, y]) => t + (y - x), 0) || 1;
  const rate = chars.reduce((t, c) => t + c, 0) / speech; // characters per second
  const MAXG = 4;
  const INF = 1e18;
  const cost: number[][] = Array.from({ length: n + 1 }, () => Array(m + 1).fill(INF));
  const from: [number, number][][] = Array.from({ length: n + 1 }, () => Array(m + 1).fill([-1, -1]));
  cost[0][0] = 0;
  for (let i = 0; i < n; i++)
    for (let a = 0; a < m; a++) {
      if (cost[i][a] >= INF) continue;
      for (let i2 = i + 1; i2 <= Math.min(n, i + MAXG); i2++)
        for (let a2 = a + 1; a2 <= Math.min(m, a + MAXG); a2++) {
          let c = 0;
          for (let k = i; k < i2; k++) c += chars[k];
          let d = 0;
          for (let k = a; k < a2; k++) d += segs[k][1] - segs[k][0];
          const v = cost[i][a] + Math.pow(c / rate - d, 2) + 0.4 * (i2 - i - 1) + 0.4 * (a2 - a - 1);
          if (v < cost[i2][a2]) {
            cost[i2][a2] = v;
            from[i2][a2] = [i, a];
          }
        }
    }
  if (cost[n][m] >= INF) {
    // fall back: everything spread evenly
    const begin = segs[0][0];
    const step = (segs[m - 1][1] - begin) / n;
    return list.map((t, i) => ({ text: t, start: begin + i * step, end: begin + (i + 1) * step }));
  }
  const out: { text: string; start: number; end: number }[] = [];
  let i = n, a = m;
  while (i > 0) {
    const [pi, pa] = from[i][a];
    out.unshift({ text: list.slice(pi, i).join(" "), start: segs[pa][0], end: segs[a - 1][1] });
    i = pi;
    a = pa;
  }
  return out;
}

async function shadowText(text: string, file: string) {
  const W4 = 1080;
  const H4 = 1350;
  const white = await textPng(text, "Inter Medium 46", SANS, 980, "#FFFFFF");
  const black = await sharp(await textPng(text, "Inter Medium 46", SANS, 980, "#000000")).blur(6).png().toBuffer();
  const m = await sharp(white).metadata();
  const left = Math.round((W4 - (m.width || 0)) / 2);
  const top = Math.round(H4 * 0.8 - (m.height || 0) / 2);
  await sharp({ create: { width: W4, height: H4, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 0 } } })
    .composite([
      { input: black, left: left + 2, top: top + 3 },
      { input: black, left, top },
      { input: white, left, top },
    ])
    .png()
    .toFile(file);
}

/** Brand + website plate for the last seconds (like the CharmChase Reels). */
async function brandPlate(file: string) {
  const W4 = 1080;
  const H4 = 1350;
  const name = await textPng(BRAND_NAME, "Playfair Display Medium 76", SERIF, 900, "#FFFFFF");
  const site = await textPng(BRAND_SITE, "Inter Medium 38", SANS, 900, "#C9A961");
  const nm = await sharp(name).metadata();
  const sm = await sharp(site).metadata();
  const b1w = (nm.width || 0) + 70, b1h = (nm.height || 0) + 36;
  const b2w = (sm.width || 0) + 50, b2h = (sm.height || 0) + 22;
  const top1 = Math.round(H4 * 0.74), top2 = top1 + b1h + 14;
  const box = (w: number, h: number) =>
    sharp({ create: { width: w, height: h, channels: 4, background: { r: 20, g: 20, b: 24, alpha: 0.92 } } }).png().toBuffer();
  await sharp({ create: { width: W4, height: H4, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 0 } } })
    .composite([
      { input: await box(b1w, b1h), left: Math.round((W4 - b1w) / 2), top: top1 },
      { input: name, left: Math.round((W4 - (nm.width || 0)) / 2), top: top1 + 18 },
      { input: await box(b2w, b2h), left: Math.round((W4 - b2w) / 2), top: top2 },
      { input: site, left: Math.round((W4 - (sm.width || 0)) / 2), top: top2 + 11 },
    ])
    .png()
    .toFile(file);
}

/**
 * Update 26 — Reels in the CharmChase style: 4:5 (1080×1350), your voice,
 * subtitles phrase by phrase (timed to the pauses in the voice), and a
 * "CharmChase · charmchase.co.uk" plate over the last seconds. The video's
 * own sound is removed. If the voice is longer than the video it's sped up a
 * little (max 1.1×) and then the last frame is held.
 */
export async function render(opts: { video: string; voice: string; script: string; dir: string; music?: string | null }) {
  const { video, voice, script, dir, music } = opts;
  const v = await probe(video);
  const a = await probe(voice);
  if (!v.hasVideo || !v.duration) throw new Error("Couldn't read the video file.");
  if (!a.duration) throw new Error("The voice file is empty.");

  const PLATE = 2.5; // seconds of plate after the voice ends
  const room = Math.max(1, v.duration - VOICE_START - PLATE);
  let tempo = 1;
  if (a.duration > room) tempo = Math.min(1.1, a.duration / room);
  const voiceLen = a.duration / tempo;
  const voiceEnd = VOICE_START + voiceLen;
  const total = Math.max(v.duration, voiceEnd + PLATE);
  const hold = Math.max(0, total - v.duration);

  const segs = (await speechSegments(voice, a.duration)).map(([s, e]) => [s / tempo + VOICE_START, e / tempo + VOICE_START] as [number, number]);
  const timed = timePhrases(phrases(script), segs);

  // Update 28: all subtitles + the plate go in as ONE picture track (a timed list of PNGs).
  // Earlier every subtitle was its own looping input — that ran Vercel out of memory on longer videos.
  const blank = path.join(dir, "blank.png");
  await sharp({ create: { width: 1080, height: 1350, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 0 } } }).png().toFile(blank);
  const plate = path.join(dir, "plate.png");
  await brandPlate(plate);
  const events: { file: string; start: number; end: number }[] = [];
  for (let i = 0; i < timed.length; i++) {
    const f = path.join(dir, "sub" + i + ".png");
    await shadowText(timed[i].text, f);
    const startT = timed[i].start;
    const endT = i + 1 < timed.length ? timed[i + 1].start : timed[i].end + 0.3;
    events.push({ file: f, start: startT, end: Math.max(startT + 0.2, endT) });
  }
  const lastSubEnd = events.length ? events[events.length - 1].end : 0;
  const plateAt = Math.max(voiceEnd + 0.2, lastSubEnd, total - 4);
  events.push({ file: plate, start: plateAt, end: total + 1 });
  const lines: string[] = ["ffconcat version 1.0"];
  let t = 0;
  for (const e of events) {
    const st = Math.max(e.start, t);
    if (st - t > 0.02) {
      lines.push("file '" + blank + "'", "duration " + (st - t).toFixed(3));
    }
    const d = Math.max(0.05, e.end - st);
    lines.push("file '" + e.file + "'", "duration " + d.toFixed(3));
    t = st + d;
  }
  lines.push("file '" + plate + "'"); // the concat format needs the last picture once more
  const list = path.join(dir, "overlay.txt");
  await fs.writeFile(list, lines.join("\n") + "\n");

  const inputs: string[] = ["-i", video, "-i", voice, "-f", "concat", "-safe", "0", "-i", list];
  // Update 193: light background music (picked by the piece's period/style), looped if short.
  if (music) inputs.push("-stream_loop", "-1", "-i", music);
  const chain: string[] = [];
  chain.push(
    "[0:v]scale=w=1080:h=1350:force_original_aspect_ratio=increase:flags=bilinear,crop=w=1080:h=1350,setsar=1,format=yuv420p" +
      (hold > 0 ? ",tpad=stop_mode=clone:stop_duration=" + hold.toFixed(2) : "") +
      ",trim=0:" + total.toFixed(3) + ",setpts=PTS-STARTPTS,fps=" + FPS + "[v0]"
  );
  chain.push("[2:v]fps=" + FPS + ",format=rgba[subs]");
  chain.push("[v0][subs]overlay=0:0:eof_action=repeat:format=auto,format=yuv420p[vout]");
  chain.push(
    "[1:a]aresample=48000," + (tempo > 1.001 ? "atempo=" + tempo.toFixed(3) + "," : "") +
      "adelay=" + Math.round(VOICE_START * 1000) + ":all=1,apad,atrim=0:" + total.toFixed(3) +
      ",afade=t=out:st=" + (total - 0.6).toFixed(2) + ":d=0.6,aformat=sample_fmts=fltp:channel_layouts=stereo" +
      (music ? "[voice]" : "[aout]")
  );
  if (music) {
    // Update 193: the music sits quietly under the voice and dips further while you speak
    // (sidechain compression), comes up a little in the pauses and over the end plate,
    // fades in at the start and out at the end.
    const fadeOut = Math.max(0, total - 2.5);
    chain.push("[voice]asplit=2[vo][vkey]");
    chain.push(
      "[3:a]aresample=48000,aformat=sample_fmts=fltp:channel_layouts=stereo,volume=" + MUSIC_VOLUME +
        ",atrim=0:" + total.toFixed(3) + ",asetpts=PTS-STARTPTS" +
        ",afade=t=in:st=0:d=1.5,afade=t=out:st=" + fadeOut.toFixed(2) + ":d=2.5[mus]"
    );
    chain.push("[mus][vkey]sidechaincompress=threshold=0.02:ratio=8:attack=30:release=500:makeup=1[duck]");
    chain.push("[vo][duck]amix=inputs=2:duration=first:dropout_transition=0:normalize=0,alimiter=limit=0.95[aout]");
  }

  const out = path.join(dir, "reel.mp4");
  const cover = path.join(dir, "cover.jpg");
  await run(
    ["-y", "-hide_banner", "-loglevel", "error", ...inputs,
      "-filter_complex", chain.join(";"),
      "-map", "[vout]", "-map", "[aout]",
      "-c:v", "libx264", "-preset", "veryfast", "-crf", "20", "-profile:v", "high", "-pix_fmt", "yuv420p",
      "-c:a", "aac", "-b:a", "160k", "-ar", "48000", "-movflags", "+faststart", "-threads", "2", "-t", total.toFixed(2), out],
    240_000
  );
  await run(["-y", "-hide_banner", "-loglevel", "error", "-ss", "1", "-i", out, "-frames:v", "1", "-q:v", "3", cover], 20_000);
  return { out, cover, duration: total, tempo, phrases: timed.length };
}
