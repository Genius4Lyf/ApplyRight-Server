const { isAllowedOrigin } = require("../src/config/corsOrigins");

describe("CORS allowed origins", () => {
  it.each([
    "https://deploy-preview-2--apply-right.netlify.app",
    "https://deploy-preview-148--apply-right.netlify.app",
    "http://localhost:5173",
    "capacitor://localhost",
  ])("allows %s", (origin) => {
    expect(isAllowedOrigin(origin)).toBe(true);
  });

  it.each([
    "https://deploy-preview-2--someone-else.netlify.app",
    "https://deploy-preview-2--apply-right.netlify.app.evil.com",
    "https://evil.com/?https://deploy-preview-2--apply-right.netlify.app",
    "http://deploy-preview-2--apply-right.netlify.app",
    "https://deploy-preview-x--apply-right.netlify.app",
    "https://apply-right.netlify.app.example.org",
  ])("rejects %s", (origin) => {
    expect(isAllowedOrigin(origin)).toBe(false);
  });
});
