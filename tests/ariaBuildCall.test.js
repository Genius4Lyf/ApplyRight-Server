// ARIA voice mode stage 3: one call that builds the whole CV (Dec 2026).
//
// The door (greeting, any order, the skills rule), the actions the app is handed, the
// per-entry interview reused inside the longer call, the bullets hold, sending only the
// part being worked on, and looking back through the call.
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
  cvDigest: jest.fn(() => "digest"),
  callModel: jest.fn(),
}));
jest.mock("jsonwebtoken");

const buildCall = jest.requireActual("../src/services/ariaBuildCall.service");

const userId = "60c72b2f9b1d8b2bad6e1a11";
const rid = "build-1";

const asUser = (ariaCall, extra = {}) => {
  jwt.verify.mockReturnValue({ id: userId });
  const doc = { _id: userId, ariaCall, ...extra };
  User.findById.mockImplementation(() => ({
    select: () => {
      const p = Promise.resolve(doc);
      p.lean = () => Promise.resolve(doc);
      return p;
    },
  }));
};

const draftWith = (draft) =>
  DraftCV.findOne.mockReturnValue({
    select: jest.fn().mockReturnValue({ lean: jest.fn().mockResolvedValue(draft) }),
  });

let getSpy;
beforeEach(() => {
  jest.clearAllMocks();
  draftWith(null);
  Transaction.create.mockResolvedValue({});
  ariaLive.buildAriaLiveInstructions.mockReturnValue("ENTRY INTERVIEW");
  getSpy = jest.spyOn(SettingsService, "get");
  ariaVoice._sessions.clear();
});
afterEach(() => {
  getSpy.mockRestore();
  delete process.env.ELEVENLABS_API_KEY;
  jest.clearAllTimers();
});

describe("starting a whole-CV call", () => {
  const start = () =>
    request(app)
      .post("/api/aria-live/session")
      .set("Authorization", "Bearer t")
      .send({ section: "cv", draftId: "d1", lang: "en" });

  it("refuses, before reserving anything, when the cheaper engine is off", async () => {
    asUser({ secondsRemaining: 600 });
    getSpy.mockResolvedValue("realtime");
    const res = await start();
    expect(res.status).toBe(409);
    expect(res.body.code).toBe("BUILD_CALL_UNAVAILABLE");
    expect(User.updateOne).not.toHaveBeenCalled();
  });

  it("reserves minutes and opens a build session with their first name", async () => {
    process.env.ELEVENLABS_API_KEY = "xi";
    getSpy.mockResolvedValue("pipeline");
    asUser({ secondsRemaining: 600 }, { firstName: "Tolu" });
    User.updateOne.mockResolvedValue({ modifiedCount: 1 });
    draftWith({ careerStage: "grad" });

    const res = await start();
    expect(res.status).toBe(200);
    expect(res.body.engine).toBe("pipeline");
    const session = ariaVoice._sessions.get(res.body.reservationId);
    expect(session.build).toMatchObject({ draftId: "d1", firstName: "Tolu", careerStage: "grad" });
    expect(ariaLive.mintAriaLiveSession).not.toHaveBeenCalled();
  });

  it("tells the app whether the whole-CV call is on", async () => {
    asUser({});
    getSpy.mockResolvedValue("realtime");
    let res = await request(app).get("/api/aria-live/engine").set("Authorization", "Bearer t");
    expect(res.body).toEqual({ engine: "realtime", buildCall: false, calls: true });

    process.env.ELEVENLABS_API_KEY = "xi";
    getSpy.mockResolvedValue("pipeline");
    res = await request(app).get("/api/aria-live/engine").set("Authorization", "Bearer t");
    expect(res.body).toEqual({ engine: "pipeline", buildCall: true, calls: true });

    getSpy.mockResolvedValue("off");
    res = await request(app).get("/api/aria-live/engine").set("Authorization", "Bearer t");
    expect(res.body).toEqual({ engine: "off", buildCall: false, calls: false });
  });

  it("starts no call of any kind when calls are switched off", async () => {
    process.env.ELEVENLABS_API_KEY = "xi";
    getSpy.mockResolvedValue("off");
    asUser({ secondsRemaining: 600 });
    for (const section of ["cv", "experience"]) {
      const res = await request(app)
        .post("/api/aria-live/session")
        .set("Authorization", "Bearer t")
        .send({ section, draftId: "d1", lang: "en" });
      expect(res.status).toBe(403);
      expect(res.body.code).toBe("CALLS_OFF");
    }
    expect(User.updateOne).not.toHaveBeenCalled();
    expect(ariaLive.mintAriaLiveSession).not.toHaveBeenCalled();
  });
});

describe("turns of a whole-CV call", () => {
  const open = () =>
    ariaVoice.openSession({
      reservationId: rid,
      userId,
      instructions: "",
      lang: "en",
      ttlSec: 600,
      build: { draftId: "d1", firstName: "Tolu", careerStage: "", settings: {} },
    });
  const live = () => asUser({ activeReservation: { reservationId: rid } });

  let transcribe;
  let nextLine;
  let synthesize;
  beforeEach(() => {
    transcribe = jest.spyOn(ariaVoice, "transcribe");
    nextLine = jest.spyOn(ariaVoice, "nextLine");
    synthesize = jest.spyOn(ariaVoice, "synthesize").mockResolvedValue(Buffer.from("mp3"));
  });
  afterEach(() => {
    transcribe.mockRestore();
    nextLine.mockRestore();
    synthesize.mockRestore();
  });

  const turn = (fields = {}, clip = null) => {
    let r = request(app)
      .post("/api/aria-live/turn")
      .set("Authorization", "Bearer t")
      .field("reservationId", rid);
    for (const [k, v] of Object.entries(fields)) r = r.field(k, v);
    if (clip)
      r = r.attach("audio", Buffer.from(clip), { filename: "a.webm", contentType: "audio/webm" });
    return r;
  };

  it("greets them by name at the door, with what is on the CV", async () => {
    live();
    open();
    draftWith({ experience: [{ title: "Teacher", company: "GSS Ikeja" }], projects: [] });
    nextLine.mockResolvedValue({ say: "Hi Tolu, I'm ARIA.", action: null });

    const res = await turn({ greet: "true" });
    expect(res.status).toBe(200);
    const sent = nextLine.mock.calls[0][0];
    expect(sent.instructions).toContain("Tolu");
    expect(sent.instructions).toContain("Teacher at GSS Ikeja");
    expect(sent.instructions).toContain("HOW TO OPEN");
    expect(sent.block).toBe(buildCall.PIPELINE_BUILD_BLOCK);
    expect(res.body).toMatchObject({
      ariaText: "Hi Tolu, I'm ARIA.",
      action: null,
      bullets: false,
    });
  });

  it("hands the app a confirmed entry, and moves the call onto it", async () => {
    live();
    open();
    transcribe.mockResolvedValue("Yes, that's right.");
    nextLine.mockResolvedValue({
      say: "Saved. Tell me what you actually did there.",
      action: {
        type: "start_entry",
        section: "experience",
        title: "Corps member, teacher",
        company: "GSS Ikeja",
        startDate: "March 2023",
        endDate: "Feb 2024",
        entryType: "nysc",
      },
    });

    const res = await turn({}, "clip");
    expect(res.body.action).toEqual({
      type: "start_entry",
      section: "experience",
      fields: {
        title: "Corps member, teacher",
        company: "GSS Ikeja",
        startDate: "March 2023",
        endDate: "Feb 2024",
        isCurrent: false,
        entryType: "internship",
      },
    });
    // Only her question about the new entry is carried into its part of the call.
    const session = ariaVoice._sessions.get(rid);
    expect(session.turns.slice(session.segmentStart)).toEqual([
      { who: "aria", text: "Saved. Tell me what you actually did there." },
    ]);
  });

  it("runs the per-entry interview once the app says an entry is open, and holds for bullets", async () => {
    live();
    open();
    draftWith({
      experience: [
        { _sortId: "e1", title: "Teacher", company: "GSS Ikeja", entryType: "internship" },
      ],
    });
    transcribe.mockResolvedValue("That's everything.");
    nextLine.mockResolvedValue({ say: "Writing your bullets now.", bullets: true });

    const res = await turn(
      { focus: JSON.stringify({ section: "experience", sortId: "e1" }) },
      "clip"
    );
    expect(ariaLive.buildAriaLiveInstructions).toHaveBeenCalledWith(
      expect.objectContaining({
        section: "experience",
        entryTitle: "Teacher",
        entryCompany: "GSS Ikeja",
      })
    );
    expect(nextLine.mock.calls[0][0].instructions).toContain("THIS ENTRY IS PART OF A LONGER CALL");
    expect(res.body.bullets).toBe(true);
    expect(res.body.finish).toBe(false);
  });

  it("never holds for bullets at the door", async () => {
    live();
    open();
    transcribe.mockResolvedValue("Hi");
    nextLine.mockResolvedValue({ say: "Where shall we start?", bullets: true });
    const res = await turn({}, "clip");
    expect(res.body.bullets).toBe(false);
  });

  it("starts the next part fresh once the app says the last one was saved", async () => {
    live();
    open();
    const session = ariaVoice._sessions.get(rid);
    session.turns.push({ who: "aria", text: "old" }, { who: "user", text: "old answer" });
    transcribe.mockResolvedValue("Education next.");
    nextLine.mockResolvedValue({ say: "Sure. What did you study?" });

    await turn({ reset: "true" }, "clip");
    expect(nextLine.mock.calls[0][0].turns).toEqual([{ who: "user", text: "Education next." }]);
  });

  it("looks back through the whole call when she asks to", async () => {
    live();
    open();
    const session = ariaVoice._sessions.get(rid);
    session.turns.push({ who: "user", text: "My supervisor was Mrs Adeyemi." });
    session.segmentStart = 1;
    transcribe.mockResolvedValue("Who was it again?");
    nextLine
      .mockResolvedValueOnce({ say: "", lookup: "supervisor" })
      .mockResolvedValueOnce({ say: "Mrs Adeyemi, right?" });

    const res = await turn({}, "clip");
    expect(nextLine).toHaveBeenCalledTimes(2);
    expect(nextLine.mock.calls[1][0].notes.join(" ")).toContain("Mrs Adeyemi");
    expect(res.body.ariaText).toBe("Mrs Adeyemi, right?");
  });

  it("drops an entry that is missing what the CV needs", async () => {
    live();
    open();
    transcribe.mockResolvedValue("yes");
    nextLine.mockResolvedValue({
      say: "Saved.",
      action: { type: "start_entry", section: "experience", title: "Teacher" },
    });
    const res = await turn({}, "clip");
    expect(res.body.action).toBeNull();
  });
});

describe("checking actions", () => {
  const { sanitizeAction } = buildCall;
  it("keeps a project with a known type, and defaults an unknown one", () => {
    expect(
      sanitizeAction({
        type: "start_entry",
        section: "project",
        title: "Solar dryer",
        entryType: "school",
      })
    ).toEqual({
      type: "start_entry",
      section: "project",
      fields: { title: "Solar dryer", entryType: "course" },
    });
    expect(
      sanitizeAction({ type: "start_entry", section: "project", title: "App", entryType: "x" })
        .fields.entryType
    ).toBe("personal");
  });
  it("needs degree, school and date for education", () => {
    expect(sanitizeAction({ type: "start_entry", section: "education", degree: "BSc" })).toBeNull();
    expect(
      sanitizeAction({
        type: "start_entry",
        section: "education",
        degree: "BSc Physics",
        school: "UNILAG",
        graduationDate: "2022",
      }).fields
    ).toEqual({ degree: "BSc Physics", school: "UNILAG", graduationDate: "2022", cgpa: "" });
  });
  it("takes certifications and the two sections written in the chat", () => {
    expect(sanitizeAction({ type: "add_certification", name: "CCNA", issuer: "Cisco" })).toEqual({
      type: "add_certification",
      fields: { name: "CCNA", issuer: "Cisco", date: "" },
    });
    expect(sanitizeAction({ type: "open_section", section: "skills" })).toEqual({
      type: "open_section",
      section: "skills",
    });
    expect(sanitizeAction({ type: "open_section", section: "education" })).toBeNull();
    expect(sanitizeAction({ type: "delete_everything" })).toBeNull();
  });
});

describe("the door's instructions", () => {
  it("carries the skills rule and never greets twice", () => {
    const first = buildCall.buildDoorInstructions({ firstName: "Tolu", status: "x" });
    expect(first).toContain("Skills come from their work, education and projects");
    expect(first).toContain("HOW TO OPEN");
    const later = buildCall.buildDoorInstructions({
      firstName: "Tolu",
      status: "x",
      greeted: true,
    });
    expect(later).not.toContain("HOW TO OPEN");
    expect(later).toContain("Never greet or introduce yourself again");
  });
});
