"use client";

import { useEffect, useRef, useState } from "react";

// Update 24: Items → "Reel". Your video + your voice (ElevenLabs) → Instagram Reel.
// 1. choose the video → Claude writes the voice-over and the caption
// 2. "Make Reel with my voice" → preview
// 3. "Post as Reel" → Instagram. All video files are deleted after posting
//    (or when the window is closed without posting).

export type VoiceReelPosted = { mediaId: string; permalink?: string; at: string };

const MAX_MB = 300; // update 192: big phone videos are trimmed to 30 s and compressed on the server

async function act(action: string, extra: Record<string, unknown>) {
  const r = await fetch("/api/admin/voice-reels", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ action, ...extra }),
  });
  const d = await r.json().catch(() => ({}));
  if (!r.ok || d.error)
    throw new Error(
      d.error ||
        (r.status === 500 || r.status === 504
          ? "The server stopped while making the video (time or memory). Try again — if it repeats, use a shorter video."
          : `Error ${r.status}`)
    );
  return d;
}

function putWithProgress(url: string, file: File, onProgress: (p: number) => void) {
  return new Promise<void>((resolve, reject) => {
    const x = new XMLHttpRequest();
    x.open("PUT", url);
    x.setRequestHeader("Content-Type", file.type || "video/mp4");
    x.upload.onprogress = (e) => e.lengthComputable && onProgress(Math.round((e.loaded / e.total) * 100));
    x.onload = () => {
      if (x.status >= 200 && x.status < 300) return resolve();
      // Update 192: say what went wrong instead of only the code.
      const tooBig = x.status === 413 || /too large|maximum allowed size|EntityTooLarge/i.test(x.responseText || "");
      reject(
        new Error(
          tooBig
            ? `This video (${(file.size / 1048576).toFixed(0)} MB) is bigger than the storage allows. Film in 1080p (not 4K) or a shorter clip.`
            : `Upload failed (${x.status}). Try again.`
        )
      );
    };
    x.onerror = () => reject(new Error("Upload failed — check your connection."));
    x.send(file);
  });
}

type Step = "choose" | "uploading" | "writing" | "text" | "building" | "preview" | "posting" | "done";

export default function VoiceReelModal({
  item,
  username,
  posted,
  onClose,
  onPosted,
}: {
  item: { id: string; name: string };
  username?: string;
  posted?: VoiceReelPosted;
  onClose: () => void;
  onPosted: (info: VoiceReelPosted) => void;
}) {
  const [step, setStep] = useState<Step>("choose");
  const [progress, setProgress] = useState(0);
  const [error, setError] = useState("");
  const [script, setScript] = useState("");
  const [caption, setCaption] = useState("");
  const [duration, setDuration] = useState(0);
  const [target, setTarget] = useState(0);
  const [preview, setPreview] = useState("");
  const [builtScript, setBuiltScript] = useState("");
  const [done, setDone] = useState<VoiceReelPosted | null>(null);
  const [tagLine, setTagLine] = useState(""); // update 194
  const fileRef = useRef<HTMLInputElement>(null);
  const finalRef = useRef<HTMLInputElement>(null);
  const voiceRef = useRef<HTMLInputElement>(null);
  const [ownVoice, setOwnVoice] = useState("");
  const cancelled = useRef(false);
  useEffect(() => () => void (cancelled.current = true), []);

  const busy = ["uploading", "writing", "building", "posting"].includes(step);
  const words = script.trim() ? script.trim().split(/\s+/).length : 0;

  async function choose(file: File) {
    setError("");
    if (file.size > MAX_MB * 1024 * 1024) {
      setError(`This video is ${(file.size / 1048576).toFixed(0)} MB — the limit is ${MAX_MB} MB. Film in 1080p (not 4K) or a shorter clip.`);
      return;
    }
    try {
      setStep("uploading");
      setProgress(0);
      const { url } = await act("upload", { productId: item.id, filename: file.name });
      await putWithProgress(url, file, setProgress);
      setStep("writing");
      const d = await act("script", { productId: item.id });
      setScript(d.script);
      setCaption(d.caption);
      setDuration(d.duration);
      setTarget(d.words);
      setStep("text");
    } catch (e) {
      setError(e instanceof Error ? e.message : "Something went wrong.");
      setStep("choose");
    }
  }

  // Update 26: a finished Reel (already with voice and subtitles) — upload and post as it is.
  async function chooseFinal(file: File) {
    setError("");
    if (file.size > MAX_MB * 1024 * 1024) {
      setError(`This video is ${(file.size / 1048576).toFixed(0)} MB — the limit is ${MAX_MB} MB.`);
      return;
    }
    try {
      setStep("uploading");
      setProgress(0);
      const { url } = await act("upload", { productId: item.id, filename: file.name });
      await putWithProgress(url, file, setProgress);
      setStep("building");
      const d = await act("ready", { productId: item.id });
      setPreview(`${d.previewUrl}?v=${Date.now()}`);
      setScript("");
      setBuiltScript("");
      setStep("preview");
    } catch (e) {
      setError(e instanceof Error ? e.message : "Something went wrong.");
      setStep("choose");
    }
  }

  // Update 26: your own voice file from the ElevenLabs app instead of the automatic voice.
  async function chooseVoice(file: File) {
    setError("");
    try {
      const { url } = await act("voice-upload", { productId: item.id, filename: file.name });
      await putWithProgress(url, file, () => {});
      setOwnVoice(file.name);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Voice upload failed.");
    }
  }

  async function build() {
    setError("");
    setStep("building");
    try {
      const d = await act("build", { productId: item.id, script, caption, ownVoice: Boolean(ownVoice) });
      setPreview(`${d.previewUrl}?v=${Date.now()}`);
      setBuiltScript(script);
      setStep("preview");
    } catch (e) {
      setError(e instanceof Error ? e.message : "Couldn't make the Reel.");
      setStep(preview ? "preview" : "text");
    }
  }

  async function post() {
    if (posted && !confirm("This piece already has a Reel on Instagram. Post another one?")) return;
    setError("");
    setStep("posting");
    try {
      await act("publish", { productId: item.id, caption });
      // Instagram needs a little while to process the video.
      for (let i = 0; i < 60 && !cancelled.current; i++) {
        await new Promise((r) => setTimeout(r, 5000));
        const d = await act("check", { productId: item.id });
        if (d.status === "posted") {
          const info = { mediaId: d.mediaId, permalink: d.permalink, at: d.at };
          setTagLine(d.tagged ? "Product tagged ✓ — tap the post on Instagram to shop it." : d.tagNote ? `Not tagged: ${d.tagNote}` : "");
          setDone(info);
          onPosted(info);
          setStep("done");
          return;
        }
      }
      throw new Error("Instagram is still processing — check the account in a few minutes.");
    } catch (e) {
      setError(e instanceof Error ? e.message : "Posting failed.");
      setStep("preview");
    }
  }

  async function close() {
    if (busy) return;
    if (step !== "done" && step !== "choose") {
      if (!confirm("Close without posting? The video and the Reel will be deleted.")) return;
      act("discard", { productId: item.id }).catch(() => {});
    }
    onClose();
  }

  return (
    <div className="fixed inset-0 z-50 flex items-end justify-center bg-black/40 p-0 sm:items-center sm:p-4" onClick={close}>
      <div
        className="max-h-[94vh] w-full max-w-lg overflow-y-auto rounded-t-2xl bg-white p-5 sm:rounded-2xl"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-start justify-between gap-3">
          <div className="min-w-0">
            <h2 className="font-medium">Instagram Reel — your video, your voice</h2>
            <p className="truncate text-xs text-muted">
              {username ? `@${username}` : "Instagram"} · {item.name}
            </p>
          </div>
          <button onClick={close} disabled={busy} className="text-xl leading-none text-muted" aria-label="Close">
            ×
          </button>
        </div>

        {posted && step === "choose" && (
          <p className="mt-3 rounded-md bg-amber-50 px-3 py-2 text-xs text-amber-800">
            A Reel was posted on {new Date(posted.at).toLocaleDateString("en-GB")}
            {posted.permalink && (
              <>
                {" — "}
                <a href={posted.permalink} target="_blank" rel="noreferrer" className="underline">
                  view it
                </a>
              </>
            )}
          </p>
        )}

        {step === "choose" && (
          <div className="mt-4 text-sm">
            <p className="text-muted">
              Choose the video of this piece (vertical, up to {MAX_MB} MB). Longer than 30 seconds? It is trimmed to 30 s automatically. Claude writes the voice-over to fit
              it, then it&apos;s read in your voice.
            </p>
            <input
              ref={fileRef}
              type="file"
              accept="video/mp4,video/quicktime,video/*"
              className="hidden"
              onChange={(e) => e.target.files?.[0] && choose(e.target.files[0])}
            />
            <input
              ref={finalRef}
              type="file"
              accept="video/mp4,video/quicktime,video/*"
              className="hidden"
              onChange={(e) => e.target.files?.[0] && chooseFinal(e.target.files[0])}
            />
            <div className="mt-3 flex flex-wrap items-center gap-3">
              <button onClick={() => fileRef.current?.click()} className="rounded-md bg-ink px-5 py-2 text-white">
                Choose video…
              </button>
              <button onClick={() => finalRef.current?.click()} className="rounded-md border border-border-strong px-4 py-2">
                Post a finished Reel…
              </button>
            </div>
            <p className="mt-2 text-xs text-muted">&ldquo;Post a finished Reel&rdquo; — a video that already has the voice and subtitles.</p>
          </div>
        )}

        {step === "uploading" && <p className="mt-5 text-sm">Uploading the video… {progress}%</p>}
        {step === "writing" && <p className="mt-5 text-sm">Claude is watching the video and writing the voice-over…</p>}

        {(step === "text" || step === "building" || step === "preview" || step === "posting") && (
          <div className="mt-4 space-y-3 text-sm">
            {step === "preview" || step === "posting" ? (
              // eslint-disable-next-line jsx-a11y/media-has-caption
              <video src={preview} controls playsInline className="mx-auto max-h-[52vh] rounded-md bg-black" />
            ) : null}

            {(step === "text" || script) && (
            <div>
              <label className="block text-xs text-muted">
                Voice-over — {words} words (about {target} fit {Math.round(duration)} s). Edit anything.
              </label>
              <textarea
                value={script}
                onChange={(e) => setScript(e.target.value)}
                rows={6}
                disabled={busy}
                className="mt-1 w-full rounded-md border border-border-strong px-3 py-2 text-sm"
              />
              <input
                ref={voiceRef}
                type="file"
                accept="audio/*,.mp3,.m4a,.wav"
                className="hidden"
                onChange={(e) => e.target.files?.[0] && chooseVoice(e.target.files[0])}
              />
              <p className="mt-1 text-xs text-muted">
                {ownVoice ? (
                  <>Your voice file: {ownVoice} ✓ — it will be used instead of the automatic voice.</>
                ) : (
                  <>
                    Voice: automatic (ElevenLabs, Tim CharmChase, Eleven v4).{" "}
                    <button type="button" onClick={() => voiceRef.current?.click()} disabled={busy} className="underline">
                      Use my own mp3 instead
                    </button>
                  </>
                )}
              </p>
            </div>
            )}
            <div>
              <label className="block text-xs text-muted">Caption under the Reel</label>
              <textarea
                value={caption}
                onChange={(e) => setCaption(e.target.value)}
                rows={5}
                disabled={busy}
                className="mt-1 w-full rounded-md border border-border-strong px-3 py-2 text-sm"
              />
              <p className={`text-xs ${caption.length > 2200 ? "text-red-600" : "text-muted"}`}>{caption.length}/2200</p>
            </div>

            {step === "building" && <p>Recording your voice and making the Reel… (up to a minute or two)</p>}
            {step === "posting" && <p>Posting to Instagram… Instagram is processing the video (usually under a minute).</p>}

            <div className="flex flex-wrap items-center gap-3">
              {step === "text" && (
                <button onClick={build} disabled={!script.trim()} className="rounded-md bg-ink px-5 py-2 text-white disabled:opacity-50">
                  Make Reel with my voice
                </button>
              )}
              {step === "preview" && (
                <>
                  <button
                    onClick={post}
                    disabled={caption.length > 2200 || script !== builtScript || !caption.trim()}
                    className="rounded-md bg-ink px-5 py-2 text-white disabled:opacity-50"
                    title={script !== builtScript ? "You changed the text — make the Reel again first" : ""}
                  >
                    Post as Reel
                  </button>
                  {builtScript && (
                    <button onClick={build} className="rounded-md border border-border-strong px-4 py-2">
                      {script !== builtScript ? "Make again with new text" : "Make again"}
                    </button>
                  )}
                </>
              )}
              {!busy && (
                <button onClick={close} className="text-muted">
                  Discard
                </button>
              )}
            </div>
          </div>
        )}

        {step === "done" && done && (
          <div className="mt-6 space-y-4 text-sm">
            <p className="rounded-md bg-green-50 px-3 py-2 text-green-800">Reel posted ✓ — the video files have been deleted from the site.</p>
            {tagLine && <p className="text-xs text-muted">{tagLine}</p>}
            {done.permalink && (
              <a href={done.permalink} target="_blank" rel="noreferrer" className="block underline">
                Open the Reel
              </a>
            )}
            <button onClick={onClose} className="rounded-md bg-ink px-5 py-2 text-white">
              Done
            </button>
          </div>
        )}

        {error && <p className="mt-3 rounded-md bg-red-50 px-3 py-2 text-sm text-red-700">{error}</p>}
      </div>
    </div>
  );
}
