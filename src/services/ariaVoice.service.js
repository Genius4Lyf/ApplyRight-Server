// ARIA's cheaper voice engine (voice plan stage 2, Dec 2026).
//
// Today's call runs on one realtime speech-to-speech model in the browser. This engine
// does each turn in three cheap steps on our server instead:
//
//   1. speech to text: the clip the user recorded (push to talk, or until a pause),
//      transcribed by ElevenLabs Scribe ($0.20 an hour, ElevenLabs API pricing, Dec 2026);
//   2. ARIA's next line: the SAME call instructions the realtime engine uses, sent to a
//      light text model with the turns of this call, answering in a small JSON shape;
//   3. text to speech: her line spoken by ElevenLabs Flash ($0.04 per 1,000 characters).
//
// The owner picked ElevenLabs over Deepgram on 2026-12-19 for the more natural voice
// (about ₦25 a minute of talking against ₦22).
//
// The call's state lives in memory, keyed by the minute reservation, for as long as the
// reservation can be open. A restart loses it; the client is told (410) and ends the call
// as dropped, and the reservation settles through the usual timer or sweep.
const aiService = require("./ai.service");

class AriaVoiceUnavailableError extends Error {
  constructor(message) {
    super(message);
    this.name = "AriaVoiceUnavailableError";
    this.code = "ARIA_VOICE_UNAVAILABLE";
  }
}

const ELEVEN_BASE = "https://api.elevenlabs.io/v1";
const STT_MODEL = () => process.env.ELEVENLABS_STT_MODEL || "scribe_v3";
// Eleven v4 Turbo: ElevenLabs' expressive model built for live conversation, about the same
// speed (~100 ms) and the same price per character as Flash v2.5, which sounded flat
// (GENIUS, Dec 20 2026: "it sounds ai ish"). ARIA_VOICE_TTS_MODEL on the server overrides it.
const TTS_MODEL = () => process.env.ARIA_VOICE_TTS_MODEL || "eleven_v4_turbo";
// Her voice. Separate from Interview Mode's ELEVENLABS_VOICE_ID so the two can differ;
// falls back to it, then to a stock ElevenLabs voice.
const VOICE_ID = () =>
  process.env.ARIA_VOICE_ID || process.env.ELEVENLABS_VOICE_ID || "21m00Tcm4TlvDq8ikWAM";
// The light model that decides what she says next. gpt-6-luna is the app's light default.
const BRAIN_MODEL = () => process.env.ARIA_VOICE_MODEL || "gpt-6-luna";

const MAX_CLIP_BYTES = 4 * 1024 * 1024;
const MAX_SAY_CHARS = 1200;
// Turns of this call sent back to the model. The call instructions already carry the
// earlier conversation about this role (historyBlock), so this window only needs the
// current exchange.
const WINDOW_TURNS = 16;

const isConfigured = () => !!process.env.ELEVENLABS_API_KEY;

const key = () => {
  const k = process.env.ELEVENLABS_API_KEY;
  if (!k) throw new AriaVoiceUnavailableError("ELEVENLABS_API_KEY not configured");
  return k;
};

// What the realtime prompt says about its tools, translated for a text model. Appended to
// the same instructions, so the interview itself (questions, honesty rules, how to finish)
// is word for word the one the realtime engine runs.
const PIPELINE_BLOCK = `

HOW THIS CALL REACHES YOU
What the person says is transcribed from speech and given to you as text, and what you
write is spoken aloud by a voice. So write exactly what you would SAY: plain spoken
sentences, no lists, no markdown, no stage directions, nothing in brackets.

Answer ONLY with JSON in this shape:
{"say": "<your next words, usually one or two short sentences>", "finish": false}

Wherever these instructions tell you to call finish_interview, do this instead: put your
short goodbye in "say" and set "finish" to true. Set "finish" to true at no other time.
If a message from the app gives you a note, follow it at this turn; never read it aloud.`;

/**
 * Transcribe one recorded clip.
 * @returns {Promise<string>} the words, trimmed ("" for silence)
 */
const transcribe = async ({ buffer, mimeType = "audio/webm", lang }) => {
  if (!buffer || !buffer.length) return "";
  if (buffer.length > MAX_CLIP_BYTES) {
    const err = new Error("Clip too long");
    err.code = "CLIP_TOO_LARGE";
    throw err;
  }
  const form = new FormData();
  form.append("model_id", STT_MODEL());
  const ext = /mpeg|mp3/.test(mimeType)
    ? "mp3"
    : /mp4|m4a|aac/.test(mimeType)
      ? "m4a"
      : /ogg/.test(mimeType)
        ? "ogg"
        : "webm";
  form.append("file", new Blob([buffer], { type: mimeType }), `turn.${ext}`);
  if (lang === "en" || lang === "fr") form.append("language_code", lang);
  form.append("tag_audio_events", "false");
  form.append("timestamps_granularity", "none");

  const res = await fetch(`${ELEVEN_BASE}/speech-to-text`, {
    method: "POST",
    headers: { "xi-api-key": key() },
    body: form,
  });
  if (!res.ok) {
    const detail = await res.text().catch(() => "");
    const err = new Error(`Speech to text failed (${res.status}) ${detail.slice(0, 200)}`);
    err.status = res.status;
    throw err;
  }
  const data = await res.json();
  return String(data?.text || "")
    .replace(/\s+/g, " ")
    .trim();
};

/**
 * Speak one line in ARIA's voice.
 * @returns {Promise<Buffer>} mp3
 */
const synthesize = async ({ text, speed }) => {
  const clean = String(text || "")
    .trim()
    .slice(0, MAX_SAY_CHARS);
  if (!clean) return null;
  const voiceSettings = { stability: 0.45, similarity_boost: 0.75 };
  if (Number.isFinite(speed) && speed > 0) voiceSettings.speed = speed;
  const res = await fetch(
    `${ELEVEN_BASE}/text-to-speech/${encodeURIComponent(VOICE_ID())}?output_format=mp3_44100_64`,
    {
      method: "POST",
      headers: {
        "xi-api-key": key(),
        "Content-Type": "application/json",
        Accept: "audio/mpeg",
      },
      body: JSON.stringify({ text: clean, model_id: TTS_MODEL(), voice_settings: voiceSettings }),
    }
  );
  if (!res.ok) {
    const detail = await res.text().catch(() => "");
    const err = new Error(`Text to speech failed (${res.status}) ${detail.slice(0, 200)}`);
    err.status = res.status;
    throw err;
  }
  return Buffer.from(await res.arrayBuffer());
};

/**
 * Read the model's answer into { say, finish }. Tolerant of a model that ignores the
 * format and answers in prose: that prose is what she says, and the call goes on.
 */
const readLine = (raw) => {
  if (raw && typeof raw === "object") {
    return {
      say: String(raw.say || "")
        .replace(/\s+/g, " ")
        .trim()
        .slice(0, MAX_SAY_CHARS),
      finish: raw.finish === true,
      // The build call's extra fields (ariaBuildCall.service). A per-entry call never asks
      // for them, so they are simply absent there.
      bullets: raw.bullets === true,
      action: raw.action && typeof raw.action === "object" ? raw.action : null,
      lookup: typeof raw.lookup === "string" ? raw.lookup.trim().slice(0, 200) : "",
    };
  }
  const text = String(raw || "").trim();
  try {
    return readLine(JSON.parse(text));
  } catch {
    return {
      say: text.replace(/\s+/g, " ").slice(0, MAX_SAY_CHARS),
      finish: false,
      bullets: false,
      action: null,
      lookup: "",
    };
  }
};

/**
 * ARIA's next line.
 *
 * @param {object} opts
 * @param {string} opts.instructions  the call's instructions (buildAriaLiveInstructions)
 * @param {Array<{who:'user'|'aria', text:string}>} opts.turns  this call so far
 * @param {string[]} [opts.notes]  app notes for this turn (a requirement asked for, time
 *                                 nearly up, read the bullets aloud)
 * @param {number} [opts.maxTokens]
 * @param {object} [opts.meta]
 * @returns {Promise<{say:string, finish:boolean}>}
 */
const nextLine = async ({
  instructions,
  turns = [],
  notes = [],
  maxTokens = 260,
  meta = {},
  // How the answer is shaped. The build call passes its own (actions, bullets, lookup).
  block = PIPELINE_BLOCK,
}) => {
  const noteBlock = notes.filter(Boolean).length
    ? `\n\nNOTES FROM THE APP FOR THIS TURN (never read these aloud):\n${notes
        .filter(Boolean)
        .map((n) => `- ${String(n).slice(0, 2000)}`)
        .join("\n")}`
    : "";
  const window = turns.slice(-WINDOW_TURNS).map((t) => ({
    role: t.who === "aria" ? "assistant" : "user",
    content: t.who === "aria" ? JSON.stringify({ say: t.text, finish: false }) : t.text,
  }));
  // A call opens with ARIA speaking, and some models refuse an empty window.
  if (!window.length || window[window.length - 1].role === "assistant") {
    window.push({
      role: "user",
      content: window.length ? "(The person is listening.)" : "(The call has just connected.)",
    });
  }
  const raw = await aiService.callModel(BRAIN_MODEL(), {
    system: `${instructions}${block}${noteBlock}`,
    messages: window,
    json: true,
    temperature: 0.5,
    maxTokens,
    disableThinking: true,
    meta: { ...meta, operation: meta.operation || "ariaVoiceTurn" },
  });
  return readLine(raw);
};

// ── The calls in progress ──
const sessions = new Map();

const openSession = ({
  reservationId,
  userId,
  instructions,
  lang,
  speed,
  ttlSec,
  build = null,
}) => {
  sessions.set(reservationId, {
    userId: String(userId),
    instructions,
    lang,
    speed,
    turns: [],
    // A build call (ariaBuildCall.service): { draftId, firstName, settings }. Null for a
    // call about one entry.
    build,
    // Where the part of the call being worked on starts in `turns`. Only that part is sent.
    segmentStart: 0,
    greeted: false,
    expiresAt: Date.now() + Math.max(60, ttlSec || 0) * 1000,
  });
  const t = setTimeout(() => sessions.delete(reservationId), Math.max(60, ttlSec || 0) * 1000);
  t.unref?.();
};

const getSession = (reservationId, userId) => {
  const s = sessions.get(reservationId);
  if (!s || s.userId !== String(userId)) return null;
  if (s.expiresAt < Date.now()) {
    sessions.delete(reservationId);
    return null;
  }
  return s;
};

const closeSession = (reservationId) => sessions.delete(reservationId);

module.exports = {
  AriaVoiceUnavailableError,
  isConfigured,
  transcribe,
  synthesize,
  nextLine,
  readLine,
  openSession,
  getSession,
  closeSession,
  PIPELINE_BLOCK,
  MAX_CLIP_BYTES,
  // For tests.
  _sessions: sessions,
};
