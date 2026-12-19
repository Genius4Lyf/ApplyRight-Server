// The 5-pass download bundle (owner's decision, 2026-12-19): ₦1,000 for five passes,
// shown against ₦2,500 struck through, with the single pass shown as ₦200 against ₦500.
process.env.FLW_SECRET_HASH = "test-secret-hash";

const request = require("supertest");
const app = require("../src/app");
const User = require("../src/models/User");
const Payment = require("../src/models/Payment");
const SystemSettings = require("../src/models/SystemSettings");
const flutterwave = require("../src/services/flutterwave.service");
const subscription = require("../src/services/subscription.service");
const { CATALOG, getItem } = require("../src/config/catalog");
const jwt = require("jsonwebtoken");
const logger = require("../src/utils/logger");

const NG_IP = "105.112.0.1";
const US_IP = "8.8.8.8";

jest.mock("express-rate-limit", () => jest.fn(() => (req, res, next) => next()));
jest.mock("../src/models/User");
jest.mock("../src/models/Payment");
jest.mock("../src/models/Transaction");
jest.mock("../src/models/SystemSettings");
jest.mock("../src/services/flutterwave.service");
jest.mock("jsonwebtoken");

const mockUserId = "60c72b2f9b1d8b2bad6e1a11";
const mockUser = { _id: mockUserId, id: mockUserId, email: "u@example.com", credits: 5 };

describe("download pass catalog", () => {
  it("sells five passes for ₦1,000 against a ₦2,500 list price", () => {
    const pack = getItem("download_pack_5");
    expect(pack).toMatchObject({
      purpose: "download",
      amountNgn: 1000,
      listPriceNgn: 2500,
      downloads: 5,
    });
    expect(pack.retired).toBeUndefined();
  });

  it("keeps the single pass at ₦200 with ₦500 as its struck-through price", () => {
    expect(CATALOG.download_single).toMatchObject({
      amountNgn: 200,
      listPriceNgn: 500,
      amountUsd: 1.5,
      downloads: 1,
    });
  });

  it("names the bundle's five downloads on the receipt", () => {
    const lines = subscription.receiptLinesFor(CATALOG.download_pack_5).join(" ");
    expect(lines).toMatch(/5 clean CV downloads/);
  });
});

describe("POST /api/billing/checkout — bundle", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    jwt.verify.mockReturnValue({ id: mockUserId });
    User.findById.mockReturnValue({
      select: jest.fn().mockResolvedValue(mockUser),
      then: (resolve) => resolve(mockUser),
    });
    SystemSettings.findOne.mockResolvedValue({ maintenanceMode: false });
    Payment.create.mockResolvedValue({});
    flutterwave.buildCheckout.mockResolvedValue({ link: "https://pay.flutterwave/abc" });
  });

  it("charges ₦1,000 in naira", async () => {
    const res = await request(app)
      .post("/api/billing/checkout")
      .set("Authorization", "Bearer mock")
      .set("X-Forwarded-For", NG_IP)
      .send({ planId: "download_pack_5", currency: "NGN" });

    expect(res.statusCode).toBe(200);
    expect(Payment.create).toHaveBeenCalledWith(
      expect.objectContaining({ amountNgn: 1000, planId: "download_pack_5", currency: "NGN" })
    );
  });

  it("refuses a USD checkout because the bundle has no dollar price yet", async () => {
    const res = await request(app)
      .post("/api/billing/checkout")
      .set("Authorization", "Bearer mock")
      .set("X-Forwarded-For", NG_IP)
      .send({ planId: "download_pack_5", currency: "USD" });

    expect(res.statusCode).toBe(400);
    expect(res.body.code).toBe("NGN_ONLY");
    expect(Payment.create).not.toHaveBeenCalled();
    expect(flutterwave.buildCheckout).not.toHaveBeenCalled();
  });

  it("refuses a foreign buyer who is forced onto USD", async () => {
    const infoSpy = jest.spyOn(logger, "info").mockImplementation(() => {});
    const res = await request(app)
      .post("/api/billing/checkout")
      .set("Authorization", "Bearer mock")
      .set("X-Forwarded-For", US_IP)
      .send({ planId: "download_pack_5", currency: "NGN" });
    infoSpy.mockRestore();

    expect(res.statusCode).toBe(400);
    expect(res.body.code).toBe("NGN_ONLY");
    expect(Payment.create).not.toHaveBeenCalled();
  });

  it("still sells the single pass in USD", async () => {
    const res = await request(app)
      .post("/api/billing/checkout")
      .set("Authorization", "Bearer mock")
      .set("X-Forwarded-For", NG_IP)
      .send({ planId: "download_single", currency: "USD" });
    expect(res.statusCode).toBe(200);
  });
});

describe("granting passes", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    User.updateOne.mockResolvedValue({ modifiedCount: 1 });
    Payment.updateOne.mockResolvedValue({ modifiedCount: 1 }); // grant claim
  });

  const grant = (planId) =>
    subscription.grantEntitlement({
      _id: "p1",
      userId: mockUserId,
      planId,
      purpose: "download",
      amountNgn: getItem(planId).amountNgn,
      currency: "NGN",
    });

  it("adds five passes and grows the current run by five", async () => {
    await grant("download_pack_5");

    // First: start a new run, but only if the balance is empty.
    expect(User.updateOne).toHaveBeenCalledWith(
      { _id: mockUserId, "downloads.passRemaining": { $lte: 0 } },
      { $set: { "downloads.passBatchTotal": 0 } }
    );
    // Then: add to both the balance and the run.
    expect(User.updateOne).toHaveBeenCalledWith(
      { _id: mockUserId },
      { $inc: { "downloads.passRemaining": 5, "downloads.passBatchTotal": 5 } }
    );
  });

  it("adds one pass for the single download", async () => {
    await grant("download_single");
    expect(User.updateOne).toHaveBeenCalledWith(
      { _id: mockUserId },
      { $inc: { "downloads.passRemaining": 1, "downloads.passBatchTotal": 1 } }
    );
  });
});

describe("downloadStatus pass counts", () => {
  const status = (downloads) => subscription.downloadStatus({ downloads });

  it("reports 0 of 5 used right after buying the bundle", () => {
    expect(status({ passRemaining: 5, passBatchTotal: 5 })).toMatchObject({
      passRemaining: 5,
      passTotal: 5,
      passUsed: 0,
      canDownload: true,
    });
  });

  it("reports 3 of 5 used after three downloads", () => {
    expect(status({ passRemaining: 2, passBatchTotal: 5 })).toMatchObject({
      passTotal: 5,
      passUsed: 3,
    });
  });

  it("never shows a total below what is left (admin grants skip the run)", () => {
    expect(status({ passRemaining: 4, passBatchTotal: 0 })).toMatchObject({
      passTotal: 4,
      passUsed: 0,
    });
  });

  it("handles users who have never bought a pass", () => {
    expect(status(undefined)).toMatchObject({
      passRemaining: 0,
      passTotal: 0,
      passUsed: 0,
      canDownload: false,
    });
  });
});
