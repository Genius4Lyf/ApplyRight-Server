// The Jobs tab (voice plan stage 5, Dec 2026): this week's matches, a job's fit check, and the
// jobs someone saved. Every job comes from a company's own public careers feed and links back to
// the original post (owner's decision 2026-12-19: careers feeds, no Jobberman scraper).
const mongoose = require("mongoose");
const FeedJob = require("../models/FeedJob");
const JobFit = require("../models/JobFit");
const UserJob = require("../models/UserJob");
const ingest = require("../services/jobFeed/ingest");
const match = require("../services/jobFeed/match");
const posting = require("../services/jobFeed/posting");

// Where the job was posted, as the card and the apply guide name it.
const PROVIDER_LABEL = {
  greenhouse: "Company site",
  lever: "Company site",
  ashby: "Company site",
  workable: "Company site",
  posted: "Posted on ApplyRight",
};

// The card's fit: the level, the count, and the first few requirements so the card can show
// what is already on the CV and what is not, without opening the job.
const CARD_CHECKS = 6;
const fitSummary = (fit) =>
  fit
    ? {
        level: fit.level,
        met: (fit.requirements || []).filter((q) => q.met).length,
        total: (fit.requirements || []).length,
        checks: (fit.requirements || [])
          .slice(0, CARD_CHECKS)
          .map((q) => ({ name: q.name, met: q.met === true })),
      }
    : null;

const cvRef = (cv) => (cv ? { id: String(cv._id), title: match.cvTitle(cv) } : null);

const card = (job, fit, savedIds, cv = null) => ({
  id: String(job._id),
  title: job.title,
  company: job.company,
  location: job.location,
  remote: !!job.remote,
  postedAt: job.postedAt,
  source: PROVIDER_LABEL[job.provider] || "Company site",
  url: job.url || "",
  applyEmail: job.provider === "posted" ? job.applyEmail || "" : "",
  active: job.active !== false,
  saved: savedIds.has(String(job._id)),
  fit: fitSummary(fit),
  // The CV this job was matched with: the one of theirs that fits it best.
  cv: fit ? cvRef(cv) : null,
});

const savedIdsFor = async (userId) =>
  new Set(
    (await UserJob.find({ userId, kind: "saved" }).select("jobId").lean()).map((r) =>
      String(r.jobId)
    )
  );

// The stored fit of each job against the CV it is matched with.
const fitsFor = async (userId, pairs) => {
  if (!pairs.length) return new Map();
  const fits = await JobFit.find({
    userId,
    $or: pairs.map((p) => ({ jobId: p.jobId, draftId: p.draftId })),
  }).lean();
  return new Map(fits.map((f) => [`${f.jobId}:${f.draftId}`, f]));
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
    const cvById = new Map(feed.cvs.map((c) => [String(c._id), c]));
    const pickFor = (jobId) => feed.picks.get(String(jobId)) || String(feed.cv._id);
    const fits = await fitsFor(
      userId,
      feed.jobIds.map((jobId) => ({ jobId, draftId: pickFor(jobId) }))
    );
    const saved = await savedIdsFor(userId);
    return res.json({
      cv: cvRef(feed.cv),
      weekOf: feed.weekOf,
      jobs: feed.jobIds
        .map((id) => byId.get(String(id)))
        .filter((j) => j && j.active !== false)
        .map((j) => {
          const draftId = pickFor(j._id);
          return card(j, fits.get(`${j._id}:${draftId}`), saved, cvById.get(draftId));
        }),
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
    // Each saved job with the CV of theirs that fits it best.
    const ranked = match.ranked(await match.listCvs(userId));
    const list = ids.map((id) => byId.get(String(id))).filter(Boolean);
    const best = new Map(list.map((j) => [String(j._id), match.bestCvFor(j, ranked)?.cv || null]));
    const fits = await fitsFor(
      userId,
      list
        .filter((j) => best.get(String(j._id)))
        .map((j) => ({ jobId: j._id, draftId: best.get(String(j._id))._id }))
    );
    const saved = new Set(ids.map(String));
    return res.json({
      jobs: list.map((j) => {
        const cv = best.get(String(j._id));
        return card(j, cv ? fits.get(`${j._id}:${cv._id}`) : null, saved, cv);
      }),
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
    // Opening a job also starts a fresh read of the feeds when the list is stale (after a
    // restart, the first one does), so stored text catches up without anyone asking.
    ingest.ensureFresh();
    const job = await FeedJob.findById(id).lean();
    if (!job) return res.status(404).json({ message: "Not found." });
    const userId = req.user._id;
    // A posted job nobody has approved yet is seen only by the person who posted it.
    if (job.provider === "posted" && !job.active && String(job.postedBy) !== String(userId))
      return res.status(404).json({ message: "Not found." });
    // Matched with the CV of theirs that fits this job best, unless they asked to check
    // another one of their CVs (?cv=).
    const cvs = await match.listCvs(userId);
    const best = match.bestCvFor(job, match.ranked(cvs))?.cv || null;
    const asked = cvs.find((c) => String(c._id) === String(req.query.cv || ""));
    const draft = asked || best;
    const fit = draft ? await match.fitFor({ userId, draft, job }) : null;
    const saved = await savedIdsFor(userId);
    return res.json({
      job: {
        ...card(job, fit, saved, draft),
        department: job.department,
        employmentType: job.employmentType,
        description: job.description,
      },
      requirements: fit?.requirements || [],
      cv: cvRef(draft),
      bestCvId: best ? String(best._id) : null,
      cvs: cvs.map(cvRef),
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

// ── The free post-a-job form ─────────────────────────────────────────────────────────────

// What the person who posted a job sees of it.
const myPost = (job) => ({
  id: String(job._id),
  title: job.title,
  company: job.company,
  location: job.location,
  status: job.review?.status || "pending",
  note: job.review?.status === "rejected" ? job.review?.note || "" : "",
  live: job.active === true,
  expiresAt: job.expiresAt || null,
  createdAt: job.createdAt || null,
});

// @desc    Post a job (free). It shows once admin has approved it.
// @route   POST /api/job-feed/posted
// @access  Private
exports.createPost = async (req, res) => {
  try {
    const userId = req.user._id;
    const checked = posting.validatePost(req.body || {});
    if (!checked.ok) {
      return res.status(400).json({ code: "INVALID_POST", errors: checked.errors });
    }
    const [pending, today] = await Promise.all([
      FeedJob.countDocuments({ postedBy: userId, provider: "posted", "review.status": "pending" }),
      FeedJob.countDocuments({
        postedBy: userId,
        provider: "posted",
        createdAt: { $gte: new Date(Date.now() - 24 * 60 * 60 * 1000) },
      }),
    ]);
    if (pending >= posting.MAX_PENDING_PER_USER || today >= posting.MAX_POSTS_PER_DAY) {
      return res.status(429).json({ code: "TOO_MANY_POSTS" });
    }
    const { key, externalId, board } = posting.newKey(userId);
    const job = await FeedJob.create({
      ...checked.job,
      key,
      externalId,
      board,
      provider: "posted",
      postedBy: userId,
      active: false,
      postedAt: null,
      review: { status: "pending" },
    });
    return res.status(201).json({ post: myPost(job) });
  } catch (error) {
    console.error("[JobFeed] createPost error", error?.message);
    return res.status(500).json({ message: "Could not post this job." });
  }
};

// @desc    The jobs I posted, and where each one stands
// @route   GET /api/job-feed/posted/mine
// @access  Private
exports.myPosts = async (req, res) => {
  try {
    const rows = await FeedJob.find({ postedBy: req.user._id, provider: "posted" })
      .sort({ createdAt: -1 })
      .limit(50)
      .lean();
    return res.json({ posts: rows.map(myPost) });
  } catch (error) {
    console.error("[JobFeed] myPosts error", error?.message);
    return res.status(500).json({ message: "Could not load your posts." });
  }
};

// @desc    Take down a job I posted
// @route   DELETE /api/job-feed/posted/:id
// @access  Private
exports.withdrawPost = async (req, res) => {
  try {
    const { id } = req.params;
    if (!mongoose.Types.ObjectId.isValid(id))
      return res.status(404).json({ message: "Not found." });
    const result = await FeedJob.updateOne(
      { _id: id, postedBy: req.user._id, provider: "posted" },
      { $set: { active: false, "review.status": "withdrawn" } }
    );
    if (!result?.matchedCount) return res.status(404).json({ message: "Not found." });
    return res.json({ withdrawn: true });
  } catch (error) {
    console.error("[JobFeed] withdrawPost error", error?.message);
    return res.status(500).json({ message: "Could not take this job down." });
  }
};

// @desc    Posted jobs for admin to read (pending first)
// @route   GET /api/job-feed/posted/review?status=pending
// @access  Admin
exports.reviewList = async (req, res) => {
  try {
    const status = ["pending", "approved", "rejected", "withdrawn"].includes(req.query.status)
      ? req.query.status
      : "pending";
    const rows = await FeedJob.find({ provider: "posted", "review.status": status })
      .sort({ createdAt: status === "pending" ? 1 : -1 })
      .limit(100)
      .lean();
    return res.json({
      posts: rows.map((j) => ({
        ...myPost(j),
        description: j.description,
        employmentType: j.employmentType,
        remote: !!j.remote,
        url: j.url || "",
        applyEmail: j.applyEmail || "",
        contactEmail: j.contactEmail || "",
        postedBy: j.postedBy ? String(j.postedBy) : null,
      })),
    });
  } catch (error) {
    console.error("[JobFeed] reviewList error", error?.message);
    return res.status(500).json({ message: "Could not load posted jobs." });
  }
};

// @desc    Approve or turn down a posted job
// @route   POST /api/job-feed/posted/:id/review  { decision: "approve"|"reject", note }
// @access  Admin
exports.reviewPost = async (req, res) => {
  try {
    const { id } = req.params;
    if (!mongoose.Types.ObjectId.isValid(id))
      return res.status(404).json({ message: "Not found." });
    const decision = req.body?.decision;
    if (!["approve", "reject"].includes(decision))
      return res.status(400).json({ message: "Say approve or reject." });
    const now = new Date();
    const set =
      decision === "approve"
        ? {
            active: true,
            postedAt: now,
            lastSeenAt: now,
            expiresAt: new Date(now.getTime() + posting.POSTED_DAYS * 24 * 60 * 60 * 1000),
            "review.status": "approved",
            "review.note": "",
          }
        : {
            active: false,
            "review.status": "rejected",
            "review.note": String(req.body?.note || "")
              .trim()
              .slice(0, 300),
          };
    const job = await FeedJob.findOneAndUpdate(
      {
        _id: id,
        provider: "posted",
        "review.status": { $in: ["pending", "approved", "rejected"] },
      },
      { $set: { ...set, "review.reviewedAt": now, "review.reviewedBy": req.user._id } },
      { new: true }
    ).lean();
    if (!job) return res.status(404).json({ message: "Not found." });
    return res.json({ post: myPost(job) });
  } catch (error) {
    console.error("[JobFeed] reviewPost error", error?.message);
    return res.status(500).json({ message: "Could not save the review." });
  }
};
