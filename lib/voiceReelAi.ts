import "server-only";

// Voice Reels (from Carat & Co): Claude writes the voice-over for a Reel (and the post caption)
// from the piece's details and a few frames of the video, following Artem's
// jewellery description rules. Env: ANTHROPIC_API_KEY (secret), optional
// REELS_AI_MODEL.

export type ReelPiece = {
  name: string;
  description?: string | null;
  price: number; // pence
  category?: string | null;
  era?: string | null;
  metal?: string | null;
  gemstone?: string | null;
  hallmarks?: string | null;
};

export type ReelText = { script: string; caption: string; words: number };

const RULES = `TEXT RULES (from the owner — follow exactly)
- British English, natural human tone, short sentences, no hype.
- Use only facts from the item notes and photos. Never invent dates, makers, provenance or carat weights.
- Jewellery: "genuine" stones; "natural" only if the notes mention a lab report; stone weights "approximately" / "estimated".
- Any story stays general (the era or the style), never a made-up history of this exact piece.
- Every text opens differently.`;

function price(p: number) {
  return `£${(p / 100).toLocaleString("en-GB", { maximumFractionDigits: 2 })}`;
}

export function ai() {
  const key = (process.env.ANTHROPIC_API_KEY || "").trim();
  const model = (process.env.REELS_AI_MODEL || "claude-sonnet-5-5").trim();
  return { key, model };
}

export async function writeReelText(piece: ReelPiece, frames: { t: number; jpeg: Buffer }[], duration: number): Promise<ReelText> {
  const { key, model } = ai();
  if (!key) throw new Error("Add ANTHROPIC_API_KEY in Vercel first (Claude writes the voice-over).");

  // Update 27: the pace of the CharmChase / Carat & Co Reels — about 60 words for 30 seconds.
  const words = Math.max(20, Math.round((duration - 3) * 2.2));

  const notes = [
    `Title: ${piece.name}`,
    `Price: ${price(piece.price)}`,
    piece.category && `Category: ${piece.category}`,
    piece.era && `Period: ${piece.era}`,
    piece.metal && `Metal: ${piece.metal}`,
    piece.gemstone && `Main stone: ${piece.gemstone}`,
    piece.hallmarks && `Marks / notes: ${piece.hallmarks}`,
    piece.description && `Description:\n${piece.description}`,
  ]
    .filter(Boolean)
    .join("\n");

  // Update 27: written in the style of the Reels Artem approved (Georgian bow brooch, sapphire ring).
  const instructions = `You write the voice-over for a ${Math.round(duration)}-second Instagram Reel for CharmChase, an antiques and vintage shop in Evesham, England (furniture, jewellery, silver, ceramics, art, clocks). The owner films the piece turning on a stand; the text is read in his own voice (ElevenLabs) and shown as subtitles phrase by phrase.

${RULES}

STYLE — copy these two approved examples exactly in tone, rhythm and shape:

Example 1 (Georgian bow brooch):
"In the seventeen-hundreds, most of the world's diamonds came from Brazil — and that's exactly where this brooch was found. A Georgian lover's knot, a symbol of love that can't be untied, set with hand-cut rose and flat-cut diamonds. Back then, diamonds were set in silver to look whiter by candlelight. Around two hundred years later, they still glow. Now available at CharmChase."

Example 2 (platinum sapphire three stone ring):
"In the nineteen-twenties, platinum became the jeweller's favourite metal — strong enough to hold stones high, in fine open claws. This three stone ring is a lovely example. A royal blue sapphire, about one carat, between two bright round diamonds of about half a carat each. Pierced scroll shoulders, stamped platinum. Generations later, it still catches every light. Now available at CharmChase."

SHAPE:
1. Open with a short, true, general fact about the era, the style, the stone or the technique — something interesting a listener didn't know. Never the same opening twice; no questions, no "Look at this".
2. Say what this piece is, plainly: what it is made of, how it looks.
3. One or two concrete details from the notes (marks, maker, period, size, approximate weights).
4. A short closing thought linking the past to now ("…they still glow", "…it still catches every light").
5. End with exactly: "Now available at CharmChase."
- About ${words} words (between ${words - 6} and ${words}). Short phrases separated by commas, full stops or a dash — each phrase becomes one subtitle.
- Write everything the way it is spoken: numbers and years in words ("nineteen-twenties", "eighteen carat gold", "about half a carat"), "and" instead of "&".
- No price, no emojis, no hashtags, no "link in bio", no stage directions.
- The frames below are taken at the times shown; mention a detail roughly when it is on screen.

CAPTION for the post (under 900 characters): first line = the piece and the price (${price(piece.price)}); then 2–4 short sentences of facts; then "Insured, tracked UK delivery. Shop: charmchase.co.uk (link in bio)"; then 5 hashtags on the last line, the first one #charmchase.

Answer with JSON only: {"script": "...", "caption": "..."}`;

  const content: unknown[] = [{ type: "text", text: `ITEM NOTES\n${notes}` }];
  for (const f of frames) {
    content.push({ type: "text", text: `Frame at ${f.t}s:` });
    content.push({ type: "image", source: { type: "base64", media_type: "image/jpeg", data: f.jpeg.toString("base64") } });
  }
  content.push({ type: "text", text: instructions });

  async function ask(prev?: string, follow?: string) {
    const msgs: unknown[] = [{ role: "user", content }];
    if (prev && follow) msgs.push({ role: "assistant", content: prev }, { role: "user", content: follow });
    const res = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: { "x-api-key": key, "anthropic-version": "2023-06-01", "content-type": "application/json" },
      body: JSON.stringify({ model, max_tokens: 2000, messages: msgs }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(`Claude: ${data?.error?.message || res.status}`);
    const text = String(
      (data.content || [])
        .filter((c: { type?: string }) => c.type === "text")
        .map((c: { text?: string }) => c.text || "")
        .join("")
    ).trim();
    return { text, stop: String(data.stop_reason || "") };
  }

  let answer = await ask();
  let json = answer.text.match(/\{[\s\S]*\}/);
  if (!json && answer.text) {
    // One more try: ask for the JSON only.
    answer = await ask(answer.text.slice(0, 3000), 'Now give only the JSON object {"script": "...", "caption": "..."} — nothing else.');
    json = answer.text.match(/\{[\s\S]*\}/);
  }
  if (!json)
    throw new Error(
      `Claude didn't return the text (${answer.stop || "no reason"}${answer.text ? `: "${answer.text.slice(0, 160)}"` : ", empty answer"}) — try again.`
    );
  const parsed = JSON.parse(json[0]) as { script?: string; caption?: string };
  const script = String(parsed.script || "").trim();
  const caption = String(parsed.caption || "").trim().slice(0, 2200);
  if (!script) throw new Error("Claude returned an empty voice-over — try again.");
  return { script, caption, words };
}
