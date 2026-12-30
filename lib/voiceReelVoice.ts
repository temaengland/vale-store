import "server-only";

// Voice Reels (from Carat & Co): turns the Reel text into speech in Artem's cloned voice
// ("Tim CharmChase") on ElevenLabs. Env: ELEVENLABS_API_KEY (secret; the key
// only needs Text to Speech + Voices: Read), optional ELEVENLABS_VOICE
// (voice name or voice ID) and ELEVENLABS_MODEL.

const API = "https://api.elevenlabs.io/v1";

function key() {
  return (process.env.ELEVENLABS_API_KEY || "").trim();
}

export function voiceConfigured() {
  return Boolean(key());
}

let cachedVoice: { wanted: string; id: string } | null = null;

async function voiceId() {
  const wanted = (process.env.ELEVENLABS_VOICE || "Tim CharmChase").trim();
  if (/^[A-Za-z0-9]{20}$/.test(wanted)) return wanted; // already an ID
  if (cachedVoice?.wanted === wanted) return cachedVoice.id;
  const res = await fetch(`${API}/voices`, { headers: { "xi-api-key": key() }, cache: "no-store" });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`ElevenLabs: ${data?.detail?.message || data?.detail || res.status}`);
  const voices = (data.voices || []) as { voice_id: string; name: string }[];
  const v =
    voices.find((x) => x.name.toLowerCase() === wanted.toLowerCase()) ||
    voices.find((x) => x.name.toLowerCase().includes(wanted.toLowerCase()));
  if (!v) throw new Error(`ElevenLabs: voice "${wanted}" not found in your account.`);
  cachedVoice = { wanted, id: v.voice_id };
  return v.voice_id;
}

/** MP3 of `text` in Artem's voice. */
export async function speak(text: string): Promise<Buffer> {
  if (!key()) throw new Error("Add ELEVENLABS_API_KEY in Vercel first (your voice for the Reel).");
  const id = await voiceId();
  // Update 26: the same model and settings as in the ElevenLabs app (Eleven v4, stability 50, similarity 75).
  const model = (process.env.ELEVENLABS_MODEL || "eleven_v4").trim();
  const res = await fetch(`${API}/text-to-speech/${id}?output_format=mp3_44100_128`, {
    method: "POST",
    headers: { "xi-api-key": key(), "content-type": "application/json", accept: "audio/mpeg" },
    body: JSON.stringify({
      text,
      model_id: model,
      voice_settings: { stability: 0.5, similarity_boost: 0.75 },
    }),
  });
  if (!res.ok) {
    const data = await res.json().catch(() => ({}));
    const d = data?.detail;
    throw new Error(`ElevenLabs: ${(typeof d === "string" ? d : d?.message) || res.status}`);
  }
  return Buffer.from(await res.arrayBuffer());
}
