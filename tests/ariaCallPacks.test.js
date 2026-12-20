// Aria call minute packs, repriced 2026-12-20 (owner's decision): ₦900 / 15 min,
// ₦1,650 / 30 min, ₦3,000 / 60 min, with credit-paid calls at 10 credits a minute.
const {
  CATALOG,
  ARIA_CALL_CREDITS_PER_MINUTE,
  ARIA_CALL_CREDITS_PER_BLOCK,
} = require("../src/config/catalog");

const sellable = () =>
  Object.values(CATALOG).filter((p) => p.purpose === "aria_topup" && p.retired !== true);

describe("Aria call minute packs", () => {
  it("sells 15, 30 and 60 minutes at ₦900, ₦1,650 and ₦3,000", () => {
    expect(sellable().map((p) => [p.id, p.minutes, p.amountNgn])).toEqual([
      ["aria_15", 15, 900],
      ["aria_30", 30, 1650],
      ["aria_60", 60, 3000],
    ]);
  });

  it("gets cheaper per minute as the pack grows", () => {
    const perMin = sellable().map((p) => p.amountNgn / p.minutes);
    for (let i = 1; i < perMin.length; i++) expect(perMin[i]).toBeLessThan(perMin[i - 1]);
  });

  it("keeps the retired 10-minute pack so old payments still resolve", () => {
    expect(CATALOG.aria_10).toMatchObject({ minutes: 10, retired: true, purpose: "aria_topup" });
  });

  it("charges 10 credits a minute, 5 per 30-second block", () => {
    expect(ARIA_CALL_CREDITS_PER_MINUTE).toBe(10);
    expect(ARIA_CALL_CREDITS_PER_BLOCK).toBe(5);
  });
});
