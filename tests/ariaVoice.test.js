// ARIA's cheaper voice engine (voice plan stage 2, Dec 2026).
//
// The engine switch, the turn endpoint and the reply parsing. Money is pinned elsewhere
// (ariaLive.test.js): this engine reserves and settles minutes through the same code.
const request = require("supertest");
const app = require("../src/app");
const User = require("../src/models/User");
const Transaction = require("../src/models/Transaction");
const DraftCV = require("../src/models/DraftCV");
const ariaLive = require("../src/services/ariaLive.service");
const ariaVoice = require("../src/services/ariaVoice.service");
const SettingsService = require("../src/services/settings.service");
const jwt = require("jsonwebtoken");

jest.mock("express-rate-limit", () => jest.fn(() => (req, res, next) => next()));
jest.mock("../src/models/SystemSettings");
jest.mock("../src/models/User");
jest.mock("../src/models/Transaction");
jest.mock("../src/models/DraftCV");
jest.mock("../src/services/ariaLive.service");
jest.mock("../src/services/ai.service", () => ({
  inferRoleKeywords: jest.fn(),
  cvDigest: jest.fn(() => ""),
  callModel: jest.fn(),
}));
jest.mock("jsonwebtoken");

const { readLine } = jest.requireActual("../src/services/ariaVoice.service");

const userId = "60c72b2f9b1d8b2bad6e1a11";

const asUser = (ariaCall) => {
  jwt.verify.mockReturnValue({ id: userId });
  const doc = { _id: userId, ariaCall };
  User.findById.mockImplementation(() => ({
    select: () => {
      const p = Promise.resolve(doc);
      p.lean = () => Promise.resolve(doc);
      return p;
    },
  }));
};

let getSpy;
beforeEach(() => {
  jest.clearAllMocks();
  DraftCV.findOne.mockReturnValue({
    select: jest.fn().mockReturnValue({ lean: jest.fn().mockResolvedValue(null) }),
  });
  Transaction.create.mockResolvedValue({});
  ariaLive.buildAriaLiveInstructions.mockReturnValue("be warm");
  ariaLive.mintAriaLiveSession.mockResolvedValue({
    clientSecret: "ek_test_123",
    expiresAt: 1800000000,
    model: "gpt-realtime-2.1-mini",
    voice: "marin",
    maxSessionSec: 120,
  });
  getSpy = jest.spyOn(SettingsService, "get");
  ariaVoice._sessions.clear();
});

afterEach(() => {
  getSpy.mockRestore();
  delete process.env.ELEVENLABS_API_KEY;
  jest.clearAllTimers();
});

const startCall = () =>
  request(app)
    .post("/api/aria-live/session")
    .set("Authorization", "Bearer t")
    .send({ section: "experience", lang: "en" });

describe("choosing the engine", () => {
  it("stays on today's realtime engine by default", async () => {
    asUser({ secondsRemaining: 600 });
    User.updateOne.mockResolvedValue({ modifiedCount: 1 });
    getSpy.mockResolvedValue(undefined);

    const res = await startCall();
    expect(res.status).toBe(200);
    expect(res.body.engine).toBe("realtime");
    expect(ariaLive.mintAriaLiveSession).toHaveBeenCalled();
  });

  it("uses the ElevenLabs engine when admin switches it on and the key is set", async () => {
    process.env.ELEVENLABS_API_KEY = "xi_test";
    asUser({ secondsRemaining: 600 });
    User.updateOne.mockResolvedValue({ modifiedCount: 1 });
    getSpy.mockResolvedValue("pipeline");

    const res = await startCall();
    expect(res.status).toBe(200);
    expect(res.body.engine).toBe("pipeline");
    expect(res.body.reservationId).toBeTruthy();
    expect(res.body.clientSecret).toBeUndefined();
    expect(ariaLive.mintAriaLiveSession).not.toHaveBeenCalled();
    expect(ariaVoice._sessions.has(res.body.reservationId)).toBe(true);
  });

  it("falls back to realtime when the switch is on but no ElevenLabs key is set", async () => {
    asUser({ secondsRemaining: 600 });
    User.updateOne.mockResolvedValue({ modifiedCount: 1 });
    getSpy.mockResolvedValue("pipeline");

    const res = await startCall();
    expect(res.body.engine).toBe("realtime");
  });
});

describe("POST /api/aria-live/turn", () => {
  const rid = "res-1";
  const open = () =>
    ariaVoice.openSession({
      reservationId: rid,
      userId,
      instructions: "be warm",
      lang: "en",
      ttlSec: 600,
    });
  const live = () => asUser({ secondsRemaining: 0, activeReservation: { reservationId: rid } });

  let transcribe;
  let nextLine;
  let synthesize;
  beforeEach(() => {
    transcribe = jest.spyOn(ariaVoice, "transcribe");
    nextLine = jest.spyOn(ariaVoice, "nextLine");
    synthesize = jest.spyOn(ariaVoice, "synthesize");
    synthesize.mockResolvedValue(Buffer.from("mp3"));
  });
  afterEach(() => {
    transcribe.mockRestore();
    nextLine.mockRestore();
    synthesize.mockRestore();
  });

  it("opens the call with ARIA's greeting", async () => {
    live();
    open();
    nextLine.mockResolvedValue({ say: "Hi, I'm ARIA.", finish: false });

    const res = await request(app)
      .post("/api/aria-live/turn")
      .set("Authorization", "Bearer t")
      .field("reservationId", rid)
      .field("greet", "true");

    expect(res.status).toBe(200);
    expect(res.body.ariaText).toBe("Hi, I'm ARIA.");
    expect(res.body.audio).toBe(Buffer.from("mp3").toString("base64"));
    expect(transcribe).not.toHaveBeenCalled();
  });

  it("says her voice failed when her words come back without audio", async () => {
    live();
    open();
    nextLine.mockResolvedValue({ say: "Hi, I'm ARIA.", finish: false });
    synthesize.mockRejectedValue(new Error("Text to speech failed (401)"));
    jest.spyOn(console, "error").mockImplementation(() => {});

    const res = await request(app)
      .post("/api/aria-live/turn")
      .set("Authorization", "Bearer t")
      .field("reservationId", rid)
      .field("greet", "true");

    expect(res.status).toBe(200);
    expect(res.body.ariaText).toBe("Hi, I'm ARIA.");
    expect(res.body.audio).toBeNull();
    expect(res.body.voiceFailed).toBe(true);
    console.error.mockRestore();
  });

  it("transcribes the clip, then answers it", async () => {
    live();
    open();
    transcribe.mockResolvedValue("I ran the till.");
    nextLine.mockResolvedValue({ say: "What else?", finish: false });

    const res = await request(app)
      .post("/api/aria-live/turn")
      .set("Authorization", "Bearer t")
      .field("reservationId", rid)
      .attach("audio", Buffer.from("clip"), { filename: "a.webm", contentType: "audio/webm" });

    expect(res.status).toBe(200);
    expect(res.body.userText).toBe("I ran the till.");
    expect(res.body.ariaText).toBe("What else?");
    const sent = nextLine.mock.calls[0][0];
    expect(sent.turns).toEqual([
      { who: "user", text: "I ran the till." },
      { who: "aria", text: "What else?" },
    ]);
  });

  it("answers nothing for a silent clip", async () => {
    live();
    open();
    transcribe.mockResolvedValue("");

    const res = await request(app)
      .post("/api/aria-live/turn")
      .set("Authorization", "Bearer t")
      .field("reservationId", rid)
      .attach("audio", Buffer.from("x"), { filename: "a.webm", contentType: "audio/webm" });

    expect(res.body).toEqual({
      userText: "",
      ariaText: "",
      finish: false,
      audio: null,
      heard: false,
    });
    expect(nextLine).not.toHaveBeenCalled();
  });

  it("says her hearing failed when speech to text refuses the clip", async () => {
    live();
    open();
    const err = new Error("Speech to text failed (401) missing_permissions");
    err.status = 401;
    transcribe.mockRejectedValue(err);
    jest.spyOn(console, "error").mockImplementation(() => {});

    const res = await request(app)
      .post("/api/aria-live/turn")
      .set("Authorization", "Bearer t")
      .field("reservationId", rid)
      .attach("audio", Buffer.from("x"), { filename: "a.webm", contentType: "audio/webm" });

    expect(res.status).toBe(502);
    expect(res.body.code).toBe("HEARING_FAILED");
    expect(res.body.sttStatus).toBe(401);
    expect(nextLine).not.toHaveBeenCalled();
    console.error.mockRestore();
  });

  it("refuses a turn on a call that is not this user's live reservation", async () => {
    asUser({ activeReservation: { reservationId: "someone-else" } });
    open();
    const res = await request(app)
      .post("/api/aria-live/turn")
      .set("Authorization", "Bearer t")
      .field("reservationId", rid)
      .field("greet", "true");
    expect(res.status).toBe(410);
  });

  it("reads aloud on hold without ever finishing the call", async () => {
    live();
    open();
    nextLine.mockResolvedValue({ say: "Taught maths. Set weekly tests.", finish: true });
    const res = await request(app)
      .post("/api/aria-live/turn")
      .set("Authorization", "Bearer t")
      .field("reservationId", rid)
      .field("notes", JSON.stringify(["Read these aloud"]));
    expect(res.body.finish).toBe(false);
    expect(nextLine.mock.calls[0][0].notes).toEqual(["Read these aloud"]);
  });
});

describe("reading the model's answer", () => {
  it("takes the JSON shape", () => {
    expect(readLine({ say: " Hello  there ", finish: true })).toMatchObject({
      say: "Hello there",
      finish: true,
    });
  });
  it("treats prose as what she says, and never as finishing", () => {
    expect(readLine("Tell me more.")).toMatchObject({ say: "Tell me more.", finish: false });
  });
  it("only a literal true finishes", () => {
    expect(readLine({ say: "Bye", finish: "true" }).finish).toBe(false);
  });
});
