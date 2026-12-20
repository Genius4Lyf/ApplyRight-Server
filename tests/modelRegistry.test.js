// Model registry (config/catalog) + per-tier cost resolver (settings.service) + the
// missing-key fallback in ai.resolveModelCall. SystemSettings is mocked so the resolver
// returns pure defaults; an OpenAI key is set so ai.service boots on the openai provider.
process.env.OPENAI_API_KEY = "test-openai-key";
delete process.env.ANTHROPIC_API_KEY;
delete process.env.GEMINI_API_KEY;
delete process.env.DEEPSEEK_API_KEY;
delete process.env.MOONSHOT_API_KEY;

jest.mock("../src/models/SystemSettings");

const catalog = require("../src/config/catalog");
const SystemSettings = require("../src/models/SystemSettings");
const settings = require("../src/services/settings.service");
const ai = require("../src/services/ai.service");

describe("model registry (config/catalog)", () => {
  it("resolves provider + apiModel + tier for a model id", () => {
    const row = catalog.modelFrom(catalog.DEFAULT_MODELS, "claude-sonnet-5-5");
    expect(row.provider).toBe("anthropic");
    expect(row.apiModel).toBe("claude-sonnet-5-5");
    expect(catalog.tierOfModel(catalog.DEFAULT_MODELS, "claude-sonnet-5-5")).toBe("flagship");
    expect(catalog.tierOfModel(catalog.DEFAULT_MODELS, "gpt-6-luna")).toBe("light");
    expect(catalog.tierOfModel(catalog.DEFAULT_MODELS, "deepseek-v4-flash")).toBe("light");
  });

  it("has exactly three tiers and NO opus-class models", () => {
    const tiers = new Set(Object.values(catalog.DEFAULT_MODELS).map((m) => m.tier));
    expect([...tiers].sort()).toEqual(["advanced", "flagship", "light"]);
    expect(catalog.MODEL_TIERS).toEqual(["light", "advanced", "flagship"]);
    const ids = Object.keys(catalog.DEFAULT_MODELS).join(" ");
    expect(ids).not.toMatch(/opus|o1|o3/i);
  });

  // THE MIDDLE RUNG, and the one thing about it that must not drift.
  //
  // Its whole reason to exist is "better instruction-following than Basic, without
  // Sonnet's ~14x per turn". Put it in `light` and it becomes free on paid plans, which
  // is how a metered model empties an API balance; put it in `flagship` and it gets
  // billed at 10 credits a message, which is the price it was created to avoid.
  it("keeps gpt-5-mini on the advanced rung, exposed, and metered", () => {
    const row = catalog.DEFAULT_MODELS["gpt-5-mini"];
    expect(row.tier).toBe("advanced");
    expect(row.exposed).toBe(true);
    expect(catalog.alwaysMeters("advanced")).toBe(true);
    expect(catalog.alwaysMeters("flagship")).toBe(true);
    // Light is the only tier a paid plan includes. If this ever returns true, "unlimited
    // text AI on paid plans" has silently started charging for itself.
    expect(catalog.alwaysMeters("light")).toBe(false);
    // An unknown tier bills like light — it can under-charge, never over-charge.
    expect(catalog.alwaysMeters("premium")).toBe(false);
  });

  it("unknown model id resolves to the DEFAULT_MODEL row / light tier", () => {
    expect(catalog.modelFrom(catalog.DEFAULT_MODELS, "nope").apiModel).toBe(
      catalog.DEFAULT_MODELS[catalog.DEFAULT_MODEL].apiModel
    );
    expect(catalog.tierOfModel(catalog.DEFAULT_MODELS, "nope")).toBe("light");
    expect(catalog.DEFAULT_MODEL).toBe("gpt-6-luna"); // light default (OpenAI — always-satisfiable key)
  });
});

describe("per-(action, tier) credit cost resolver", () => {
  beforeEach(() => {
    settings.invalidateCreditCostsCache();
    SystemSettings.getInstance = jest
      .fn()
      .mockResolvedValue({ creditCosts: {}, flagshipCreditCosts: {}, models: {} });
  });

  it("light = today's costs", async () => {
    const light = await settings.getCreditCostsForTier("light");
    expect(light.ARIA_CHAT_MESSAGE).toBe(1);
    expect(light.ANALYSIS).toBe(10);
    expect(light.GENERATE_BULLET).toBe(1);
    expect(light.GENERATE_SUMMARY).toBe(3);
    expect(light.GENERATE_SKILLS).toBe(10);
    expect(light.DRAFT_JD).toBe(1);
    expect(light.REWRITE_ROLE).toBe(1);
    expect(light.PROJECT_IDEAS).toBe(1);
  });

  it("flagship = tuned deltas, inheriting light for the rest", async () => {
    const f = await settings.getCreditCostsForTier("flagship");
    expect(f.ARIA_CHAT_MESSAGE).toBe(10); // chat 1 → 10
    expect(f.ANALYSIS).toBe(15); // scan 10 → 15
    expect(f.GENERATE_BULLET).toBe(2); // bullet 1 → 2
    expect(f.GENERATE_SUMMARY).toBe(5); // summary 3 → 5
    expect(f.GENERATE_SKILLS).toBe(15); // skills 10 → 15
    // TIER-SELECTABLE like GENERATE_BULLET, so it MUST carry its own flagship entry —
    // omitting it from the sparse delta map would silently price a flagship rewrite at
    // the light cost.
    expect(f.REWRITE_ROLE).toBe(2); // whole-role rewrite 1 → 2
    // DRAFT_JD has NO flagship delta by design, so it falls through the sparse delta map
    // and inherits the light cost. It's also server-pinned to the light model in
    // studio.controller.draftJd, so it can never resolve to a flagship price.
    const light = await settings.getCreditCostsForTier("light");
    expect(f.DRAFT_JD).toBe(light.DRAFT_JD);
    // Same story for PROJECT_IDEAS: server-pinned to light in studio.controller.projectIdeas
    // (the value is the FREE interview the tap starts, not the brainstorm), so no flagship
    // entry and no flagship price.
    expect(f.PROJECT_IDEAS).toBe(1);
    expect(f.PROJECT_IDEAS).toBe(light.PROJECT_IDEAS);
    expect(f.REWRITE_ROLE).toBeGreaterThan(light.REWRITE_ROLE);
  });

  it("getModels returns the exposed defaults", async () => {
    const models = await settings.getModels();
    expect(models["gpt-5"].tier).toBe("flagship");
    expect(models["gpt-6-luna"].exposed).toBe(true);
    expect(models["claude-sonnet-5-5"].provider).toBe("anthropic");
  });
});

describe("ai.resolveModelCall — missing-key fallback (never mock)", () => {
  it("uses the selected model when its provider key is present", () => {
    const r = ai.resolveModelCall("gpt-6.1-terra"); // openai key IS set
    expect(r.provider).toBe("openai");
    expect(r.apiModel).toBe("gpt-6.1-terra");
    expect(r.fellBack).toBeUndefined();
  });

  it("falls back to DEFAULT_MODEL when the selected provider key is missing", () => {
    const r = ai.resolveModelCall("claude-sonnet-5-5"); // no ANTHROPIC key
    expect(r.provider).toBe("openai");
    expect(r.apiModel).toBe("gpt-6-luna"); // DEFAULT_MODEL's apiModel
    expect(r.fellBack).toBe(true);
  });
});

// OPENAI RETIRES gpt-4o, gpt-4o-mini, gpt-4.1 AND gpt-4.1-mini ON 2027-01-14.
//
// The registry moved to GPT-6 Luna (Standard) and GPT-6.1 Terra, but the old ids are
// still stored: User.aiModelId, DraftCV.studioModelId, SystemSettings.models override
// keys, env vars. None of them may reach the API after the cut-off.
describe("retired gpt-4o family", () => {
  it("no registry row calls a retired model", () => {
    Object.values(catalog.DEFAULT_MODELS).forEach((row) => {
      expect(catalog.replacementForRetiredModel(row.apiModel)).toBeNull();
    });
    expect(catalog.DEFAULT_MODELS["gpt-4o-mini"]).toBeUndefined();
    expect(catalog.DEFAULT_MODELS["gpt-4o"]).toBeUndefined();
  });

  it("maps a stored retired id to the row that replaced it, keeping its tier", () => {
    expect(catalog.canonicalModelId("gpt-4o-mini")).toBe("gpt-6-luna");
    expect(catalog.canonicalModelId("gpt-4o")).toBe("gpt-6.1-terra");
    expect(catalog.canonicalModelId("gpt-5-mini")).toBe("gpt-5-mini");
    expect(catalog.modelFrom(catalog.DEFAULT_MODELS, "gpt-4o-mini").apiModel).toBe("gpt-6-luna");
    expect(catalog.tierOfModel(catalog.DEFAULT_MODELS, "gpt-4o")).toBe("flagship");
  });

  it("replaces any retired API name, dated snapshots included, and nothing else", () => {
    expect(catalog.replacementForRetiredModel("gpt-4o-mini")).toBe("gpt-6-luna");
    expect(catalog.replacementForRetiredModel("gpt-4.1-mini")).toBe("gpt-6-luna");
    expect(catalog.replacementForRetiredModel("gpt-4o")).toBe("gpt-6.1-terra");
    expect(catalog.replacementForRetiredModel("gpt-4.1")).toBe("gpt-6.1-terra");
    expect(catalog.replacementForRetiredModel("gpt-4o-2024-08-06")).toBe("gpt-6.1-terra");
    expect(catalog.replacementForRetiredModel("gpt-4o-mini-2024-07-18")).toBe("gpt-6-luna");
    ["gpt-6-luna", "gpt-5-mini", "gpt-realtime-2.1-mini", "claude-sonnet-5-5", ""].forEach((m) =>
      expect(catalog.replacementForRetiredModel(m)).toBeNull()
    );
  });

  it("prices Luna and Terra at their own rates in the AI Spend estimate", () => {
    expect(catalog.priceForModel("gpt-6-luna")).toEqual({ in: 0.1, out: 0.5 });
    expect(catalog.priceForModel("gpt-6.1-terra")).toEqual({ in: 1.0, out: 5.0 });
    // Calls logged before the move still price as what they were.
    expect(catalog.priceForModel("gpt-4o-mini")).toEqual({ in: 0.15, out: 0.6 });
    expect(catalog.priceForModel("gpt-4o")).toEqual({ in: 2.5, out: 10.0 });
  });

  it("getModels drops an admin override saved for a retired id instead of serving a half-row", async () => {
    settings.invalidateCreditCostsCache();
    SystemSettings.getInstance = jest.fn().mockResolvedValue({
      creditCosts: {},
      flagshipCreditCosts: {},
      models: { "gpt-4o-mini": { exposed: true }, "gpt-5": { exposed: true } },
    });
    const warn = jest.spyOn(console, "warn").mockImplementation(() => {});
    const models = await settings.getModels();
    expect(models["gpt-4o-mini"]).toBeUndefined();
    expect(models["gpt-6-luna"].exposed).toBe(true);
    expect(models["gpt-5"].exposed).toBe(true); // other overrides still apply
    warn.mockRestore();
  });
});
