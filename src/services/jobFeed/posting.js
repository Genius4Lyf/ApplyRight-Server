// The free post-a-job form (voice plan stage 5, Dec 2026).
//
// The owner chose "careers feeds and a post-a-job form" on 2026-12-19. An employer fills the
// form; the job waits for admin to read it, and shows in people's matches only once approved.
// Everything here is plain text that other people will read, so it is checked hard and
// stored without markup.
const crypto = require("crypto");

const POSTED_DAYS = 30;
const MAX_PENDING_PER_USER = 3;
const MAX_POSTS_PER_DAY = 5;
const EMPLOYMENT_TYPES = ["Full time", "Part time", "Contract", "Internship", "Graduate trainee"];

const LIMITS = {
  title: [3, 120],
  company: [2, 100],
  location: [2, 100],
  description: [80, 6000],
};

const EMAIL_RE = /^[^\s@<>()",;:]+@[^\s@<>()",;:]+\.[a-z]{2,}$/i;

// Plain text: no tags, no control characters, tidy spacing, kept line breaks.
const plain = (v) =>
  String(v ?? "")
    .replace(/<[^>]*>/g, " ")
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, "")
    .replace(/[ \t]+/g, " ")
    .replace(/\n{3,}/g, "\n\n")
    .trim();

const oneLine = (v) => plain(v).replace(/\s+/g, " ");

const httpsUrl = (v) => {
  const raw = String(v ?? "").trim();
  if (!raw || raw.length > 500) return null;
  try {
    const u = new URL(raw);
    if (u.protocol !== "https:" || !u.hostname.includes(".") || u.username || u.password)
      return null;
    return u.toString();
  } catch {
    return null;
  }
};

/**
 * Check a post from the form.
 * @returns {{ ok:true, job:object } | { ok:false, errors:object }}
 */
const validatePost = (body = {}) => {
  const errors = {};
  const job = {
    title: oneLine(body.title),
    company: oneLine(body.company),
    location: oneLine(body.location),
    description: plain(body.description),
    remote: body.remote === true,
    employmentType: EMPLOYMENT_TYPES.includes(body.employmentType) ? body.employmentType : "",
  };
  for (const [field, [min, max]] of Object.entries(LIMITS)) {
    const n = job[field].length;
    if (n < min) errors[field] = "too_short";
    else if (n > max) errors[field] = "too_long";
  }
  const contactEmail = String(body.contactEmail ?? "")
    .trim()
    .toLowerCase();
  if (!EMAIL_RE.test(contactEmail) || contactEmail.length > 200) errors.contactEmail = "invalid";
  job.contactEmail = contactEmail;

  // How to apply: a link to the company's own page, or an email address. One is needed.
  const applyUrlRaw = String(body.applyUrl ?? "").trim();
  const applyEmailRaw = String(body.applyEmail ?? "")
    .trim()
    .toLowerCase();
  job.url = applyUrlRaw ? httpsUrl(applyUrlRaw) : "";
  if (applyUrlRaw && !job.url) errors.applyUrl = "invalid";
  job.applyEmail = applyEmailRaw;
  if (applyEmailRaw && (!EMAIL_RE.test(applyEmailRaw) || applyEmailRaw.length > 200))
    errors.applyEmail = "invalid";
  if (!applyUrlRaw && !applyEmailRaw) errors.apply = "required";

  if (Object.keys(errors).length) return { ok: false, errors };
  return { ok: true, job };
};

const newKey = (userId) => {
  const id = crypto.randomBytes(8).toString("hex");
  return { key: `posted:applyright:${id}`, externalId: id, board: "applyright", userId };
};

module.exports = {
  validatePost,
  newKey,
  POSTED_DAYS,
  MAX_PENDING_PER_USER,
  MAX_POSTS_PER_DAY,
  EMPLOYMENT_TYPES,
  LIMITS,
};
