// WHERE THE JOBS COME FROM (voice plan stage 5, owner's decision 2026-12-19).
//
// Only companies' own public careers feeds: the job boards their hiring software publishes
// for other sites to read. No scraping. Each card links back to the original post.
//
// Each source is checked to have Nigeria roles before it goes on this list. Admin can add more
// at SystemSettings `jobFeed.sources` (same shape) without a deploy.
//
//   provider   greenhouse | lever | ashby | workable
//   board      the company's board name on that provider
//   company    how the company is named on the card
//   region     greenhouse only: "eu" for boards hosted on Greenhouse's EU instance
const SOURCES = [
  // Checked 2026-12-19 on the boards themselves: Lagos roles listed.
  { provider: "greenhouse", board: "paystack", company: "Paystack" },
  { provider: "greenhouse", board: "moniepoint", company: "Moniepoint", region: "eu" },
  { provider: "greenhouse", board: "alxafrica", company: "ALX Africa" },
  { provider: "ashby", board: "m-kopa", company: "M-KOPA" },
  { provider: "workable", board: "kuda", company: "Kuda" },
];

const PROVIDERS = new Set(["greenhouse", "lever", "ashby", "workable"]);

// The built-in list plus admin's, with anything malformed dropped and duplicates removed.
const mergeSources = (extra = []) => {
  const seen = new Set();
  return [...SOURCES, ...(Array.isArray(extra) ? extra : [])]
    .filter(
      (s) =>
        s &&
        PROVIDERS.has(s.provider) &&
        /^[a-z0-9][a-z0-9._-]{0,80}$/i.test(String(s.board || "")) &&
        String(s.company || "").trim()
    )
    .map((s) => ({
      provider: s.provider,
      board: String(s.board),
      company: String(s.company).trim().slice(0, 80),
      region: s.region === "eu" ? "eu" : "",
    }))
    .filter((s) => {
      const k = `${s.provider}:${s.board.toLowerCase()}`;
      if (seen.has(k)) return false;
      seen.add(k);
      return true;
    });
};

module.exports = { SOURCES, mergeSources };
