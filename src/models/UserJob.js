const mongoose = require("mongoose");

// A person's own list: this week's matches, and the jobs they saved. One row per user and
// week for the feed (`weekKey` set), and one row per saved job (`saved` true).
const userJobSchema = new mongoose.Schema(
  {
    userId: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true, index: true },
    kind: { type: String, enum: ["week", "saved"], required: true },
    // kind "week"
    weekKey: { type: String, default: null },
    draftId: { type: mongoose.Schema.Types.ObjectId, ref: "DraftCV", default: null },
    jobIds: { type: [mongoose.Schema.Types.ObjectId], default: [] },
    // Which CVs the week was built from, and which CV each job was matched with.
    cvKey: { type: String, default: "" },
    picks: {
      type: [
        {
          _id: false,
          jobId: { type: mongoose.Schema.Types.ObjectId, ref: "FeedJob" },
          draftId: { type: mongoose.Schema.Types.ObjectId, ref: "DraftCV" },
        },
      ],
      default: [],
    },
    // kind "saved"
    jobId: { type: mongoose.Schema.Types.ObjectId, ref: "FeedJob", default: null },
  },
  { timestamps: true }
);

userJobSchema.index({ userId: 1, kind: 1, weekKey: 1 });
userJobSchema.index({ userId: 1, kind: 1, jobId: 1 });

module.exports = mongoose.model("UserJob", userJobSchema);
