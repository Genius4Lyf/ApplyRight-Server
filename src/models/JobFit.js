const mongoose = require("mongoose");

// How one CV fits one job, as the light model read it. Kept so the card's badge and the job
// page's checklist are the same answer, and so a job is only read against a CV once.
//
// "Gaps", never "rejected": a stretch job still shows, with what it asks for that the CV
// does not show yet.
const requirementSchema = new mongoose.Schema(
  {
    name: { type: String, required: true },
    met: { type: Boolean, default: false },
  },
  { _id: false }
);

const jobFitSchema = new mongoose.Schema(
  {
    userId: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
    draftId: { type: mongoose.Schema.Types.ObjectId, ref: "DraftCV", required: true },
    jobId: { type: mongoose.Schema.Types.ObjectId, ref: "FeedJob", required: true },
    level: { type: String, enum: ["strong", "good", "stretch"], required: true },
    requirements: { type: [requirementSchema], default: [] },
    // When the CV was last changed at the time of reading, so a stale fit can be redone.
    cvUpdatedAt: { type: Date, default: null },
  },
  { timestamps: true }
);

jobFitSchema.index({ userId: 1, draftId: 1, jobId: 1 }, { unique: true });

module.exports = mongoose.model("JobFit", jobFitSchema);
