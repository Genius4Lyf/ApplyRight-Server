const mongoose = require("mongoose");

// A job read from a company's own public careers feed (voice plan stage 5, Dec 2026).
//
// The owner chose careers feeds over the Jobberman scraper on 2026-12-19: every job here is
// one its company publishes for other sites to read, and every card links back to the
// original post. `key` is provider:board:id, so a re-read updates the same row.
const feedJobSchema = new mongoose.Schema(
  {
    key: { type: String, required: true, unique: true },
    // "posted": an employer posted it on ApplyRight with the free post-a-job form. It shows
    // only once admin has approved it, and comes down after POSTED_DAYS.
    provider: {
      type: String,
      enum: ["greenhouse", "lever", "ashby", "workable", "posted"],
      required: true,
    },
    board: { type: String, required: true },
    company: { type: String, required: true },
    externalId: { type: String, required: true },
    title: { type: String, required: true },
    location: { type: String, default: "" },
    remote: { type: Boolean, default: false },
    department: { type: String, default: "" },
    employmentType: { type: String, default: "" },
    // Plain text, bounded. The original post is always one tap away.
    description: { type: String, default: "" },
    // The original post. A posted job that takes applications by email has none.
    url: {
      type: String,
      default: "",
      required: function () {
        return this.provider !== "posted";
      },
    },
    postedAt: { type: Date, default: null },
    // Still listed on the company's feed at the last read.
    active: { type: Boolean, default: true, index: true },
    lastSeenAt: { type: Date, default: Date.now },

    // Posted jobs only.
    postedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null, index: true },
    contactEmail: { type: String, default: "" },
    applyEmail: { type: String, default: "" },
    expiresAt: { type: Date, default: null },
    review: {
      status: {
        type: String,
        enum: ["pending", "approved", "rejected", "withdrawn", null],
        default: null,
      },
      note: { type: String, default: "" },
      reviewedAt: { type: Date, default: null },
      reviewedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null },
    },
  },
  { timestamps: true }
);

feedJobSchema.index({ active: 1, postedAt: -1 });
feedJobSchema.index({ provider: 1, "review.status": 1, createdAt: -1 });

module.exports = mongoose.model("FeedJob", feedJobSchema);
