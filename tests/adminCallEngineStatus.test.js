// Admin > Settings shows which engine new ARIA calls really run on. The switch alone isn't
// enough: ElevenLabs also needs ELEVENLABS_API_KEY, and without it calls stay on Realtime.
jest.mock("../src/services/screenshot.service", () => ({}));
jest.mock("../src/services/settings.service", () => ({
  getSettings: jest.fn(),
  getCreditCosts: jest.fn().mockResolvedValue({}),
}));

const SettingsService = require("../src/services/settings.service");
const { getSettings } = require("../src/controllers/admin.controller");

const run = async (engine) => {
  SettingsService.getSettings.mockResolvedValue({
    toObject: () => ({ ariaLive: { engine } }),
  });
  const res = { status: jest.fn().mockReturnThis(), json: jest.fn() };
  await getSettings({}, res);
  return res.json.mock.calls[0][0].data.ariaLiveStatus;
};

describe("admin settings: ARIA call engine status", () => {
  const saved = process.env.ELEVENLABS_API_KEY;
  afterEach(() => {
    if (saved === undefined) delete process.env.ELEVENLABS_API_KEY;
    else process.env.ELEVENLABS_API_KEY = saved;
  });

  it("says calls are off when they are switched off", async () => {
    process.env.ELEVENLABS_API_KEY = "test-key";
    expect(await run("off")).toEqual({
      requested: "off",
      voiceKeySet: true,
      effective: "off",
    });
  });

  it("runs on ElevenLabs when it is switched on and the key is set", async () => {
    process.env.ELEVENLABS_API_KEY = "test-key";
    expect(await run("pipeline")).toEqual({
      requested: "pipeline",
      voiceKeySet: true,
      effective: "pipeline",
    });
  });

  it("stays on Realtime, and says the key is missing, when it isn't set", async () => {
    delete process.env.ELEVENLABS_API_KEY;
    expect(await run("pipeline")).toEqual({
      requested: "pipeline",
      voiceKeySet: false,
      effective: "realtime",
    });
  });

  it("never sends the key itself", async () => {
    process.env.ELEVENLABS_API_KEY = "secret-value";
    expect(JSON.stringify(await run("pipeline"))).not.toContain("secret-value");
  });
});

describe("admin settings save: ARIA call engine status", () => {
  it("comes back with the saved settings too", async () => {
    process.env.ELEVENLABS_API_KEY = "test-key";
    SettingsService.updateSettings = jest.fn().mockResolvedValue({
      toObject: () => ({ ariaLive: { engine: "pipeline" } }),
    });
    SettingsService.getSettings.mockResolvedValue({ toObject: () => ({}) });
    const { updateSettings } = require("../src/controllers/admin.controller");
    const res = { status: jest.fn().mockReturnThis(), json: jest.fn() };
    await updateSettings({ body: { ariaLive: { engine: "pipeline" } } }, res);
    expect(res.json.mock.calls[0][0].data.ariaLiveStatus.effective).toBe("pipeline");
    delete process.env.ELEVENLABS_API_KEY;
  });
});
