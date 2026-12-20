// Admin > Settings can try ARIA's call voice end to end and say which step failed, since a
// live call that opens in silence only reports the reason to the server log.
jest.mock("../src/services/screenshot.service", () => ({}));
jest.mock("../src/services/ariaVoice.service", () => ({
  isConfigured: jest.fn(() => true),
  nextLine: jest.fn(),
  synthesize: jest.fn(),
  transcribe: jest.fn(),
}));

const ariaVoice = require("../src/services/ariaVoice.service");
const { testAriaVoice } = require("../src/controllers/admin.controller");

const run = async () => {
  const res = { status: jest.fn().mockReturnThis(), json: jest.fn() };
  await testAriaVoice({ user: { _id: "u1" } }, res);
  return res.json.mock.calls[0][0].data;
};

beforeEach(() => jest.clearAllMocks());

describe("admin: test ARIA's call voice", () => {
  it("speaks her greeting when both steps work", async () => {
    ariaVoice.nextLine.mockResolvedValue({ say: "Hi, I'm ARIA." });
    ariaVoice.synthesize.mockResolvedValue(Buffer.from("mp3"));
    const data = await run();
    expect(data.words).toEqual({ ok: true, text: "Hi, I'm ARIA." });
    expect(data.voice.ok).toBe(true);
    expect(data.voice.audio).toBe(Buffer.from("mp3").toString("base64"));
    expect(ariaVoice.synthesize).toHaveBeenCalledWith({ text: "Hi, I'm ARIA." });
  });

  it("checks her hearing with her own line", async () => {
    ariaVoice.nextLine.mockResolvedValue({ say: "Hi, I'm ARIA." });
    ariaVoice.synthesize.mockResolvedValue(Buffer.from("mp3"));
    ariaVoice.transcribe.mockResolvedValue("Hi, I'm Aria.");
    const data = await run();
    expect(ariaVoice.transcribe).toHaveBeenCalledWith(
      expect.objectContaining({ mimeType: "audio/mpeg", lang: "en" })
    );
    expect(data.hearing).toEqual({ ok: true, text: "Hi, I'm Aria." });
  });

  it("says when her hearing fails though her voice works", async () => {
    ariaVoice.nextLine.mockResolvedValue({ say: "Hi." });
    ariaVoice.synthesize.mockResolvedValue(Buffer.from("mp3"));
    const err = new Error("Speech to text failed (401) missing_permissions");
    err.status = 401;
    ariaVoice.transcribe.mockRejectedValue(err);
    const data = await run();
    expect(data.voice.ok).toBe(true);
    expect(data.hearing).toEqual({
      ok: false,
      status: 401,
      error: "Speech to text failed (401) missing_permissions",
    });
  });

  it("says what ElevenLabs answered when her voice fails", async () => {
    ariaVoice.nextLine.mockResolvedValue({ say: "Hi." });
    const err = new Error("Text to speech failed (401) invalid_api_key");
    err.status = 401;
    ariaVoice.synthesize.mockRejectedValue(err);
    const data = await run();
    expect(data.voice).toEqual({
      ok: false,
      status: 401,
      error: "Text to speech failed (401) invalid_api_key",
    });
  });

  it("still tries her voice when the words step fails, and says the words failed", async () => {
    ariaVoice.nextLine.mockRejectedValue(new Error("model not found"));
    ariaVoice.synthesize.mockResolvedValue(Buffer.from("mp3"));
    const data = await run();
    expect(data.words).toEqual({ ok: false, error: "model not found" });
    expect(data.voice.ok).toBe(true);
  });

  it("says the key is missing without calling ElevenLabs", async () => {
    ariaVoice.isConfigured.mockReturnValueOnce(false);
    ariaVoice.nextLine.mockResolvedValue({ say: "Hi." });
    const data = await run();
    expect(data.voice.ok).toBe(false);
    expect(ariaVoice.synthesize).not.toHaveBeenCalled();
  });
});
