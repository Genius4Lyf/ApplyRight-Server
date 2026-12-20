// Aria calls paid in credits (voice plan stage 4, owner's decision 2026-12-19).
//
// 10 credits a minute (raised from 8 on 2026-12-20), billed per 30 seconds. Minutes someone already bought go first; credits
// pay for the rest, held when the call starts and returned for unused 30-second blocks when it
// settles. No free minutes.
const request = require("supertest");
const app = require("../src/app");
const User = require("../src/models/User");
const Transaction = require("../src/models/Transaction");
const DraftCV = require("../src/models/DraftCV");
const ariaLive = require("../src/services/ariaLive.service");
const { settleReservation } = require("../src/controllers/ariaLive.controller");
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
}));
jest.mock("jsonwebtoken");

const userId = "60c72b2f9b1d8b2bad6e1a11";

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

const start = () =>
  request(app)
    .post("/api/aria-live/session")
    .set("Authorization", "Bearer t")
    .send({ section: "experience", lang: "en" });

// The reserve is the update that writes activeReservation; a credit spend is the one that
// takes from `credits`.
const reserveCall = () =>
  User.updateOne.mock.calls.find(([, u]) => u?.$set?.["ariaCall.activeReservation"]);
const spendCall = () => User.updateOne.mock.calls.find(([, u]) => u?.$inc?.credits < 0);

beforeEach(() => {
  jest.clearAllMocks();
  DraftCV.findOne.mockReturnValue({
    select: jest.fn().mockReturnValue({ lean: jest.fn().mockResolvedValue(null) }),
  });
  Transaction.create.mockResolvedValue({});
  ariaLive.buildAriaLiveInstructions.mockReturnValue("be warm");
  ariaLive.mintAriaLiveSession.mockResolvedValue({
    clientSecret: "ek",
    expiresAt: 1800000000,
    model: "m",
    voice: "marin",
  });
  User.updateOne.mockResolvedValue({ modifiedCount: 1 });
});
afterEach(() => jest.clearAllTimers());

describe("starting a call", () => {
  it("pays with credits when no minutes were bought, 5 credits for each 30 seconds", async () => {
    asUser({ secondsRemaining: 0 }, { credits: 100 });
    const res = await start();
    expect(res.status).toBe(200);
    // 100 credits buy 20 blocks (600 s), exactly the 600 s cap, so all 20 blocks are held.
    expect(res.body.reservedSec).toBe(600);
    expect(spendCall()[1].$inc.credits).toBe(-100);
    const [, update] = reserveCall();
    expect(update.$inc["ariaCall.secondsRemaining"]).toBe(-0);
    expect(update.$set["ariaCall.activeReservation"]).toMatchObject({
      reservedSec: 600,
      minutesSec: 0,
      creditsReserved: 100,
    });
  });

  it("uses bought minutes first, and credits only for the rest", async () => {
    asUser({ secondsRemaining: 240 }, { credits: 20 });
    const res = await start();
    // 240 s of minutes + 4 blocks (120 s) of credits.
    expect(res.body.reservedSec).toBe(360);
    expect(spendCall()[1].$inc.credits).toBe(-20);
    expect(reserveCall()[1].$set["ariaCall.activeReservation"]).toMatchObject({
      minutesSec: 240,
      creditsReserved: 20,
    });
  });

  it("spends no credits when bought minutes cover the whole call", async () => {
    asUser({ secondsRemaining: 900 }, { credits: 500 });
    const res = await start();
    expect(res.body.reservedSec).toBe(600);
    expect(spendCall()).toBeUndefined();
  });

  it("refuses with fewer credits than one 30-second block and no minutes", async () => {
    asUser({ secondsRemaining: 0 }, { credits: 3 });
    const res = await start();
    expect(res.status).toBe(402);
    expect(res.body.code).toBe("NO_ARIA_MINUTES");
    expect(ariaLive.mintAriaLiveSession).not.toHaveBeenCalled();
  });

  it("returns the held credits when the call cannot be started", async () => {
    asUser({ secondsRemaining: 0 }, { credits: 40 });
    ariaLive.mintAriaLiveSession.mockRejectedValue(new Error("boom"));
    const res = await start();
    expect(res.status).toBe(502);
    const returned = User.updateOne.mock.calls.find(([, u]) => u?.$inc?.credits > 0);
    expect(returned[1].$inc.credits).toBe(40);
  });
});

describe("settling a call paid partly in credits", () => {
  const reservationId = "res-c";
  const seed = (ar) =>
    asUser({ activeReservation: { reservationId, mode: "paid", ...ar } }, { credits: 0 });

  it("spends minutes first, charges credits per started 30 seconds and returns the rest", async () => {
    // 240 s of minutes and 80 credits (300 s) held; 5 minutes 10 seconds used.
    seed({ reservedSec: 540, minutesSec: 240, creditsReserved: 80 });
    await settleReservation({ userId, reservationId, usedSec: 310 });
    const [, update] = User.updateOne.mock.calls[0];
    // Minutes are used up; 70 s of credit time is 3 blocks (15 credits); 65 come back.
    expect(update.$inc["ariaCall.secondsRemaining"]).toBeUndefined();
    expect(update.$inc.credits).toBe(65);
    expect(Transaction.create).toHaveBeenCalledWith(
      expect.objectContaining({ amount: 65, type: "aria_call" })
    );
  });

  it("returns every credit and the unused minutes for a short call", async () => {
    seed({ reservedSec: 540, minutesSec: 240, creditsReserved: 80 });
    await settleReservation({ userId, reservationId, usedSec: 100 });
    const [, update] = User.updateOne.mock.calls[0];
    expect(update.$inc["ariaCall.secondsRemaining"]).toBe(140);
    expect(update.$inc.credits).toBe(80);
  });

  it("keeps all the credits when the call ran its whole length", async () => {
    seed({ reservedSec: 300, minutesSec: 0, creditsReserved: 40 });
    await settleReservation({ userId, reservationId, usedSec: 300 });
    const [, update] = User.updateOne.mock.calls[0];
    expect(update.$inc).toBeUndefined();
  });

  it("treats a reservation from before credits as all minutes", async () => {
    seed({ reservedSec: 300 });
    await settleReservation({ userId, reservationId, usedSec: 100 });
    const [, update] = User.updateOne.mock.calls[0];
    expect(update.$inc).toEqual({ "ariaCall.secondsRemaining": 200 });
  });
});

describe("what the app is told a call can use", () => {
  it("counts bought minutes plus whole 30-second blocks of credits", async () => {
    jwt.verify.mockReturnValue({ id: userId });
    const doc = {
      _id: userId,
      credits: 30,
      ariaCall: { secondsRemaining: 90 },
      subscription: {},
      liveInterview: {},
    };
    User.findById.mockImplementation(() => {
      const p = Promise.resolve(doc);
      p.select = () => {
        const q = Promise.resolve(doc);
        q.lean = () => Promise.resolve(doc);
        return q;
      };
      return p;
    });
    const res = await request(app).get("/api/billing/entitlement").set("Authorization", "Bearer t");
    expect(res.status).toBe(200);
    // 90 s of minutes + 6 blocks (180 s) of credits.
    expect(res.body.ariaCall).toMatchObject({
      secondsRemaining: 270,
      minutesRemaining: 4,
      boughtSecondsRemaining: 90,
      creditsPerMinute: 10,
    });
  });
});
