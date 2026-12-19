const mongoose = require("mongoose");

// A job read from a company's own public careers feed (voice plan stage 5, Dec 2026).
//
// The owner chose careers feeds over the Jobberman scraper on 2026-12-19: every job here is
// one its company publishes for other sites to read, and every card links back to the
// original post. `key` is provider:board:id, so a re-read updates the same row.
const feedJobSchema = new mongoose.Schema(
  {
    key: { type: String, required: true, unique: true },
    provider: { type: String, enum: ["greenhouse", "lever", "ashby", "workable"], required: true },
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
    url: { type: String, required: true },
    postedAt: { type: Date, default: null },
    // Still listed on the company's feed at the last read.
    active: { type: Boolean, default: true, index: true },
    lastSeenAt: { type: Date, default: Date.now },
  },
  { timestamps: true }
);

feedJobSchema.index({ active: 1, postedAt: -1 });

module.exports = mongoose.model("FeedJob", feedJobSchema);
