// Reading one company's public careers feed and turning it into our job shape.
//
// These are the endpoints each provider publishes for careers pages and job sites. None needs
// a key. Each adapter returns [{ externalId, title, location, remote, department,
// employmentType, description, url, postedAt }].
const axios = require("axios");

const TIMEOUT_MS = 15000;
const MAX_DESCRIPTION = 6000;

// HTML to readable plain text, bounded. The page shows this; the original post has the rest.
const htmlToText = (html = "") =>
  String(html || "")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&nbsp;/g, " ")
    .replace(/<\s*(br|\/p|\/li|\/h\d|\/div)\s*\/?>/gi, "\n")
    .replace(/<li[^>]*>/gi, "• ")
    .replace(/<[^>]+>/g, "")
    .replace(/&amp;/g, "&")
    .replace(/[ \t]+/g, " ")
    .replace(/\n\s*\n\s*\n+/g, "\n\n")
    .trim()
    .slice(0, MAX_DESCRIPTION);

const date = (v) => {
  if (v == null || v === "") return null;
  const d = new Date(typeof v === "number" ? v : String(v));
  return Number.isNaN(d.getTime()) ? null : d;
};

const isRemote = (...parts) => /\bremote\b/i.test(parts.filter(Boolean).join(" "));

const get = (url) =>
  axios.get(url, { timeout: TIMEOUT_MS, headers: { Accept: "application/json" } });

const greenhouse = async ({ board, region }) => {
  const host = region === "eu" ? "boards-api.eu.greenhouse.io" : "boards-api.greenhouse.io";
  const { data } = await get(
    `https://${host}/v1/boards/${encodeURIComponent(board)}/jobs?content=true`
  );
  return (data?.jobs || []).map((j) => {
    const location = j?.location?.name || (j?.offices || []).map((o) => o?.name).join(", ");
    return {
      externalId: String(j.id),
      title: String(j.title || "").trim(),
      location: String(location || "").trim(),
      remote: isRemote(location),
      department: (j?.departments || [])
        .map((d) => d?.name)
        .filter(Boolean)
        .join(", "),
      employmentType: "",
      description: htmlToText(j.content),
      url: j.absolute_url,
      postedAt: date(j.first_published || j.updated_at),
    };
  });
};

const lever = async ({ board }) => {
  const { data } = await get(
    `https://api.lever.co/v0/postings/${encodeURIComponent(board)}?mode=json`
  );
  return (Array.isArray(data) ? data : []).map((j) => {
    const location = j?.categories?.location || (j?.categories?.allLocations || []).join(", ");
    return {
      externalId: String(j.id),
      title: String(j.text || "").trim(),
      location: String(location || "").trim(),
      remote: j?.workplaceType === "remote" || isRemote(location),
      department: j?.categories?.team || j?.categories?.department || "",
      employmentType: j?.categories?.commitment || "",
      description: String(j.descriptionPlain || htmlToText(j.description) || "")
        .trim()
        .slice(0, MAX_DESCRIPTION),
      url: j.hostedUrl,
      postedAt: date(j.createdAt),
    };
  });
};

const ashby = async ({ board }) => {
  const { data } = await get(
    `https://api.ashbyhq.com/posting-api/job-board/${encodeURIComponent(board)}`
  );
  return (data?.jobs || [])
    .filter((j) => j?.isListed !== false)
    .map((j) => {
      const country = j?.address?.postalAddress?.addressCountry || "";
      const location = [
        j?.location,
        country && !String(j?.location || "").includes(country) ? country : "",
      ]
        .filter(Boolean)
        .join(", ");
      return {
        externalId: String(j.id || j.jobUrl),
        title: String(j.title || "").trim(),
        location,
        remote: j?.isRemote === true || isRemote(location),
        department: j?.department || j?.team || "",
        employmentType: j?.employmentType || "",
        description: String(j.descriptionPlain || htmlToText(j.descriptionHtml) || "")
          .trim()
          .slice(0, MAX_DESCRIPTION),
        url: j.jobUrl || j.applyUrl,
        postedAt: date(j.publishedAt),
      };
    });
};

const workable = async ({ board }) => {
  const { data } = await get(
    `https://apply.workable.com/api/v1/widget/accounts/${encodeURIComponent(board)}?details=true`
  );
  return (data?.jobs || []).map((j) => {
    const location =
      j?.location?.location_str ||
      [j?.city, j?.state, j?.country].filter(Boolean).join(", ") ||
      (j?.locations || []).map((l) => [l?.city, l?.country].filter(Boolean).join(", ")).join("; ");
    return {
      externalId: String(j.shortcode || j.id || j.url),
      title: String(j.title || "").trim(),
      location: String(location || "").trim(),
      remote: j?.telecommuting === true || isRemote(location),
      department: j?.department || "",
      employmentType: j?.employment_type || "",
      description: htmlToText(j.description || j.full_description),
      url: j.url || j.shortlink,
      postedAt: date(j.published_on || j.created_at),
    };
  });
};

const ADAPTERS = { greenhouse, lever, ashby, workable };

const readSource = async (source) => {
  const adapter = ADAPTERS[source.provider];
  if (!adapter) return [];
  const jobs = await adapter(source);
  return jobs.filter((j) => j.externalId && j.title && /^https:\/\//.test(String(j.url || "")));
};

module.exports = { readSource, htmlToText, ADAPTERS };
