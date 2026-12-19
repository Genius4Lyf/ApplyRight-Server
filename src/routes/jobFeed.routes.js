const express = require("express");
const router = express.Router();
const { protect, admin } = require("../middleware/auth.middleware");
const c = require("../controllers/jobFeed.controller");

router.get("/", protect, c.getFeed);
router.get("/saved", protect, c.getSaved);
router.post("/refresh", protect, admin, c.refresh);
router.get("/:id", protect, c.getJob);
router.post("/:id/save", protect, c.saveJob);
router.delete("/:id/save", protect, c.saveJob);

module.exports = router;
