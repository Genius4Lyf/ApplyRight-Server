const express = require("express");
const router = express.Router();
const { protect, admin } = require("../middleware/auth.middleware");
const c = require("../controllers/jobFeed.controller");

router.get("/", protect, c.getFeed);
router.get("/saved", protect, c.getSaved);
router.post("/refresh", protect, admin, c.refresh);
// The free post-a-job form. These come before "/:id" so they are not read as a job id.
router.post("/posted", protect, c.createPost);
router.get("/posted/mine", protect, c.myPosts);
router.get("/posted/review", protect, admin, c.reviewList);
router.post("/posted/:id/review", protect, admin, c.reviewPost);
router.delete("/posted/:id", protect, c.withdrawPost);
router.get("/:id", protect, c.getJob);
router.post("/:id/save", protect, c.saveJob);
router.delete("/:id/save", protect, c.saveJob);

module.exports = router;
