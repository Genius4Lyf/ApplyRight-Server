// The Jobs tab (voice plan stage 5, Dec 2026): reading companies' own careers feeds, keeping
// only jobs open to people in Nigeria, matching them to a CV, and the endpoints.
const request = require("supertest");
const axios = require("axios");
const app = require("../src/app");
const User = require("../src/models/User");
const FeedJob = require("../src/models/FeedJob");
const JobFit = require("../src/models/JobFit");
const UserJob = require("../src/models/UserJob");
const DraftCV = require("../src/models/DraftCV");
const aiService = require("../src/services/ai.service");
const jwt = require("jsonwebtoken");

jest.mock("express-rate-limit", () => jest.fn(() => (req, res, next) => next()));
jest.mock("axios");
jest.mock("../src/models/SystemSettings");
jest.mock("../src/models/User");
jest.mock("../src/models/FeedJob");
jest.mock("../src/models/JobFit");
jest.mock("../src/models/UserJob");
jest.mock("../src/models/DraftCV");
jest.mock("../src/services/ai.service", () => ({
  cvDigest: jest.fn(() => "CV DIGEST"),
  callModel: jest.fn(),
}));
jest.mock("jsonwebtoken");

const { readSource, htmlToText, plainText } = require("../src/services/jobFeed/providers");
const ingest = require("../src/services/jobFeed/ingest");
const match = require("../src/services/jobFeed/match");
const { mergeSources } = require("../src/services/jobFeed/sources");

const userId = "60c72b2f9b1d8b2bad6e1a11";
const lean = (v) => ({ lean: jest.fn().mockResolvedValue(v) });
const chain = (v) => {
  const q = {
    select: () => q,
    sort: () => q,
    limit: () => q,
    lean: jest.fn().mockResolvedValue(v),
  };
  return q;
};

const asUser = () => {
  jwt.verify.mockReturnValue({ id: userId });
  const doc = { _id: userId, role: "user" };
  User.findById.mockImplementation(() => ({
    select: () => {
      const p = Promise.resolve(doc);
      p.lean = () => Promise.resolve(doc);
      return p;
    },
  }));
};

beforeEach(() => {
  jest.clearAllMocks();
  ingest._reset();
  FeedJob.updateOne.mockResolvedValue({});
  FeedJob.updateMany.mockResolvedValue({});
});

describe("reading careers feeds", () => {
  it("reads a Greenhouse board, on the EU host when asked", async () => {
    axios.get.mockResolvedValue({
      data: {
        jobs: [
          {
            id: 7,
            title: "Customer Success Associate",
            location: { name: "Lagos, Nigeria" },
            content:
              "&lt;p&gt;Help merchants&lt;/p&gt;&lt;ul&gt;&lt;li&gt;Excel&lt;/li&gt;&lt;/ul&gt;",
            absolute_url: "https://job-boards.eu.greenhouse.io/moniepoint/jobs/7",
            first_published: "2026-12-10T10:00:00Z",
            departments: [{ name: "Operations" }],
          },
        ],
      },
    });
    const jobs = await readSource({ provider: "greenhouse", board: "moniepoint", region: "eu" });
    expect(axios.get.mock.calls[0][0]).toBe(
      "https://boards-api.eu.greenhouse.io/v1/boards/moniepoint/jobs?content=true"
    );
    expect(jobs[0]).toMatchObject({
      externalId: "7",
      title: "Customer Success Associate",
      location: "Lagos, Nigeria",
      department: "Operations",
      url: "https://job-boards.eu.greenhouse.io/moniepoint/jobs/7",
    });
    expect(jobs[0].description).toContain("Help merchants");
    expect(jobs[0].description).toContain("• Excel");
  });

  it("reads Ashby, Lever and Workable boards into the same shape", async () => {
    axios.get.mockResolvedValueOnce({
      data: {
        jobs: [
          {
            id: "a1",
            title: "Sales Executive - Warri",
            location: "Warri",
            address: { postalAddress: { addressCountry: "Nigeria" } },
            jobUrl: "https://jobs.ashbyhq.com/m-kopa/a1",
            descriptionPlain: "Sell phones",
            publishedAt: "2026-12-01",
          },
          { id: "a2", title: "Hidden", isListed: false, jobUrl: "https://jobs.ashbyhq.com/x/a2" },
        ],
      },
    });
    const ash = await readSource({ provider: "ashby", board: "m-kopa" });
    expect(ash).toHaveLength(1);
    expect(ash[0].location).toBe("Warri, Nigeria");

    axios.get.mockResolvedValueOnce({
      data: [
        {
          id: "l1",
          text: "Graduate Trainee",
          categories: { location: "Lagos", team: "Ops", commitment: "Full-time" },
          hostedUrl: "https://jobs.lever.co/acme/l1",
          descriptionPlain: "Learn",
          createdAt: 1765000000000,
        },
      ],
    });
    const lev = await readSource({ provider: "lever", board: "acme" });
    expect(lev[0]).toMatchObject({ title: "Graduate Trainee", employmentType: "Full-time" });

    axios.get.mockResolvedValueOnce({
      data: {
        jobs: [
          {
            shortcode: "W1",
            title: "Technology Intern",
            city: "Lagos",
            country: "Nigeria",
            url: "https://apply.workable.com/j/W1",
            description: "<p>Intern</p>",
          },
        ],
      },
    });
    const wk = await readSource({ provider: "workable", board: "kuda" });
    expect(wk[0]).toMatchObject({ externalId: "W1", location: "Lagos, Nigeria" });
  });

  it("drops a job without a secure link to the original post", async () => {
    axios.get.mockResolvedValue({ data: [{ id: "x", text: "Role", hostedUrl: "http://x" }] });
    expect(await readSource({ provider: "lever", board: "acme" })).toEqual([]);
  });

  it("turns HTML into readable text", () => {
    expect(htmlToText("<p>One</p><p>Two &amp; three</p>")).toBe("One\nTwo & three");
  });

  it("reads escaped HTML as feeds send it, with no stray entities or broken bullets", () => {
    const greenhouse =
      "&lt;h3&gt;About the role&lt;/h3&gt;&lt;p&gt;We&amp;rsquo;re hiring in Lagos&amp;nbsp;&amp;mdash; join us.&lt;/p&gt;" +
      "&lt;ul&gt;&lt;li&gt;&lt;p&gt;Excel &amp;amp; Sheets&lt;/p&gt;&lt;/li&gt;&lt;li&gt;&lt;p&gt;2+ years&lt;/p&gt;&lt;/li&gt;&lt;/ul&gt;";
    const text = htmlToText(greenhouse);
    expect(text).toBe(
      "About the role\nWe\u2019re hiring in Lagos \u2014 join us.\n\n• Excel & Sheets\n• 2+ years"
    );
    expect(text).not.toMatch(/&[a-z#0-9]+;/i);
  });

  it("leaves the words of a link and drops its address", () => {
    expect(
      plainText(
        "Read our story [https://acme.example/about] and apply.\nSee [our values](https://acme.example/values).\nMore at <https://acme.example> or https://acme.example/jobs ."
      )
    ).toBe(
      "Read our story and apply.\nSee our values.\nMore at acme.example or acme.example/jobs ."
    );
    expect(
      htmlToText('<p>Apply via <a href="https://x.example">https://x.example/apply</a> today.</p>')
    ).toBe("Apply via x.example/apply today.");
  });

  it("keeps only jobs placed in Nigeria, or remote and open to Africa", () => {
    expect(ingest.inNigeria({ location: "Lagos, Nigeria" })).toBe(true);
    expect(ingest.inNigeria({ location: "Warri" })).toBe(true);
    expect(ingest.inNigeria({ location: "Remote - Africa", remote: true })).toBe(true);
    expect(ingest.inNigeria({ location: "Nairobi, Kenya" })).toBe(false);
    expect(ingest.inNigeria({ location: "Remote - US", remote: true })).toBe(false);
  });

  it("checks admin's extra sources and drops malformed ones", () => {
    const all = mergeSources([
      { provider: "lever", board: "acme", company: "Acme" },
      { provider: "lever", board: "../etc", company: "Bad" },
      { provider: "indeed", board: "x", company: "X" },
      { provider: "greenhouse", board: "PAYSTACK", company: "Dup" },
    ]);
    expect(all.find((s) => s.board === "acme")).toBeTruthy();
    expect(all.find((s) => s.board === "../etc")).toBeFalsy();
    expect(all.find((s) => s.provider === "indeed")).toBeFalsy();
    expect(all.filter((s) => s.board.toLowerCase() === "paystack")).toHaveLength(1);
  });

  it("stores Nigeria jobs, retires ones gone from the board, and survives a failing source", async () => {
    axios.get.mockImplementation((url) => {
      if (url.includes("paystack")) {
        return Promise.resolve({
          data: {
            jobs: [
              {
                id: 1,
                title: "Associate",
                location: { name: "Lagos" },
                absolute_url: "https://a/1",
              },
              {
                id: 2,
                title: "Engineer",
                location: { name: "Cape Town" },
                absolute_url: "https://a/2",
              },
            ],
          },
        });
      }
      return Promise.reject(new Error("down"));
    });
    const summary = await ingest.ingestAll();
    expect(summary.kept).toBe(1);
    expect(summary.failed.length).toBe(summary.sources - 1);
    expect(FeedJob.updateOne).toHaveBeenCalledTimes(1);
    expect(FeedJob.updateOne.mock.calls[0][0]).toEqual({ key: "greenhouse:paystack:1" });
    expect(FeedJob.updateMany).toHaveBeenCalledWith(
      {
        provider: "greenhouse",
        board: "paystack",
        key: { $nin: ["greenhouse:paystack:1"] },
        active: true,
      },
      { $set: { active: false } }
    );
  });
});

describe("matching jobs to a CV", () => {
  const draft = {
    _id: "d1",
    careerStage: "grad",
    updatedAt: new Date("2026-12-18"),
    experience: [
      { title: "Customer Service Assistant", description: "Answered calls, used Excel" },
    ],
    education: [{ degree: "BSc", field: "Economics" }],
    skills: ["Excel"],
  };

  it("prefers jobs whose title shares the CV's words, and entry-level jobs for graduates", () => {
    const profile = match.cvProfile(draft);
    const near = match.overlapScore(
      profile,
      { title: "Customer Service Associate", description: "" },
      { grad: true }
    );
    const far = match.overlapScore(
      profile,
      { title: "Senior Backend Engineer", description: "Go" },
      { grad: true }
    );
    expect(near).toBeGreaterThan(far);
  });

  it("weeks start on Monday, Lagos time", () => {
    expect(match.weekKey(new Date("2026-12-19T12:00:00Z"))).toBe("2026-12-14");
    expect(match.weekKey(new Date("2026-12-20T23:30:00Z"))).toBe("2026-12-21");
  });

  it("reads the model's answer, keeping only known jobs and a known level", () => {
    const fits = match.readFits(
      {
        jobs: [
          {
            id: "j1",
            level: "good",
            requirements: [
              { name: "Excel", met: true },
              { name: "Driving", met: "yes" },
            ],
          },
          { id: "zz", level: "strong", requirements: [{ name: "x", met: true }] },
          { id: "j2", level: "amazing", requirements: [{ name: "Degree", met: true }] },
        ],
      },
      new Set(["j1", "j2"])
    );
    expect(fits.get("j1").requirements).toEqual([
      { name: "Excel", met: true },
      { name: "Driving", met: false },
    ]);
    expect(fits.has("zz")).toBe(false);
    expect(fits.get("j2").level).toBe("stretch");
  });

  it("builds the week from the closest jobs, best fits first, and keeps it", async () => {
    DraftCV.find.mockReturnValue(chain([draft]));
    UserJob.findOne.mockReturnValue(lean(null));
    UserJob.updateOne.mockResolvedValue({});
    JobFit.updateOne.mockResolvedValue({});
    FeedJob.find.mockReturnValue(
      chain([
        { _id: "j1", title: "Customer Service Associate", company: "A", description: "" },
        { _id: "j2", title: "Customer Experience Trainee", company: "B", description: "customer" },
        { _id: "j3", title: "Rocket Scientist", company: "C", description: "rockets" },
      ])
    );
    aiService.callModel.mockResolvedValue({
      jobs: [
        {
          id: "j1",
          level: "good",
          requirements: [
            { name: "Customer service", met: true },
            { name: "SQL", met: false },
          ],
        },
        { id: "j2", level: "strong", requirements: [{ name: "Degree", met: true }] },
      ],
    });
    const feed = await match.weeklyFeed(userId, { now: new Date("2026-12-19T12:00:00Z") });
    expect(feed.jobIds).toEqual(["j2", "j1"]);
    // The job with no words in common was never sent to the model.
    expect(aiService.callModel.mock.calls[0][1].user).not.toContain("Rocket");
    expect(UserJob.updateOne).toHaveBeenCalledWith(
      { userId, kind: "week", weekKey: "2026-12-14" },
      {
        $set: {
          draftId: "d1",
          cvKey: "d1",
          jobIds: ["j2", "j1"],
          picks: [
            { jobId: "j2", draftId: "d1" },
            { jobId: "j1", draftId: "d1" },
          ],
        },
      },
      { upsert: true }
    );
  });

  it("reuses this week's list when the CV has not changed", async () => {
    DraftCV.find.mockReturnValue(chain([draft]));
    UserJob.findOne.mockReturnValue(
      lean({
        draftId: "d1",
        cvKey: "d1",
        jobIds: ["j9"],
        updatedAt: new Date("2026-12-18T12:00:00Z"),
      })
    );
    const feed = await match.weeklyFeed(userId, { now: new Date("2026-12-19T12:00:00Z") });
    expect(feed.jobIds).toEqual(["j9"]);
    expect(aiService.callModel).not.toHaveBeenCalled();
  });

  it("matches each job with whichever CV fits it best, and names that CV", async () => {
    const sales = {
      _id: "d2",
      title: "Sales CV",
      updatedAt: new Date("2026-12-17"),
      experience: [{ title: "Sales Executive", description: "Closed deals, met sales targets" }],
    };
    const ranked = match.ranked([{ ...draft, title: "Service CV" }, sales]);
    expect(
      match.bestCvFor({ title: "Sales Executive", description: "sales targets" }, ranked).cv._id
    ).toBe("d2");
    expect(
      match.bestCvFor({ title: "Customer Service Associate", description: "" }, ranked).cv._id
    ).toBe("d1");
  });

  it("builds the week again when a CV is added", async () => {
    const sales = { ...draft, _id: "d2", title: "Sales CV" };
    DraftCV.find.mockReturnValue(chain([draft, sales]));
    UserJob.findOne.mockReturnValue(
      lean({
        cvKey: "d1",
        jobIds: ["j9"],
        updatedAt: new Date("2026-12-19T11:00:00Z"),
      })
    );
    FeedJob.find.mockReturnValue(chain([]));
    UserJob.updateOne.mockResolvedValue({});
    const feed = await match.weeklyFeed(userId, { now: new Date("2026-12-19T12:00:00Z") });
    expect(feed.jobIds).toEqual([]);
    expect(UserJob.updateOne.mock.calls[0][1].$set.cvKey).toBe("d1,d2");
  });

  it("asks the model never to count a requirement the CV does not show", () => {
    expect(match.FIT_SYSTEM).toContain(
      'Mark a requirement "met" only when the CV clearly shows it'
    );
    expect(match.FIT_SYSTEM).toContain("You never invent experience");
  });
});

describe("the job feed endpoints", () => {
  beforeEach(() => {
    asUser();
    FeedJob.exists.mockResolvedValue(true);
  });

  it("says there is no CV to match yet", async () => {
    DraftCV.findOne.mockReturnValue(chain(null));
    DraftCV.find.mockReturnValue(chain([]));
    // A fresh read starts in the background.
    axios.get.mockResolvedValue({ data: { jobs: [] } });
    const res = await request(app).get("/api/job-feed").set("Authorization", "Bearer t");
    expect(res.status).toBe(200);
    expect(res.body.cv).toBeNull();
    expect(res.body.jobs).toEqual([]);
  });

  it("returns this week's cards with their fit and saved state", async () => {
    const spy = jest.spyOn(match, "weeklyFeed").mockResolvedValue({
      cv: { _id: "d1", title: "My CV" },
      cvs: [{ _id: "d1", title: "My CV" }],
      weekOf: "2026-12-14",
      jobIds: ["64b000000000000000000001"],
      picks: new Map([["64b000000000000000000001", "d1"]]),
    });
    FeedJob.find.mockReturnValue(
      lean([
        {
          _id: "64b000000000000000000001",
          title: "Graduate Trainee",
          company: "Moniepoint",
          location: "Lagos",
          provider: "greenhouse",
          url: "https://x/1",
          active: true,
        },
      ])
    );
    JobFit.find.mockReturnValue(
      lean([
        {
          jobId: "64b000000000000000000001",
          draftId: "d1",
          level: "good",
          requirements: [
            { name: "Degree", met: true },
            { name: "Excel", met: false },
          ],
        },
      ])
    );
    UserJob.find.mockReturnValue({ select: () => lean([{ jobId: "64b000000000000000000001" }]) });
    axios.get.mockResolvedValue({ data: { jobs: [] } });

    const res = await request(app).get("/api/job-feed").set("Authorization", "Bearer t");
    expect(res.body.jobs[0]).toMatchObject({
      title: "Graduate Trainee",
      company: "Moniepoint",
      source: "Company site",
      saved: true,
      cv: { id: "d1", title: "My CV" },
      fit: {
        level: "good",
        met: 1,
        total: 2,
        checks: [
          { name: "Degree", met: true },
          { name: "Excel", met: false },
        ],
      },
    });
    spy.mockRestore();
  });

  it("saves and unsaves a job", async () => {
    FeedJob.exists.mockResolvedValue(true);
    UserJob.updateOne.mockResolvedValue({});
    UserJob.deleteOne.mockResolvedValue({});
    let res = await request(app)
      .post("/api/job-feed/64b000000000000000000001/save")
      .set("Authorization", "Bearer t");
    expect(res.body).toEqual({ saved: true });
    res = await request(app)
      .delete("/api/job-feed/64b000000000000000000001/save")
      .set("Authorization", "Bearer t");
    expect(res.body).toEqual({ saved: false });
  });

  it("checks a job against the CV that fits it best, or another CV the person picks", async () => {
    const service = {
      _id: "64b0000000000000000000d1",
      title: "Service CV",
      updatedAt: new Date("2026-12-18"),
      experience: [{ title: "Customer Service Assistant", description: "calls" }],
    };
    const sales = {
      _id: "64b0000000000000000000d2",
      title: "Sales CV",
      updatedAt: new Date("2026-12-17"),
      experience: [{ title: "Sales Executive", description: "sales targets" }],
    };
    DraftCV.find.mockReturnValue(chain([service, sales]));
    FeedJob.findById.mockReturnValue(
      lean({
        _id: "64b000000000000000000001",
        title: "Sales Executive",
        company: "Nwafor Motors",
        description: "Meet sales targets",
        provider: "greenhouse",
        url: "https://x/1",
        active: true,
      })
    );
    JobFit.findOne.mockReturnValue(
      lean({ level: "good", requirements: [{ name: "Sales", met: true }], cvUpdatedAt: null })
    );
    UserJob.find.mockReturnValue({ select: () => lean([]) });
    axios.get.mockResolvedValue({ data: { jobs: [] } });

    let res = await request(app)
      .get("/api/job-feed/64b000000000000000000001")
      .set("Authorization", "Bearer t");
    expect(res.body.cv).toEqual({ id: "64b0000000000000000000d2", title: "Sales CV" });
    expect(res.body.bestCvId).toBe("64b0000000000000000000d2");
    expect(res.body.cvs).toHaveLength(2);

    res = await request(app)
      .get("/api/job-feed/64b000000000000000000001?cv=64b0000000000000000000d1")
      .set("Authorization", "Bearer t");
    expect(res.body.cv.title).toBe("Service CV");
    expect(res.body.bestCvId).toBe("64b0000000000000000000d2");
  });

  it("404s a job id that is not one", async () => {
    const res = await request(app).get("/api/job-feed/nope").set("Authorization", "Bearer t");
    expect(res.status).toBe(404);
  });
});

describe("the free post-a-job form", () => {
  const posting = require("../src/services/jobFeed/posting");
  const good = {
    title: "Admin Officer",
    company: "Brightpath Logistics",
    location: "Lagos",
    description:
      "We need an admin officer to keep stock records, handle supplier invoices and support the operations team in our Lagos office.",
    contactEmail: "hr@brightpath.example",
    applyEmail: "jobs@brightpath.example",
    employmentType: "Full time",
  };
  const admin = () => {
    jwt.verify.mockReturnValue({ id: userId });
    const doc = { _id: userId, role: "admin" };
    User.findById.mockImplementation(() => ({
      select: () => {
        const p = Promise.resolve(doc);
        p.lean = () => Promise.resolve(doc);
        return p;
      },
    }));
  };

  it("keeps the post plain text and needs a way to apply", () => {
    const ok = posting.validatePost({
      ...good,
      title: "<b>Admin</b> Officer",
      description: `${good.description}<script>alert(1)</script>`,
    });
    expect(ok.ok).toBe(true);
    expect(ok.job.title).toBe("Admin Officer");
    expect(ok.job.description).not.toMatch(/<|>/);

    const none = posting.validatePost({ ...good, applyEmail: "" });
    expect(none.ok).toBe(false);
    expect(none.errors.apply).toBe("required");
  });

  it("takes only secure links and real-looking emails", () => {
    expect(posting.validatePost({ ...good, applyUrl: "http://x.com/jobs" }).errors.applyUrl).toBe(
      "invalid"
    );
    expect(posting.validatePost({ ...good, applyUrl: "javascript:alert(1)" }).errors.applyUrl).toBe(
      "invalid"
    );
    expect(posting.validatePost({ ...good, applyUrl: "https://bp.example/jobs/1" }).job.url).toBe(
      "https://bp.example/jobs/1"
    );
    expect(posting.validatePost({ ...good, contactEmail: "nope" }).errors.contactEmail).toBe(
      "invalid"
    );
    expect(posting.validatePost({ ...good, description: "Too short" }).errors.description).toBe(
      "too_short"
    );
  });

  it("stores a new post hidden until admin approves it", async () => {
    asUser();
    FeedJob.countDocuments.mockResolvedValue(0);
    FeedJob.create.mockImplementation(async (doc) => ({ _id: "64b0000000000000000000aa", ...doc }));
    const res = await request(app)
      .post("/api/job-feed/posted")
      .set("Authorization", "Bearer t")
      .send(good);
    expect(res.status).toBe(201);
    const stored = FeedJob.create.mock.calls[0][0];
    expect(stored).toMatchObject({
      provider: "posted",
      active: false,
      postedBy: userId,
      review: { status: "pending" },
    });
    expect(stored.key).toMatch(/^posted:applyright:[0-9a-f]{16}$/);
    expect(res.body.post).toMatchObject({ status: "pending", live: false });
  });

  it("turns away a bad post and too many posts", async () => {
    asUser();
    let res = await request(app)
      .post("/api/job-feed/posted")
      .set("Authorization", "Bearer t")
      .send({ ...good, title: "" });
    expect(res.status).toBe(400);
    expect(res.body.errors.title).toBe("too_short");

    FeedJob.countDocuments.mockResolvedValue(3);
    res = await request(app)
      .post("/api/job-feed/posted")
      .set("Authorization", "Bearer t")
      .send(good);
    expect(res.status).toBe(429);
    expect(FeedJob.create).not.toHaveBeenCalled();
  });

  it("lets only admin read and approve posts, which then go live for 30 days", async () => {
    asUser();
    let res = await request(app)
      .get("/api/job-feed/posted/review")
      .set("Authorization", "Bearer t");
    expect(res.status).toBe(401);

    admin();
    FeedJob.findOneAndUpdate.mockReturnValue(
      lean({
        _id: "64b0000000000000000000aa",
        title: "Admin Officer",
        active: true,
        review: { status: "approved" },
      })
    );
    res = await request(app)
      .post("/api/job-feed/posted/64b0000000000000000000aa/review")
      .set("Authorization", "Bearer t")
      .send({ decision: "approve" });
    expect(res.status).toBe(200);
    const set = FeedJob.findOneAndUpdate.mock.calls[0][1].$set;
    expect(set.active).toBe(true);
    expect(set["review.status"]).toBe("approved");
    const days = (set.expiresAt - set.postedAt) / (24 * 60 * 60 * 1000);
    expect(days).toBe(30);
  });

  it("hides a post nobody has approved from everyone but the person who posted it", async () => {
    asUser();
    FeedJob.findById.mockReturnValue(
      lean({
        _id: "64b0000000000000000000aa",
        provider: "posted",
        active: false,
        postedBy: "60c72b2f9b1d8b2bad6e1a99",
        title: "Admin Officer",
      })
    );
    const res = await request(app)
      .get("/api/job-feed/64b0000000000000000000aa")
      .set("Authorization", "Bearer t");
    expect(res.status).toBe(404);
  });

  it("takes posted jobs down once their time is up", async () => {
    FeedJob.updateMany.mockResolvedValue({ modifiedCount: 2 });
    axios.get.mockResolvedValue({ data: { jobs: [] } });
    const summary = await ingest.ingestAll();
    expect(summary.expired).toBe(2);
    expect(FeedJob.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({ provider: "posted", expiresAt: expect.anything() }),
      { $set: { active: false } }
    );
  });
});
