// Keeping the job list fresh.
//
// The server sleeps when nobody is using it, so there is no timer: the first feed request after
// FRESH_MS reads every source again in the background, and admin can ask for it at any time.
// One read at a time.
const FeedJob = require("../../models/FeedJob");
const SettingsService = require("../settings.service");
const { mergeSources } = require("./sources");
const { readSource } = require("./providers");

const FRESH_MS = 12 * 60 * 60 * 1000;

// Jobs a person in Nigeria can apply for: placed in Nigeria, or remote and open to Africa.
const NG_PLACES = [
  "nigeria",
  "lagos",
  "abuja",
  "port harcourt",
  "ibadan",
  "kano",
  "kaduna",
  "enugu",
  "benin city",
  "warri",
  "asaba",
  "owerri",
  "uyo",
  "calabar",
  "abeokuta",
  "ilorin",
  "jos",
  "onitsha",
  "aba",
  "akure",
  "osogbo",
  "ekpoma",
  "agbor",
  "nsukka",
  "ikeja",
  "lekki",
  "victoria island",
];
const placeRe = new RegExp(
  `\\b(${NG_PLACES.map((p) => p.replace(/ /g, "\\s+")).join("|")})\\b`,
  "i"
);
const AFRICA_REMOTE_RE = /\b(africa|emea|anywhere|worldwide|global)\b/i;

const inNigeria = (job) => {
  const text = `${job.location || ""} ${job.title || ""}`;
  if (placeRe.test(text)) return true;
  return !!job.remote && AFRICA_REMOTE_RE.test(job.location || "");
};

let running = null;
let lastRunAt = 0;

const sources = async () => {
  let extra = [];
  try {
    extra = (await SettingsService.get("jobFeed.sources")) || [];
  } catch {
    extra = [];
  }
  return mergeSources(extra);
};

/**
 * Read every source and update the list. A source that fails keeps its jobs as they were.
 * @returns {Promise<{ sources:number, read:number, kept:number, failed:string[] }>}
 */
const ingestAll = async () => {
  const list = await sources();
  const summary = { sources: list.length, read: 0, kept: 0, failed: [] };
  const now = new Date();
  for (const source of list) {
    let jobs;
    try {
      jobs = await readSource(source);
    } catch (err) {
      summary.failed.push(`${source.provider}:${source.board}`);
      console.error("[JobFeed] source failed", source.provider, source.board, err?.message);
      continue;
    }
    summary.read += jobs.length;
    const keys = [];
    for (const job of jobs.filter(inNigeria)) {
      const key = `${source.provider}:${source.board}:${job.externalId}`;
      keys.push(key);
      await FeedJob.updateOne(
        { key },
        {
          $set: {
            ...job,
            key,
            provider: source.provider,
            board: source.board,
            company: source.company,
            active: true,
            lastSeenAt: now,
          },
        },
        { upsert: true }
      );
    }
    summary.kept += keys.length;
    // Gone from the company's board: no longer shown.
    await FeedJob.updateMany(
      { provider: source.provider, board: source.board, key: { $nin: keys }, active: true },
      { $set: { active: false } }
    );
  }
  // Jobs posted on ApplyRight come down once their time is up.
  const expired = await FeedJob.updateMany(
    { provider: "posted", active: true, expiresAt: { $lte: now } },
    { $set: { active: false } }
  );
  summary.expired = expired?.modifiedCount || 0;
  lastRunAt = Date.now();
  return summary;
};

// Start a read if the list is stale and none is running. Never waits.
const ensureFresh = () => {
  if (running || Date.now() - lastRunAt < FRESH_MS) return running;
  running = ingestAll()
    .catch((err) => {
      console.error("[JobFeed] ingest failed", err?.message);
      return null;
    })
    .finally(() => {
      running = null;
    });
  return running;
};

const _reset = () => {
  running = null;
  lastRunAt = 0;
};

module.exports = { ingestAll, ensureFresh, inNigeria, FRESH_MS, _reset };
