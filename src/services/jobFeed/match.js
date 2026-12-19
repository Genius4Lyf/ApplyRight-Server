// Matching jobs to a person's CV (voice plan stage 5, Dec 2026).
//
// Two steps, so the feed stays free:
//   1. A word-overlap pass picks the nearest few dozen active jobs to the CV. No model.
//   2. The light model reads the CV against each of those jobs' main requirements and says,
//      for each requirement, whether the CV shows it. That gives the fit level and the
//      checklist on the job page.
//
// Gaps, never rejections. A requirement counts as met only when the CV shows it; anything
// else is a gap to talk about, and a "stretch" job still shows.
const crypto = require("crypto");
const DraftCV = require("../../models/DraftCV");
const FeedJob = require("../../models/FeedJob");
const JobFit = require("../../models/JobFit");
const UserJob = require("../../models/UserJob");
const aiService = require("../ai.service");

const MODEL = () => process.env.JOB_MATCH_MODEL || "gpt-6-luna";
const FEED_SIZE = 10;
const SHORTLIST = 24;
const BATCH = 6;
const MAX_AGE_DAYS = 60;
const RESCORE_AFTER_MS = 6 * 60 * 60 * 1000;

const STOP = new Set(
  "a an and are as at be by for from has have in is it its of on or our the their this to was we were will with you your who what about into over under more most all any can may also such per via work working team role job jobs year years experience ability strong good great excellent skills skill using use used new including include".split(
    " "
  )
);

const words = (text = "") =>
  String(text || "")
    .toLowerCase()
    .split(/[^a-z0-9+#.]+/)
    .map((w) => w.replace(/^\.+|\.+$/g, ""))
    .filter((w) => w.length >= 3 && !STOP.has(w));

// The week a feed belongs to, Monday to Sunday in Lagos time (UTC+1).
const weekKey = (now = new Date()) => {
  const lagos = new Date(now.getTime() + 60 * 60 * 1000);
  const day = (lagos.getUTCDay() + 6) % 7; // Monday 0
  const monday = new Date(
    Date.UTC(lagos.getUTCFullYear(), lagos.getUTCMonth(), lagos.getUTCDate() - day)
  );
  return monday.toISOString().slice(0, 10);
};

// Every CV the person could send, newest first (GENIUS, 2026-12-19: someone may have ten,
// and each job should be matched with whichever of them fits it best).
const CV_FIELDS =
  "title studioKind experience projects education skills professionalSummary careerStage targetJob updatedAt";
const MAX_CVS = 10;
const listCvs = async (userId) => {
  const drafts = await DraftCV.find({ userId })
    .sort({ updatedAt: -1 })
    .limit(MAX_CVS * 2)
    .select(CV_FIELDS)
    .lean();
  return (drafts || []).filter(hasSubstance).slice(0, MAX_CVS);
};

// The newest CV with anything in it.
const pickCv = async (userId) => (await listCvs(userId))[0] || null;

// The name a person knows a CV by.
const cvTitle = (cv) => String(cv?.title || cv?.targetJob?.title || "").trim();

const hasSubstance = (d) =>
  !!d &&
  ((d.experience || []).length > 0 ||
    (d.education || []).length > 0 ||
    (d.projects || []).length > 0);

// Word profile of a CV: titles count most, then skills and degrees, then everything else.
const cvProfile = (draft) => {
  const strong = [
    ...(draft.experience || []).map((e) => e?.title),
    ...(draft.projects || []).map((p) => p?.title),
    draft?.targetJob?.title,
  ].join(" ");
  const mid = [
    ...(draft.skills || []).map((s) => (typeof s === "string" ? s : s?.name)),
    ...(draft.education || []).map((e) => [e?.degree, e?.field].join(" ")),
  ].join(" ");
  const rest = [
    draft.professionalSummary,
    ...(draft.experience || []).map((e) => e?.description),
    ...(draft.projects || []).map((p) => p?.description),
  ].join(" ");
  const weights = new Map();
  const add = (text, w) => words(text).forEach((t) => weights.set(t, (weights.get(t) || 0) + w));
  add(strong, 3);
  add(mid, 2);
  add(rest, 1);
  return weights;
};

const ENTRY_LEVEL_RE =
  /\b(graduate|trainee|intern|internship|entry|junior|associate|nysc|assistant)\b/i;
const SENIOR_RE = /\b(senior|lead|head|principal|manager|director|vp|chief|staff)\b/i;

const overlapScore = (profile, job, { grad = false } = {}) => {
  const titleWords = new Set(words(job.title));
  const bodyWords = new Set(words(`${job.department} ${job.description}`.slice(0, 4000)));
  let score = 0;
  for (const [w, weight] of profile) {
    if (titleWords.has(w)) score += weight * 3;
    else if (bodyWords.has(w)) score += weight;
  }
  if (grad && ENTRY_LEVEL_RE.test(job.title)) score *= 1.4;
  if (grad && SENIOR_RE.test(job.title)) score *= 0.5;
  return score;
};

// Word profiles for each CV, worked out once per request.
const ranked = (cvs) =>
  cvs.map((cv) => ({ cv, profile: cvProfile(cv), grad: cv.careerStage === "grad" }));

// The CV that shares the most of a job's words. Ties go to the newest.
const bestCvFor = (job, rankedCvs) => {
  let best = null;
  for (const r of rankedCvs) {
    const score = overlapScore(r.profile, job, { grad: r.grad });
    if (!best || score > best.score) best = { cv: r.cv, score };
  }
  return best;
};

// The nearest active jobs to any of the CVs, each with the CV it is closest to.
const shortlist = async (cvs) => {
  const since = new Date(Date.now() - MAX_AGE_DAYS * 24 * 60 * 60 * 1000);
  const now = new Date();
  const jobs = await FeedJob.find({
    active: true,
    $and: [
      { $or: [{ postedAt: { $gte: since } }, { postedAt: null }] },
      // A posted job past its time, before the next read takes it down.
      { $or: [{ expiresAt: null }, { expiresAt: { $gt: now } }] },
    ],
  })
    .select("title company location department description postedAt url provider remote")
    .lean();
  const rankedCvs = ranked(Array.isArray(cvs) ? cvs : [cvs]);
  return jobs
    .map((job) => ({ job, ...bestCvFor(job, rankedCvs) }))
    .filter((x) => x.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, SHORTLIST);
};

const FIT_SYSTEM = `You compare one person's CV with job posts and say, honestly, how well the CV
already shows what each job asks for. You never invent experience.

For each job:
- List its 4 to 8 most important requirements, each in a few plain words ("Excel", "Customer
  service experience", "Degree in any discipline", "Driving licence").
- Mark a requirement "met" only when the CV clearly shows it. If you are not sure, it is not met.
- Say how close the CV is:
  "strong" — it shows nearly all of the important requirements;
  "good"   — it shows most of them, with one to three gaps;
  "stretch" — it shows some, with several gaps.

Answer ONLY with JSON:
{"jobs":[{"id":"<job id>","level":"strong|good|stretch","requirements":[{"name":"...","met":true}]}]}`;

const readFits = (raw, ids) => {
  const list = Array.isArray(raw?.jobs) ? raw.jobs : [];
  const out = new Map();
  for (const r of list) {
    const id = String(r?.id || "");
    if (!ids.has(id)) continue;
    const level = ["strong", "good", "stretch"].includes(r?.level) ? r.level : "stretch";
    const requirements = (Array.isArray(r?.requirements) ? r.requirements : [])
      .map((q) => ({
        name: String(q?.name || "")
          .replace(/\s+/g, " ")
          .trim()
          .slice(0, 80),
        met: q?.met === true,
      }))
      .filter((q) => q.name)
      .slice(0, 8);
    if (requirements.length) out.set(id, { level, requirements });
  }
  return out;
};

// Read a batch of jobs against the CV and store the answers.
const scoreJobs = async ({ userId, draft, jobs }) => {
  const digest = aiService.cvDigest(draft, draft?.targetJob?.title || "");
  const stored = [];
  for (let i = 0; i < jobs.length; i += BATCH) {
    const batch = jobs.slice(i, i + BATCH);
    const ids = new Set(batch.map((j) => String(j._id)));
    const body = batch
      .map(
        (j) =>
          `JOB id=${j._id}\nTitle: ${j.title}\nCompany: ${j.company}\nLocation: ${j.location}\n${String(
            j.description || ""
          ).slice(0, 2200)}`
      )
      .join("\n\n---\n\n");
    let raw = null;
    try {
      raw = await aiService.callModel(MODEL(), {
        system: FIT_SYSTEM,
        user: `THE CV\n${digest}\n\nTHE JOBS\n${body}`,
        json: true,
        temperature: 0.1,
        maxTokens: 1800,
        disableThinking: true,
        meta: { userId: String(userId), operation: "jobFit" },
      });
    } catch (err) {
      console.error("[JobFeed] fit failed", err?.message);
      continue;
    }
    const fits = readFits(raw, ids);
    for (const job of batch) {
      const fit = fits.get(String(job._id));
      if (!fit) continue;
      await JobFit.updateOne(
        { userId, draftId: draft._id, jobId: job._id },
        { $set: { ...fit, cvUpdatedAt: draft.updatedAt || null } },
        { upsert: true }
      );
      stored.push({ jobId: String(job._id), ...fit });
    }
  }
  return stored;
};

const LEVEL_ORDER = { strong: 0, good: 1, stretch: 2 };

/**
 * This week's matches for a person. Built once a week, and again when their CVs change
 * (at once for a new or deleted CV, at most every few hours for an edit). Each job is matched
 * with the CV that fits it best, and `picks` says which.
 * @returns {Promise<{ cv, cvs, weekOf, jobIds:string[], picks:Map<string,string> }>}
 */
const weeklyFeed = async (userId, { now = new Date() } = {}) => {
  const cvs = await listCvs(userId);
  const week = weekKey(now);
  if (!cvs.length) return { cv: null, cvs: [], weekOf: week, jobIds: [], picks: new Map() };

  const cvKey = cvs
    .map((c) => String(c._id))
    .sort()
    .join(",");
  const newest = Math.max(...cvs.map((c) => new Date(c.updatedAt || 0).getTime()));
  const row = await UserJob.findOne({ userId, kind: "week", weekKey: week }).lean();
  const stale =
    row &&
    (row.cvKey !== cvKey ||
      (newest > new Date(row.updatedAt).getTime() &&
        now - new Date(row.updatedAt) > RESCORE_AFTER_MS));
  if (row && row.jobIds?.length && !stale) {
    return {
      cv: cvs[0],
      cvs,
      weekOf: week,
      jobIds: row.jobIds.map(String),
      picks: new Map((row.picks || []).map((p) => [String(p.jobId), String(p.draftId)])),
    };
  }

  const candidates = await shortlist(cvs);
  const byCv = new Map();
  for (const c of candidates) {
    const id = String(c.cv._id);
    if (!byCv.has(id)) byCv.set(id, { cv: c.cv, jobs: [] });
    byCv.get(id).jobs.push(c.job);
  }
  const fits = [];
  for (const { cv, jobs } of byCv.values()) {
    const stored = await scoreJobs({ userId, draft: cv, jobs });
    stored.forEach((f) => fits.push({ ...f, draftId: String(cv._id) }));
  }
  const ordered = fits
    .map((f) => ({
      ...f,
      met: f.requirements.filter((q) => q.met).length,
      total: f.requirements.length,
    }))
    .sort(
      (a, b) => LEVEL_ORDER[a.level] - LEVEL_ORDER[b.level] || b.met / b.total - a.met / a.total
    )
    .slice(0, FEED_SIZE);
  const jobIds = ordered.map((f) => f.jobId);
  const picks = ordered.map((f) => ({ jobId: f.jobId, draftId: f.draftId }));

  await UserJob.updateOne(
    { userId, kind: "week", weekKey: week },
    { $set: { draftId: cvs[0]._id, cvKey, jobIds, picks } },
    { upsert: true }
  );
  return {
    cv: cvs[0],
    cvs,
    weekOf: week,
    jobIds,
    picks: new Map(picks.map((p) => [String(p.jobId), String(p.draftId)])),
  };
};

// The fit for one job, read now if there is none yet or the CV changed since.
const fitFor = async ({ userId, draft, job }) => {
  const have = await JobFit.findOne({ userId, draftId: draft._id, jobId: job._id }).lean();
  if (
    have &&
    !(draft.updatedAt && have.cvUpdatedAt && new Date(draft.updatedAt) > new Date(have.cvUpdatedAt))
  ) {
    return have;
  }
  const [fresh] = await scoreJobs({ userId, draft, jobs: [job] });
  return fresh || have || null;
};

// A stable id for logging which CV a feed was built from, without the CV itself.
const cvHash = (draft) =>
  crypto
    .createHash("sha1")
    .update(String(draft?._id || ""))
    .digest("hex")
    .slice(0, 10);

module.exports = {
  weeklyFeed,
  listCvs,
  bestCvFor,
  ranked,
  cvTitle,
  fitFor,
  pickCv,
  shortlist,
  scoreJobs,
  readFits,
  overlapScore,
  cvProfile,
  weekKey,
  cvHash,
  FIT_SYSTEM,
};
