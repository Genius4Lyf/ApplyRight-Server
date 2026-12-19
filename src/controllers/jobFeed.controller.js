// The Jobs tab (voice plan stage 5, Dec 2026): this week's matches, a job's fit check, and the
// jobs someone saved. Every job comes from a company's own public careers feed and links back to
// the original post (owner's decision 2026-12-19: careers feeds, no Jobberman scraper).
const mongoose = require("mongoose");
const FeedJob = require("../models/FeedJob");
const JobFit = require("../models/JobFit");
const UserJob = require("../models/UserJob");
const ingest = require("../services/jobFeed/ingest");
const match = require("../services/jobFeed/match");

// Where the job was posted, as the card and the apply guide name it.
const PROVIDER_LABEL = {
  greenhouse: "Company site",
  lever: "Company site",
  ashby: "Company site",
  workable: "Company site",
};

const fitSummary = (fit) =>
  fit
    ? {
        level: fit.level,
        met: (fit.requirements || []).filter((q) => q.met).length,
        total: (fit.requirements || []).length,
      }
    : null;

const card = (job, fit, savedIds) => ({
  id: String(job._id),
  title: job.title,
  company: job.company,
  location: job.location,
  remote: !!job.remote,
  postedAt: job.postedAt,
  source: PROVIDER_LABEL[job.provider] || "Company site",
  url: job.url,
  active: job.active !== false,
  saved: savedIds.has(String(job._id)),
  fit: fitSummary(fit),
});

const savedIdsFor = async (userId) =>
  new Set(
    (await UserJob.find({ userId, kind: "saved" }).select("jobId").lean()).map((r) =>
      String(r.jobId)
    )
  );

const fitsFor = async (userId, draftId, jobIds) => {
  if (!draftId || !jobIds.length) return new Map();
  const fits = await JobFit.find({ userId, draftId, jobId: { $in: jobIds } }).lean();
  return new Map(fits.map((f) => [String(f.jobId), f]));
};

// @desc    This week's jobs for me
// @route   GET /api/job-feed
// @access  Private
exports.getFeed = async (req, res) => {
  try {
    // Fresh list in the background; the very first time, wait for it.
    const refreshing = ingest.ensureFresh();
    if (refreshing && !(await FeedJob.exists({ active: true }))) await refreshing;

    const userId = req.user._id;
    const feed = await match.weeklyFeed(userId);
    if (!feed.cv) {
      return res.json({ cv: null, weekOf: feed.weekOf, jobs: [] });
    }
    const jobs = await FeedJob.find({ _id: { $in: feed.jobIds } }).lean();
    const byId = new Map(jobs.map((j) => [String(j._id), j]));
    const fits = await fitsFor(userId, feed.cv._id, feed.jobIds);
    const saved = await savedIdsFor(userId);
    return res.json({
      cv: { id: String(feed.cv._id), title: feed.cv.title || "" },
      weekOf: feed.weekOf,
      jobs: feed.jobIds
        .map((id) => byId.get(String(id)))
        .filter((j) => j && j.active !== false)
        .map((j) => card(j, fits.get(String(j._id)), saved)),
    });
  } catch (error) {
    console.error("[JobFeed] getFeed error", error?.message);
    return res.status(500).json({ message: "Could not load your jobs." });
  }
};

// @desc    Jobs I saved
// @route   GET /api/job-feed/saved
// @access  Private
exports.getSaved = async (req, res) => {
  try {
    const userId = req.user._id;
    const rows = await UserJob.find({ userId, kind: "saved" }).sort({ createdAt: -1 }).lean();
    const ids = rows.map((r) => r.jobId);
    const jobs = await FeedJob.find({ _id: { $in: ids } }).lean();
    const byId = new Map(jobs.map((j) => [String(j._id), j]));
    const draft = await match.pickCv(userId);
    const fits = await fitsFor(userId, draft?._id, ids);
    const saved = new Set(ids.map(String));
    return res.json({
      jobs: ids
        .map((id) => byId.get(String(id)))
        .filter(Boolean)
        .map((j) => card(j, fits.get(String(j._id)), saved)),
    });
  } catch (error) {
    console.error("[JobFeed] getSaved error", error?.message);
    return res.status(500).json({ message: "Could not load your saved jobs." });
  }
};

// @desc    One job, with how my CV fits it
// @route   GET /api/job-feed/:id
// @access  Private
exports.getJob = async (req, res) => {
  try {
    const { id } = req.params;
    if (!mongoose.Types.ObjectId.isValid(id))
      return res.status(404).json({ message: "Not found." });
    const job = await FeedJob.findById(id).lean();
    if (!job) return res.status(404).json({ message: "Not found." });
    const userId = req.user._id;
    const draft = await match.pickCv(userId);
    const fit = draft ? await match.fitFor({ userId, draft, job }) : null;
    const saved = await savedIdsFor(userId);
    return res.json({
      job: {
        ...card(job, fit, saved),
        department: job.department,
        employmentType: job.employmentType,
        description: job.description,
      },
      requirements: fit?.requirements || [],
      cv: draft ? { id: String(draft._id), title: draft.title || "" } : null,
    });
  } catch (error) {
    console.error("[JobFeed] getJob error", error?.message);
    return res.status(500).json({ message: "Could not load this job." });
  }
};

// @desc    Save or unsave a job
// @route   POST|DELETE /api/job-feed/:id/save
// @access  Private
exports.saveJob = async (req, res) => {
  try {
    const { id } = req.params;
    if (!mongoose.Types.ObjectId.isValid(id))
      return res.status(404).json({ message: "Not found." });
    if (!(await FeedJob.exists({ _id: id })))
      return res.status(404).json({ message: "Not found." });
    const userId = req.user._id;
    if (req.method === "DELETE") {
      await UserJob.deleteOne({ userId, kind: "saved", jobId: id });
      return res.json({ saved: false });
    }
    await UserJob.updateOne(
      { userId, kind: "saved", jobId: id },
      { $setOnInsert: { userId, kind: "saved", jobId: id } },
      { upsert: true }
    );
    return res.json({ saved: true });
  } catch (error) {
    console.error("[JobFeed] saveJob error", error?.message);
    return res.status(500).json({ message: "Could not save this job." });
  }
};

// @desc    Read every careers feed again now (admin)
// @route   POST /api/job-feed/refresh
// @access  Admin
exports.refresh = async (req, res) => {
  try {
    const summary = await ingest.ingestAll();
    return res.json(summary);
  } catch (error) {
    console.error("[JobFeed] refresh error", error?.message);
    return res.status(500).json({ message: "Could not read the careers feeds." });
  }
};
