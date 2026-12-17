const express = require("express");
const router = express.Router();
const { protect } = require("../middleware/auth.middleware");
const interviewPrepController = require("../controllers/interviewPrep.controller");

router.post("/save-skills", protect, interviewPrepController.saveSkills);
router.get("/", protect, interviewPrepController.list);
router.get("/:applicationId", protect, interviewPrepController.getOne);
router.get("/:applicationId/linked-cv", protect, interviewPrepController.getLinkedCV);
// Uploaded resume text (for "View CV" when there's no ApplyRight-generated CV).
router.get("/:applicationId/resume-text", protect, interviewPrepController.getResumeText);

// Legacy single-string notes endpoint. Kept as a compat shim — the controller
// folds the incoming string into the first note in the new array shape.
router.patch("/:applicationId/notes", protect, interviewPrepController.updateNotes);

// Multi-note CRUD.
router.post("/:applicationId/notes", protect, interviewPrepController.createNote);
router.patch("/:applicationId/notes/:noteId", protect, interviewPrepController.updateNote);
router.delete("/:applicationId/notes/:noteId", protect, interviewPrepController.deleteNote);

router.patch(
  "/:applicationId/skill-confidence",
  protect,
  interviewPrepController.updateSkillConfidence
);

router.patch(
  "/:applicationId/question-confidence",
  protect,
  interviewPrepController.updateQuestionConfidence
);

// Story Bank: confidence + CRUD (manual add / edit-autosave / delete).
router.patch(
  "/:applicationId/story-confidence",
  protect,
  interviewPrepController.updateStoryConfidence
);
router.post("/:applicationId/stories", protect, interviewPrepController.createStory);
router.patch("/:applicationId/stories/:storyId", protect, interviewPrepController.updateStory);
router.delete("/:applicationId/stories/:storyId", protect, interviewPrepController.deleteStory);

// AI answer-grading and story-grading are paid for with credits. They used to be
// limited to weekly/monthly plan holders; those plans were retired on 2026-12-17,
// so anyone with enough credits can use them now. The controllers charge through
// chargeOrSkip (plan allowance first for anyone still on a plan, then the wallet)
// and answer 403 INSUFFICIENT_CREDITS when the balance is too low.
router.post("/:applicationId/grade-answer", protect, interviewPrepController.gradeAnswer);

router.post("/:applicationId/grade-story", protect, interviewPrepController.gradeStoryAnswer);

// The live voice interview ("Interview Mode") was removed on 2026-12-17 along with the
// weekly/monthly plans that funded it. Older app builds (the Android app in particular)
// can still call these endpoints, so they answer 410 with a stable code the client can
// show, instead of a bare 404. The handlers in interviewPrep.controller.js are no longer
// routed; delete them in a follow-up once nothing references them.
const interviewModeRemoved = (req, res) =>
  res.status(410).json({
    message: "Live interview mode is no longer available.",
    code: "INTERVIEW_MODE_REMOVED",
  });
router.post("/tts", protect, interviewModeRemoved);
router.post("/:applicationId/follow-up", protect, interviewModeRemoved);
router.post("/:applicationId/conversation-turn", protect, interviewModeRemoved);
router.get("/:applicationId/panel", protect, interviewModeRemoved);
router.post("/:applicationId/realtime-session", protect, interviewModeRemoved);
router.post("/:applicationId/realtime-segment", protect, interviewModeRemoved);
router.post("/:applicationId/assess-interview", protect, interviewModeRemoved);
router.post("/:applicationId/interview-session", protect, interviewModeRemoved);

router.delete("/:applicationId", protect, interviewPrepController.remove);

module.exports = router;
