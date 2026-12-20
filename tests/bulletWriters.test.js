// The two bullet writers in the drawer (owner's decision 2026-12-20): "ChatGPT" is
// GPT-6.1 Terra at 1 credit a bullet, "Claude" is Sonnet 5.5 at 2. Sonnet 5 picks move to 5.5.
jest.mock("../src/services/settings.service");
jest.mock("../src/services/subscription.service");

const settings = require("../src/services/settings.service");
const { DEFAULT_MODELS, canonicalModelId } = require("../src/config/catalog");
const ms = require("../src/services/modelSelection.service");
const { anthropicSampling } = require("../src/services/ai.service");

beforeEach(() => {
  jest.clearAllMocks();
  settings.getModels.mockResolvedValue(DEFAULT_MODELS);
  settings.getCreditCostsForTier.mockImplementation(async (tier) => ({
    GENERATE_BULLET: tier === "light" ? 1 : 2,
    REWRITE_ROLE: tier === "light" ? 1 : 2,
  }));
});

describe("bullet writers in the registry", () => {
  it("offers Terra and Sonnet 5.5, and no longer Sonnet 5", () => {
    expect(DEFAULT_MODELS["gpt-6.1-terra"]).toMatchObject({ exposed: true, tier: "flagship" });
    expect(DEFAULT_MODELS["claude-sonnet-5-5"]).toMatchObject({
      exposed: true,
      tier: "flagship",
      apiModel: "claude-sonnet-5-5",
      inUsdPer1M: 2,
      outUsdPer1M: 10,
    });
    expect(DEFAULT_MODELS["claude-sonnet-5"].exposed).toBe(false);
  });

  it("moves a stored Sonnet 5 pick to Sonnet 5.5", () => {
    expect(canonicalModelId("claude-sonnet-5")).toBe("claude-sonnet-5-5");
  });
});

describe("what a bullet costs by writer", () => {
  const priceFor = (model) =>
    ms.resolveForAction({ action: "GENERATE_BULLET", sessionModelId: model, user: {} });

  it("charges 1 credit a bullet with ChatGPT (Terra)", async () => {
    expect(await priceFor("gpt-6.1-terra")).toMatchObject({ modelId: "gpt-6.1-terra", cost: 1 });
  });

  it("charges 2 credits a bullet with Claude (Sonnet 5.5)", async () => {
    expect(await priceFor("claude-sonnet-5-5")).toMatchObject({
      modelId: "claude-sonnet-5-5",
      cost: 2,
    });
  });

  it("keeps Terra's own price only for bullets", async () => {
    const r = await ms.resolveForAction({
      action: "REWRITE_ROLE",
      sessionModelId: "gpt-6.1-terra",
      user: {},
    });
    expect(r.cost).toBe(2);
  });
});

describe("Sonnet 5.5 request settings", () => {
  it("turns thinking off with between_tools, never disabled", () => {
    expect(
      anthropicSampling("claude-sonnet-5-5", { maxTokens: 4096, disableThinking: true })
    ).toEqual({ max_tokens: 4096, thinking: { type: "between_tools" } });
  });

  it("sends no temperature, and leaves room for thinking when it is on", () => {
    const s = anthropicSampling("claude-sonnet-5-5", { temperature: 0.7, maxTokens: 2000 });
    expect(s.temperature).toBeUndefined();
    expect(s.max_tokens).toBeGreaterThan(2000);
  });
});
