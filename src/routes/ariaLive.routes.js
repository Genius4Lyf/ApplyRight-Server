const express = require("express");
const router = express.Router();
const { protect } = require("../middleware/auth.middleware");
const multer = require("multer");
const ariaLiveController = require("../controllers/ariaLive.controller");
const { MAX_CLIP_BYTES } = require("../services/ariaVoice.service");

// One recorded answer per request, kept in memory only for the length of the request: it is
// sent to speech to text and never stored.
const clipUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_CLIP_BYTES, files: 1 },
  fileFilter: (req, file, cb) => cb(null, /^audio\//.test(file.mimetype || "")),
});

// Deliberately NOT requireTier, matching the live-interview route: the gate is the minute
// BALANCE, checked in the controller, so a free user can spend their first-role taste and a
// paid user with no Aria minutes is stopped just the same. Tier is the wrong question here.
router.get("/engine", protect, ariaLiveController.getAriaLiveEngine);
router.post("/session", protect, ariaLiveController.createAriaLiveSession);

// Settles a finished call straight away so the balance in the sidebar is right before the
// user looks at it. The server's sideband settles it regardless — this is a courtesy, not
// the source of truth, and both paths share one idempotent settle.
router.post("/end", protect, ariaLiveController.endAriaLiveSession);

// The cheaper engine's turns (voice plan stage 2). See ariaLiveController.ariaVoiceTurn.
router.post("/turn", protect, clipUpload.single("audio"), ariaLiveController.ariaVoiceTurn);

module.exports = router;
