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

const { readSource, htmlToText } = require("../src/services/jobFeed/providers");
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
    DraftCV.findOne.mockReturnValue(chain(draft));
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
      { $set: { draftId: "d1", jobIds: ["j2", "j1"] } },
      { upsert: true }
    );
  });

  it("reuses this week's list when the CV has not changed", async () => {
    DraftCV.findOne.mockReturnValue(chain(draft));
    UserJob.findOne.mockReturnValue(
      lean({ draftId: "d1", jobIds: ["j9"], updatedAt: new Date("2026-12-18T12:00:00Z") })
    );
    const feed = await match.weeklyFeed(userId, { now: new Date("2026-12-19T12:00:00Z") });
    expect(feed.jobIds).toEqual(["j9"]);
    expect(aiService.callModel).not.toHaveBeenCalled();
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
      weekOf: "2026-12-14",
      jobIds: ["64b000000000000000000001"],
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
      fit: { level: "good", met: 1, total: 2 },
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

  it("404s a job id that is not one", async () => {
    const res = await request(app).get("/api/job-feed/nope").set("Authorization", "Bearer t");
    expect(res.status).toBe(404);
  });
});
