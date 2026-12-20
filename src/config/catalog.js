// Single source of truth for everything purchasable. The server ALWAYS reads the
// price/grant from here — never from the client — so a tampered checkout request
// can't buy a tier for the wrong amount or grant itself extra minutes.
//
// Marketing tiers map onto the existing User.tier enum (free/plus/pro) so the
// requireTier middleware and TIER_RANK keep working unchanged:
//   Starter Pack (2-week) / Monthly Pro -> "plus" (mini model)
//   Monthly Premium          -> "pro"  (full gpt-realtime-2.1 model)
// The marketing label, minute allowance, model and period live here, decoupled
// from the coarse enum.

// Free tier's one-time live-interview taste (seconds). Lifetime, never resets.
const FREE_TASTE_SEC = 300; // 5 minutes

// Aria calls have NO free taste (owner's decision, 2026-09-17). Talking to Aria on a call is
// paid from the first second; the launch video carries the "what is this" job a taste would
// have. Unlike the interview's FREE_TASTE_SEC above, there is no lifetime allowance to spend.

// Per-call hard cap (seconds) — the Aria-call equivalent of MAX_SESSION_SEC_BY_TIER.
// Flat rather than tier-split: a call is bounded by what it is FOR (one role, one project),
// not by what the caller pays. The balance is what actually limits a session —
// budgetCap = min(cap, balance) — and ARIA_LIVE_MAX_SESSION_SEC backstops both.
const ARIA_CALL_MAX_SESSION_SEC = 600; // 10 minutes

// Aria calls paid in CREDITS (voice plan stage 4, owner's decision 2026-12-19; raised from 8
// to 10 on 2026-12-20 with the cheaper minute packs): 10 credits a minute (~₦67), billed per
// 30 seconds, time on hold free. Minutes someone already bought are used first; credits pay
// for the rest. No free minutes.
const ARIA_CALL_CREDITS_PER_MINUTE = 10;
const ARIA_CALL_BILLING_BLOCK_SEC = 30;
const ARIA_CALL_CREDITS_PER_BLOCK =
  (ARIA_CALL_CREDITS_PER_MINUTE * ARIA_CALL_BILLING_BLOCK_SEC) / 60; // 5

// Minimum interview length (seconds) before the AI scorecard ("review") is run.
// The grading call is the costly part of a session, so we only spend it once the
// candidate has done a substantial interview — this stops "End & review" from
// being tapped repeatedly on near-empty sessions to burn AI credits. Sessions
// shorter than this still have their minutes metered (reconciled), they just don't
// get the expensive score. Shared by the assess gate (server) + the UI gate.
const MIN_REVIEW_SEC = 8 * 60; // 8 minutes

// Per-tier hard cap on a single live interview's length (seconds). Paid users
// pick any length up to this cap (and up to their remaining balance) via the
// intro slider; free is fixed at its taste. REALTIME_MAX_SESSION_SEC remains the
// absolute backstop and is applied on top of these in maxSessionSecForTier.
const MAX_SESSION_SEC_BY_TIER = {
  // 10 min, but inert: budgetCap = min(cap, balance) and a free user's only balance
  // is the 300s taste, so free sessions are bounded to 5 min by the balance, never
  // by this cap. Free users cannot buy minutes — top-ups are paid-only in the credit
  // store and the Practice Pass is retired — so the taste is the whole free offer.
  free: 600,
  plus: 1200, // 20 min — Starter Pack / Level Up
  pro: 1800, // 30 min — Boss Tier gets the longest sessions as a tier perk
};

// model: "mini" -> gpt-realtime-2.1-mini, "full" -> gpt-realtime-2.1 (see subscription.service.modelForUser)
const CATALOG = {
  // RETIRED 2026-12-17: ApplyRight no longer sells weekly/monthly job-seeker plans or the
  // live voice interview they funded. Pay-as-you-go credits and per-CV downloads replace
  // them. The three plans below stay in the catalog (don't delete) so admin/billing can
  // label historical Payment records, and existing holders keep their perks until
  // expiresAt (one-time purchases, no auto-renew). Rejected at checkout.
  weekly_pro: {
    id: "weekly_pro",
    label: "Starter Pack",
    purpose: "subscription",
    amountNgn: 3500,
    amountUsd: 4,
    tier: "plus",
    model: "mini",
    minutes: 20,
    credits: 150, // text-AI/CV/prep allowance; resets each period (no roll-over)
    periodDays: 14, // 2-week window (same price/allowances as the old 1-week plan)
    retired: true, // seeker plans retired 2026-12-17
  },
  monthly_pro: {
    id: "monthly_pro",
    label: "Level Up",
    purpose: "subscription",
    amountNgn: 9500,
    amountUsd: 12,
    tier: "plus",
    model: "mini",
    minutes: 60,
    credits: 500,
    periodDays: 30,
    retired: true, // seeker plans retired 2026-12-17
  },
  monthly_premium: {
    id: "monthly_premium",
    label: "Boss Tier",
    purpose: "subscription",
    amountNgn: 15000,
    amountUsd: 20,
    tier: "pro",
    model: "full",
    // Boss Tier must beat Level Up on minutes — it previously granted fewer (45 vs
    // 50) at a higher price. At ₦80/min (full model) 90 min ≈ ₦7,200 of the ₦15,000,
    // the thinnest margin in the catalog before credits; watch it in admin revenue.
    minutes: 90,
    credits: 1000,
    periodDays: 30,
    retired: true, // seeker plans retired 2026-12-17
  },
  // CV Agent plans — for people who create CVs for clients. Each grants a pool of
  // CV credits (for tailoring) + UNLIMITED downloads (isPaidActive skips the ₦500
  // download charge), and NO live interview minutes (minutes: 0). Map to "plus" so
  // they count as paid. weekly / monthly / yearly cycles. Drives the agent role +
  // earnings dashboard (/agent).
  agent_weekly: {
    id: "agent_weekly",
    label: "Small Wins",
    purpose: "subscription",
    amountNgn: 3500,
    amountUsd: 5,
    tier: "plus",
    model: "mini", // unused — 0 interview minutes
    minutes: 0,
    credits: 250, // reseller CV allowance (no interview minutes)
    periodDays: 7,
  },
  agent_monthly: {
    id: "agent_monthly",
    label: "Big Taker",
    purpose: "subscription",
    amountNgn: 15000,
    amountUsd: 20,
    tier: "plus",
    model: "mini",
    minutes: 0,
    credits: 1500,
    periodDays: 30,
  },
  // RETIRED: a 365-day locked price on a cost base that moves (claude-sonnet-5 intro
  // pricing expires 2026-08-31) isn't safe to keep selling. Left in the catalog —
  // don't delete — because admin.controller.js resolves plan labels from here for
  // historical payment display, and existing subscribers' Payment records reference
  // this id. Rejected at checkout (billing.controller.js createCheckout); existing
  // holders are unaffected since these are one-time expiring purchases, no auto-renew.
  agent_yearly: {
    id: "agent_yearly",
    label: "Odogwu",
    purpose: "subscription",
    amountNgn: 100000,
    amountUsd: 140,
    tier: "plus",
    model: "mini",
    minutes: 0,
    credits: 18000,
    periodDays: 365,
    retired: true,
  },
  // Credit top-up packs — bought when the credit balance runs low. Added to the
  // PERSISTENT wallet (never reset), unlike the per-tier allowance.
  credits_500: {
    id: "credits_500",
    label: "75 Credits",
    purpose: "credit",
    amountNgn: 500,
    amountUsd: 0.75,
    credits: 75,
  },
  credits_1000: {
    id: "credits_1000",
    label: "150 Credits",
    purpose: "credit",
    amountNgn: 1000,
    amountUsd: 1.5,
    credits: 150,
  },
  // RETIRED: at ₦1,000 for 10 min (₦100/min) the Practice Pass undercut every other
  // top-up per minute — including the "best value" 5-hour pack at ₦113/min — and it
  // let a free user reach the scored interview without a plan. The free offer is now
  // exactly the 5-minute taste (practice only, no scorecard); anything beyond that is
  // a subscription. Left in the catalog — don't delete — because admin/billing resolve
  // labels from here for historical Payment records. Rejected at checkout.
  practice_pass: {
    id: "practice_pass",
    label: "Practice Pass",
    purpose: "topup",
    amountNgn: 1000,
    amountUsd: 1.5,
    minutes: 10,
    retired: true,
  },
  // RETIRED: the minute ladder now starts at 10 min because a real interview runs
  // 10/20/30 min — a 5-minute pack can't fund one, and 15 min sat awkwardly between
  // the 10 and 20 rungs. Kept for historical Payment label resolution.
  topup_5: {
    id: "topup_5",
    label: "5 min top-up",
    purpose: "topup",
    amountNgn: 1000,
    amountUsd: 1.5,
    minutes: 5,
    retired: true,
  },
  topup_15: {
    id: "topup_15",
    label: "15 min top-up",
    purpose: "topup",
    amountNgn: 2500,
    amountUsd: 3.5,
    minutes: 15,
    retired: true,
  },
  // Live ladder — mirrors the real interview lengths (10/20/30) then bulk packs.
  // Price per minute descends strictly down the ladder (₦180 → ₦160 → ₦150 → ₦133
  // → ₦125 → ₦113) so "best value" on the largest pack is literally true.
  topup_10: {
    id: "topup_10",
    label: "10 min top-up",
    purpose: "topup",
    amountNgn: 1800,
    amountUsd: 2.5,
    minutes: 10,
    retired: true, // live interview removed 2026-12-17
  },
  topup_20: {
    id: "topup_20",
    label: "20 min top-up",
    purpose: "topup",
    amountNgn: 3200,
    amountUsd: 4.5,
    minutes: 20,
    retired: true, // live interview removed 2026-12-17
  },
  topup_30: {
    id: "topup_30",
    label: "30 min top-up",
    purpose: "topup",
    amountNgn: 4500,
    amountUsd: 6,
    minutes: 30,
    retired: true, // live interview removed 2026-12-17
  },
  topup_60: {
    id: "topup_60",
    label: "1 hr top-up",
    purpose: "topup",
    amountNgn: 8000,
    amountUsd: 10,
    minutes: 60,
    retired: true, // live interview removed 2026-12-17
  },
  topup_120: {
    id: "topup_120",
    label: "2 hr top-up",
    purpose: "topup",
    amountNgn: 15000,
    amountUsd: 19,
    minutes: 120,
    retired: true, // live interview removed 2026-12-17
  },
  topup_300: {
    id: "topup_300",
    label: "5 hr top-up",
    purpose: "topup",
    amountNgn: 34000,
    amountUsd: 42,
    minutes: 300,
    retired: true, // live interview removed 2026-12-17
  },
  // ── Aria call minutes ──
  //
  // A SEPARATE ladder from the interview top-ups above, because they are separate balances
  // bought by different people: minutes spent describing a job you had are not minutes spent
  // rehearsing an interview.
  //
  // 2026-12-20 (owner's decision): priced for the ElevenLabs engine (Scribe STT +
  // gpt-6-luna + flash TTS), about ₦30 a talk-minute, ₦41 when Aria does most of the talking.
  // Ladder ₦60 → ₦55 → ₦50 a minute, strictly descending so "best value" on the last row is
  // literally true; about 49% → 39% margin at ₦30. On the older Realtime engine (~₦50/min)
  // these prices leave almost nothing, so the ElevenLabs engine should be on when they ship.
  //
  // aria_10 (₦1,000) is retired in favour of aria_15; the row stays so old payments still
  // resolve their label and minutes.
  //
  // purpose "aria_topup" is what routes the grant to ariaCall.secondsRemaining instead of
  // liveInterview.secondsRemaining. See subscription.grantEntitlement.
  aria_10: {
    id: "aria_10",
    label: "10 Aria call minutes",
    purpose: "aria_topup",
    amountNgn: 1000,
    amountUsd: 1.5,
    minutes: 10,
    retired: true, // replaced by aria_15 on 2026-12-20
  },
  aria_15: {
    id: "aria_15",
    label: "15 Aria call minutes",
    purpose: "aria_topup",
    amountNgn: 900,
    amountUsd: 1.5,
    minutes: 15,
  },
  aria_30: {
    id: "aria_30",
    label: "30 Aria call minutes",
    purpose: "aria_topup",
    amountNgn: 1650,
    amountUsd: 3.5,
    minutes: 30,
  },
  aria_60: {
    id: "aria_60",
    label: "60 Aria call minutes",
    purpose: "aria_topup",
    amountNgn: 3000,
    amountUsd: 6,
    minutes: 60,
  },
  // One-time clean CV download (after the free first download).
  //
  // ₦200 is the NIGERIAN price only (cut from ₦500 on 2026-12-18, owner's decision). A confidently-foreign buyer is forced onto USD
  // at checkout (createCheckout in billing.controller), so amountUsd is what the rest
  // of the world pays and is deliberately NOT cut alongside it.
  //
  // The cut halves the steer toward an agent subscription: at ₦1,000 an agent plan
  // (unlimited downloads from ₦3,500) paid for itself past ~4 downloads a period, at
  // ₦500 it takes ~7. Watch the reseller mix in admin revenue — if per-download
  // purchases start crowding out agent plans, that trade is why.
  //
  // listPriceNgn is the "was" price the app strikes through beside the real one (owner's
  // decision, 2026-12-19: show ₦500 crossed out next to ₦200). Display only: checkout and
  // the settle check read amountNgn and nothing else.
  download_single: {
    id: "download_single",
    label: "CV Download",
    purpose: "download",
    amountNgn: 200,
    listPriceNgn: 500,
    amountUsd: 1.5,
    downloads: 1,
  },
  // Five download passes in one payment (owner's decision, 2026-12-19): ₦1,000, shown
  // against ₦2,500 struck through. Same purpose and same bucket as the single pass
  // (downloads.passRemaining), so consumeDownload spends either with no special case.
  // Passes never expire, like the single pass.
  //
  // NAIRA ONLY for now: no USD price has been set for the bundle. amountUsd is null on
  // purpose, and createCheckout refuses a USD checkout of an item without one
  // (NGN_ONLY), so a foreign buyer can never be charged an invented dollar amount.
  download_pack_5: {
    id: "download_pack_5",
    label: "5 CV Download Passes",
    purpose: "download",
    amountNgn: 1000,
    listPriceNgn: 2500,
    amountUsd: null,
    downloads: 5,
  },
};

// Estimated all-in OpenAI cost per live minute, in NGN, for the admin
// margin guardrail (audio in/out + transcription + the post-session grading
// call). Calibrated from a real measurement: a 10-min `mini` session = $0.29
// all-in ≈ ₦450 → ~₦45/min, rounded up to ₦50 for FX/talky-user buffer. `full`
// measured ~₦52/min earlier; held at ₦80 for safety. Tune from the OpenAI
// usage dashboard. Keyed by the catalog model field.
const EST_COST_NGN_PER_MIN = {
  mini: 50,
  full: 80,
};

// Estimated text-AI token prices (USD per 1M tokens), OpenAI list prices. Used
// by the admin "AI Spend" view to turn logged tokens (AICallLog) into an
// ESTIMATED NGN cost — NOT an invoice. Keyed by canonical model name.
//
// The two gpt-4o rows stay after the GPT-6 move (OpenAI retires the gpt-4o family on
// 2027-01-14) only so AI Spend can still price the calls logged before it.
const EST_TEXT_COST_USD_PER_MTOK = {
  "gpt-6-luna": { in: 0.1, out: 0.5 },
  "gpt-6.1-terra": { in: 1.0, out: 5.0 },
  "claude-sonnet": { in: 2.0, out: 10.0 },
  "gpt-4o-mini": { in: 0.15, out: 0.6 },
  "gpt-4o": { in: 2.5, out: 10.0 },
};

// ── AI model registry (Aria's chat / tailoring model selection) ──
// modelId → { provider, apiModel, tier, inUsdPer1M, outUsdPer1M, exposed }. Two tiers
// ONLY: LIGHT (budget, the default) and FLAGSHIP (Sonnet-class ceiling — deliberately NO
// Opus and NO heavyweight reasoning models, to keep the cost floor predictable). Prices
// are USD list prices per 1M tokens and live HERE so a change is a one-line edit; the
// admin panel can override this whole map via SystemSettings.models (the same Map-override
// pattern as creditCosts). `exposed` gates whether a model is offered in the picker — the
// server enforces it, never the client.
//
// NOTE: claude-sonnet-5 intro pricing ($2 / $10 per 1M) ends 2026-08-31 → then $3 / $15.
// When that lands, edit the two numbers on the claude-sonnet-5 row below (or override via
// SystemSettings.models) — nothing else depends on the literal.
const DEFAULT_MODELS = Object.freeze({
  // LIGHT — cheap; the default tier. "Unlimited text AI on paid plans" applies to THESE.
  // Only gpt-6-luna is EXPOSED (surfaced as "Standard"); the rest stay in the registry as
  // admin/cost options (exposed:false) so an admin can swap the Standard model without code.
  "deepseek-v4-flash": {
    provider: "deepseek",
    apiModel: "deepseek-chat",
    tier: "light",
    inUsdPer1M: 0.14,
    outUsdPer1M: 0.28,
    exposed: false,
  },
  // GPT-6 Luna replaced gpt-4o-mini as Standard when OpenAI retired the gpt-4o family
  // (2027-01-14). OpenAI's migration guide names Luna as the GPT-4.x replacement, it is
  // cheaper ($0.10/$0.50 against $0.15/$0.60), and it runs with reasoning effort "none"
  // (see openaiSampling in ai.service) so a turn costs and feels like the old model's.
  "gpt-6-luna": {
    provider: "openai",
    apiModel: "gpt-6-luna",
    tier: "light",
    inUsdPer1M: 0.1,
    outUsdPer1M: 0.5,
    exposed: true,
  },
  // ADVANCED — the middle rung, and the only model in it. EXPOSED (surfaced as
  // "Advanced"). Sits between the two for a reason that showed up in real transcripts:
  // on gpt-4o-mini (the Standard model then), a user who pushed back mid-interview ("are you sure you're asking me
  // the right question?") got the same three suggestions back word for word. That is an
  // instruction-following ceiling, not a knowledge one, and it is exactly what the next
  // rung up fixes — without paying Sonnet's ~14x per turn.
  //
  // Priced at roughly 2x gpt-4o-mini to run ($0.25/$2.00 against $0.15/$0.60), so it
  // meters at 2 credits a message against Basic's 1 and Pro's 10. It ALWAYS meters: it
  // is not included in a paid plan, because "unlimited" on a model that costs real money
  // per turn is how an API balance disappears.
  "gpt-5-mini": {
    provider: "openai",
    apiModel: "gpt-5-mini",
    tier: "advanced",
    inUsdPer1M: 0.25,
    outUsdPer1M: 2.0,
    exposed: true,
  },
  "kimi-k2.5": {
    provider: "moonshot",
    apiModel: "kimi-k2.5",
    tier: "light",
    inUsdPer1M: 0.44,
    outUsdPer1M: 2.0,
    exposed: false,
  },
  // FLAGSHIP — Sonnet-class ceiling; ALWAYS meters credits, even on paid plans (an
  // unlimited Sonnet would be a cost blow-out). EXPOSED (surfaced as "Pro"): claude-sonnet-5
  // only. gpt-5, gpt-6.1-terra + gemini-3.5-flash stay in the registry as admin/cost options.
  "gpt-5": {
    provider: "openai",
    apiModel: "gpt-5.6-luna", // GPT-5.6 Luna — id unverified against this OpenAI account
    // (returns 502s live); parked as an admin/cost option, NOT offered, until confirmed.
    tier: "flagship",
    inUsdPer1M: 1.0,
    outUsdPer1M: 6.0,
    exposed: false,
  },
  "gemini-3.5-flash": {
    provider: "gemini",
    apiModel: "gemini-3.5-flash",
    tier: "flagship",
    inUsdPer1M: 1.5,
    outUsdPer1M: 9.0,
    exposed: false,
  },
  // Replaced by claude-sonnet-5-5 on 2026-12-20 (same $2 / $10). Kept, unexposed, so old
  // logs still price; a stored pick of it resolves to 5.5 through LEGACY_MODEL_ALIASES.
  "claude-sonnet-5": {
    provider: "anthropic",
    apiModel: "claude-sonnet-5",
    tier: "flagship",
    inUsdPer1M: 2.0,
    outUsdPer1M: 10.0,
    exposed: false,
  },
  // THE TWO BULLET WRITERS (owner's decision 2026-12-20): "Claude" and "ChatGPT" in the
  // bullets drawer. Sonnet 5.5 prices at the flagship tier (2 credits a bullet); Terra
  // costs half as much to run, so `creditCosts` takes its bullet down to 1 credit.
  // ~5k tokens in / 1.5k out per 6 bullets at ₦1,550/$: Sonnet ₦6.46 a bullet, Terra ₦3.23,
  // both about a 50% margin at ₦6.67 a credit.
  "claude-sonnet-5-5": {
    provider: "anthropic",
    apiModel: "claude-sonnet-5-5",
    tier: "flagship",
    inUsdPer1M: 2.0,
    outUsdPer1M: 10.0,
    exposed: true,
  },
  // Took gpt-4o's place (retired 2027-01-14) as the OpenAI model on this rung, and is the
  // stronger text model for paid seekers + agents (ai.service STRONG_MODEL).
  "gpt-6.1-terra": {
    provider: "openai",
    apiModel: "gpt-6.1-terra",
    tier: "flagship",
    inUsdPer1M: 1.0,
    outUsdPer1M: 5.0,
    exposed: true,
    // Per-model price for an action, over the tier's table (modelSelection.resolveForAction).
    creditCosts: { GENERATE_BULLET: 1 },
  },
});

// ── RETIRED MODEL IDS ──
// OpenAI retires gpt-4o, gpt-4o-mini, gpt-4.1 and gpt-4.1-mini on 2027-01-14. Their ids
// are still out there after the registry moved on: User.aiModelId, DraftCV.studioModelId,
// SystemSettings.models override keys, and a browser that cached its last pick. Each maps
// to the row that replaced it, so a stored pick keeps working (and keeps its tier) instead
// of being treated as an unknown model.
const LEGACY_MODEL_ALIASES = Object.freeze({
  "gpt-4o-mini": "gpt-6-luna",
  "gpt-4o": "gpt-6.1-terra",
  "claude-sonnet-5": "claude-sonnet-5-5",
});
const canonicalModelId = (id) => (typeof id === "string" && LEGACY_MODEL_ALIASES[id]) || id;

// The same retirement, one level down: a raw OpenAI API model name. This is the last line
// of defence in front of the API — it catches an AI_MODEL / AI_MODEL_STRONG env var, or an
// admin row, still pointing at a retired name, which after 2027-01-14 would fail every
// call it touches. Dated snapshots (gpt-4o-2024-08-06) count too. Minis go to Luna, the
// full-size models to Terra.
const RETIRED_OPENAI_MODEL = /^gpt-4(?:o|\.1)(?:-|$)/i;
const replacementForRetiredModel = (apiModel) => {
  const m = String(apiModel || "");
  if (!RETIRED_OPENAI_MODEL.test(m)) return null;
  return /mini/i.test(m) ? "gpt-6-luna" : "gpt-6.1-terra";
};

// The out-of-the-box model. LIGHT, and its provider is OpenAI — the key that is already
// required for all text AI — so the default works with zero new keys, and the missing-key
// fallback (→ DEFAULT_MODEL's provider) is always satisfiable.
const DEFAULT_MODEL = "gpt-6-luna";

// Valid tiers, in ascending cost. Exported so the cost resolver + gating share one list.
//
// THREE TIERS, TWO BILLING BEHAVIOURS. `light` is the only one included in a paid plan;
// everything above it meters on every call. That distinction is what `alwaysMeters` below
// names — before it existed, "always meters" was spelled `tier === "flagship"` in fourteen
// places, which silently meant a new tier would have been free on paid plans everywhere.
const MODEL_TIERS = ["light", "advanced", "flagship"];

// Does a turn on this tier ALWAYS charge credits, plan or no plan?
//
// Light is the plan perk: unlimited on an active paid plan, free inside the daily pool
// otherwise. Anything above it is a deliberate upgrade the user reaches for, and an
// unlimited one would be a cost blow-out — which is the whole reason the tier split
// exists. Unknown tiers fall through to `false`, matching tierOfModel's own safe default.
const alwaysMeters = (tier) => tier === "advanced" || tier === "flagship";

// Resolve a model row from a (possibly admin-overridden) models map, defaulting to the
// DEFAULT_MODEL row for an unknown id so callers always get a usable provider/apiModel.
const modelFrom = (models, id) =>
  (models && models[canonicalModelId(id)]) ||
  (models && models[DEFAULT_MODEL]) ||
  DEFAULT_MODELS[DEFAULT_MODEL];

// The tier of a model id (light|advanced|flagship), defaulting to 'light' for an unknown
// id — the cheaper, safer assumption for cost/gating.
const tierOfModel = (models, id) => {
  const row = models && models[canonicalModelId(id)];
  return row && MODEL_TIERS.includes(row.tier) ? row.tier : "light";
};

// FX used to convert the USD token estimate to NGN. Matches the rate implied by
// the per-minute live calibration above (~₦45/min mini at $0.29/10min ≈ 1550).
const NGN_PER_USD = 1550;

// Pick the token price row for a logged model name. GPT-6 Luna / Terra by name; then, as
// before the GPT-6 move, "mini" models → mini pricing, any other gpt-4o* → full pricing,
// unknown → mini (cheap, so an unlabelled call is never over-estimated).
const priceForModel = (model) => {
  const m = String(model || "").toLowerCase();
  if (m.includes("luna")) return EST_TEXT_COST_USD_PER_MTOK["gpt-6-luna"];
  if (m.includes("terra")) return EST_TEXT_COST_USD_PER_MTOK["gpt-6.1-terra"];
  if (m.includes("claude-sonnet")) return EST_TEXT_COST_USD_PER_MTOK["claude-sonnet"];
  if (m.includes("mini")) return EST_TEXT_COST_USD_PER_MTOK["gpt-4o-mini"];
  if (m.includes("gpt-4o")) return EST_TEXT_COST_USD_PER_MTOK["gpt-4o"];
  return EST_TEXT_COST_USD_PER_MTOK["gpt-4o-mini"];
};

const getItem = (planId) => CATALOG[planId] || null;

module.exports = {
  CATALOG,
  FREE_TASTE_SEC,
  ARIA_CALL_MAX_SESSION_SEC,
  ARIA_CALL_CREDITS_PER_MINUTE,
  ARIA_CALL_BILLING_BLOCK_SEC,
  ARIA_CALL_CREDITS_PER_BLOCK,
  MIN_REVIEW_SEC,
  MAX_SESSION_SEC_BY_TIER,
  EST_COST_NGN_PER_MIN,
  EST_TEXT_COST_USD_PER_MTOK,
  NGN_PER_USD,
  priceForModel,
  getItem,
  // Model registry (Aria chat/tailoring model selection)
  DEFAULT_MODELS,
  DEFAULT_MODEL,
  LEGACY_MODEL_ALIASES,
  canonicalModelId,
  replacementForRetiredModel,
  MODEL_TIERS,
  alwaysMeters,
  modelFrom,
  tierOfModel,
};
