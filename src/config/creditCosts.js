// Single source of truth for per-action credit costs.
//
// These are the REAL, currently-charged values (previously hardcoded and
// scattered across analysis/ai/interviewPrep/resume/billing controllers). The
// admin panel can override any of them via SystemSettings.creditCosts, but that
// override map starts EMPTY — so with no admin edits, settings.getCreditCosts()
// returns exactly these numbers and every action charges what it always has.

//
// Keys are the canonical backend names. The frontend mirror (lib/credits.js)
// uses FIT_ANALYSIS for what is ANALYSIS here; that one rename is handled in the
// frontend hydrate step, NOT by aliasing here (aliases risk silent divergence).
const DEFAULT_CREDIT_COSTS = Object.freeze({
  ANALYSIS: 10,
  GENERATE_CV: 10,
  GENERATE_COVER_LETTER: 5,
  GENERATE_INTERVIEW: 10,
  GENERATE_INTERVIEW_MORE: 5,
  GENERATE_STORIES: 5,
  GENERATE_ESSENTIAL: 2,
  GENERATE_DRESS_GUIDE: 2,
  GENERATE_BUNDLE: 18,
  CREATE_FROM_UPLOAD: 15,
  GENERATE_SKILLS: 10,
  GENERATE_JD_KEYWORDS: 5,
  GRADE_ANSWER: 1,
  GRADE_STORY: 1,
  FOLLOWUP: 1,
  // Rewrite a professional summary into a tighter, shorter version.
  TIGHTEN_SUMMARY: 1,
  // Coach: AI-rewrite the weak bullets of one role/project (paid tiers draw from allowance).
  REWRITE_ROLE: 1,
  // Coach: AI-generate bullets from a described role/project. The count picker
  // charges count × this (paid tiers draw from allowance). Admin-overridable.
  GENERATE_BULLET: 1,
  // Coach: AI-generate ONE career-stage-aware, JD-tailored professional summary.
  // EACH re-roll charges again (paid tiers draw from allowance). Admin-overridable.
  GENERATE_SUMMARY: 3,
  // Aria generates a typical role profile from just a job title (Aria Studio job capture).
  // Server-pinned to the Standard (light) model, so this light price is the only price it
  // charges: free-tier pays it; paid plans draw their light allowance (free).
  DRAFT_JD: 1,
  // Aria suggests up to 3 project ideas grounded in the user's own CV (Aria Studio).
  // Server-pinned to the Standard (light) model, so this light price is the only price it
  // charges: free-tier pays it; paid plans draw their light allowance (free). Idea
  // brainstorming doesn't need a flagship — the value is the FREE focused interview that
  // follows the pick.
  PROJECT_IDEAS: 1,
  // Aria free-form coach chat. 10 messages/day free per user, then this per message.
  ARIA_CHAT_MESSAGE: 1,
  // Defined for the planned premium gate but NOT enforced today — Interview Mode
  // is free during testing. Kept here so the key is admin-visible/adjustable.
  INTERVIEW_MODE: 5,
  // Uniform premium CV-template unlock price (paid tiers unlock all for free).
  TEMPLATE_UNLOCK: 30,
  // Fork a finished Aria Studio session — CV, conversation and all — so the original
  // can be left alone.
  //
  // FREE (product decision, 2026-09-09). No AI runs: this is a document copy, so there is
  // no cost to recover. The 20cr price it carried was not cost recovery either — it was
  // priced above GENERATE_CV (10cr) so that forking could never be a cheaper shortcut to
  // a second full CV than generating one, and it doubled as a brake against spam.
  //
  // What replaces each of those:
  //   the SHORTCUT worry — a fork is the same document. Aiming it at a different job
  //   still costs whatever the tailoring and re-generation cost, which is where the
  //   model actually runs.
  //   the BRAKE — the idempotency window in studio.controller absorbs double-clicks, and
  //   duplication is gated on a COMPLETE CV, so there is nothing to spam until someone
  //   has finished one.
  //
  // Kept as a configured cost rather than deleted, so it can be turned back on from the
  // admin panel without a deploy if forking ever is abused. The controller skips the
  // balance check and the charge entirely while it is 0 — a 0-credit Transaction row
  // would be a line in the user's ledger saying nothing happened.
  DUPLICATE_CV: 0,
});

// ADVANCED-tier credit costs — the middle rung, same sparse-delta shape as FLAGSHIP below.
//
// Priced from what the model actually costs to run, not from a round number: gpt-5-mini is
// about 2x gpt-4o-mini per turn ($0.25/$2.00 per 1M against $0.15/$0.60), where Sonnet is
// about 14x. (Measured when gpt-4o-mini was Standard; GPT-6 Luna, which replaced it, is
// cheaper again at $0.10/$0.50, so these gaps only widened in the margin's favour.) So every entry here sits strictly between its light and flagship price,
// except the two where flagship is already only 2 and there is no room in between.
//
// It ALWAYS meters — see `alwaysMeters` in the catalog. That is the point of the tier: a
// model with a real per-turn cost cannot be inside "unlimited text AI on paid plans"
// without the API balance paying for it.
const DEFAULT_ADVANCED_CREDIT_COSTS = Object.freeze({
  ARIA_CHAT_MESSAGE: 2, // chat: 1 → 2 → 10
  ANALYSIS: 12, // scan / fit-analysis: 10 → 12 → 15
  GENERATE_BULLET: 2, // per-bullet: 1 → 2 → 2 (flagship is already 2)
  REWRITE_ROLE: 2, // whole-role rewrite: 1 → 2 → 2, mirroring GENERATE_BULLET
  GENERATE_SUMMARY: 4, // summary: 3 → 4 → 5
  GENERATE_SKILLS: 12, // skills: 10 → 12 → 15
  GENERATE_COVER_LETTER: 7, // cover letter: 5 → 7 → 10
  // DRAFT_JD, PROJECT_IDEAS and DUPLICATE_CV are omitted for exactly the reasons given
  // under the flagship map below — the first two are server-pinned to the Standard model
  // and can never resolve to this tier, and the third runs no model at all.
});

// FLAGSHIP-tier credit costs. A model-tier can charge a DIFFERENT credit cost per action:
// the flagship (Sonnet-class) models cost more to run, so their actions cost more credits.
// This is a sparse DELTA map — only the actions that differ from LIGHT are listed; every
// other action inherits the LIGHT (default) cost — e.g. flagship GENERATE_CV falls
// through to the light cost. Admin-overridable via SystemSettings.
// flagshipCreditCosts, mirroring the light-tier override map. LIGHT === today's costs.
const DEFAULT_FLAGSHIP_CREDIT_COSTS = Object.freeze({
  // Deliberately conservative pending real usage data from AICallLog — revisit once
  // we have actual flagship build-with token counts to price against.
  ARIA_CHAT_MESSAGE: 10, // chat: 1 → 10
  ANALYSIS: 15, // scan / fit-analysis: 10 → 15
  GENERATE_BULLET: 2, // per-bullet: 1 → 2
  REWRITE_ROLE: 2, // whole-role rewrite: 1 → 2 on flagship, mirroring GENERATE_BULLET
  GENERATE_SUMMARY: 5, // summary: 3 → 5
  GENERATE_SKILLS: 15, // skills: 10 → 15
  GENERATE_COVER_LETTER: 10, // cover letter: 5 → 10
  // NOTE: DRAFT_JD has NO flagship delta on purpose — the JD draft is server-pinned to
  // the Standard (light) model (studio.controller.draftJd), so it can never resolve to a
  // flagship price. It always charges the light DRAFT_JD cost (1).
  //
  // NOTE: PROJECT_IDEAS has NO flagship delta on purpose either, for exactly the same
  // reason — project-idea brainstorming is server-pinned to the Standard (light) model
  // (studio.controller.projectIdeas), so it can never resolve to a flagship price. It
  // always charges the light PROJECT_IDEAS cost (1). Its omission from this sparse map
  // is deliberate, not an oversight.
  //
  // NOTE: DUPLICATE_CV has NO flagship delta because it runs NO model at all — it is a
  // document copy. There is no tier for it to resolve to and no token cost to price
  // against, so the one light price is the only price.
});

// Return a shallow copy of the defaults (never hand out the frozen original for
// callers that might merge onto it).
const getDefaults = () => ({ ...DEFAULT_CREDIT_COSTS });

module.exports = {
  DEFAULT_CREDIT_COSTS,
  DEFAULT_ADVANCED_CREDIT_COSTS,
  DEFAULT_FLAGSHIP_CREDIT_COSTS,
  getDefaults,
};
