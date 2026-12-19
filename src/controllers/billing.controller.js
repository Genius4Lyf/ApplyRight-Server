const crypto = require("crypto");
const User = require("../models/User");
const Transaction = require("../models/Transaction");
const Payment = require("../models/Payment");
const adReward = require("../services/adReward.service");
const admobSsv = require("../services/admobSsv.service");
const flutterwave = require("../services/flutterwave.service");
const subscription = require("../services/subscription.service");
const settingsService = require("../services/settings.service");
const {
  getItem,
  FREE_TASTE_SEC,
  ARIA_CALL_MAX_SESSION_SEC,
  ARIA_CALL_CREDITS_PER_MINUTE,
  ARIA_CALL_CREDITS_PER_BLOCK,
  ARIA_CALL_BILLING_BLOCK_SEC,
  MIN_REVIEW_SEC,
} = require("../config/catalog");
const { isFreeTemplate, isTemplatePromoActive } = require("../config/templates");
const env = require("../config/env");
const logger = require("../utils/logger");
const { clientIp, countryFromIp } = require("../utils/geo");

// @desc    Get current user credit balance
// @route   GET /api/billing/balance
// @access  Private
exports.getBalance = async (req, res) => {
  try {
    const user = await User.findById(req.user.id);
    // `credits` = total SPENDABLE balance (per-tier allowance + wallet) so every
    // client-side credit gate matches what the backend will actually charge
    // (paid users draw from their plan allowance first). walletCredits/planCredits
    // are the breakdown for UIs that need it.
    res.json({
      credits: subscription.availableCredits(user),
      walletCredits: user.credits,
      planCredits: subscription.isPaidActive(user) ? user.subscription?.creditsRemaining || 0 : 0,
      coverLetterFreeRemaining: subscription.isPaidActive(user)
        ? 0
        : Math.max(
            0,
            1 -
              (user.coverLetterFree?.date === new Date().toISOString().slice(0, 10)
                ? user.coverLetterFree.count || 0
                : 0)
          ),
    });
  } catch (error) {
    console.error(error);
    res.status(500).json({ message: "Server Error" });
  }
};

// NOTE: The self-serve `POST /billing/add` (addCredits) and `POST /billing/usage`
// (deductCredits) endpoints were removed — they let any authenticated user mint or
// drain their own credits (no amount validation, no admin gate). Real credit grants
// flow through the AdMob SSV callback and Flutterwave webhook/verify; deductions
// happen server-side via `subscription.spendCredits` inside the AI/PDF controllers.

// @desc    Get transaction history
// @route   GET /api/billing/transactions
// @access  Private
exports.getTransactions = async (req, res) => {
  try {
    const transactions = await Transaction.find({ userId: req.user.id }).sort({ createdAt: -1 });
    res.json(transactions);
  } catch (error) {
    console.error(error);
    res.status(500).json({ message: "Server Error" });
  }
};

// NOTE: The web-only `POST /billing/watch-ad` (watchAd) Monetag link-out reward
// was removed — web no longer has any ads. Native Android still earns ad credits,
// but exclusively through the AdMob Server-Side Verification callback below
// (`admobSsv`), never this endpoint.

// @desc    AdMob Server-Side Verification callback
// @route   GET /api/billing/admob-ssv
// @access  Public (called by Google)
//
// Always returns 200 for business-logic rejections (cooldown, cap, unknown
// user, duplicate transaction) so Google does not retry. 403 only on a
// signature failure — those should never be real Google traffic.
exports.admobSsv = async (req, res) => {
  try {
    const rawQs = (req.originalUrl.split("?")[1] || "").trim();
    logger.info(`AdMob SSV callback received: ip=${req.ip} qs=${rawQs}`);
    const verification = await admobSsv.verifySignature(rawQs);
    if (!verification.valid) {
      logger.warn(`AdMob SSV signature rejected: ${verification.reason} qs=${rawQs}`);
      return res.status(403).send("invalid signature");
    }

    const params = verification.params;
    const userId = params.get("user_id");
    const txId = params.get("transaction_id");
    const adUnit = params.get("ad_unit");

    if (!userId || !txId) {
      logger.warn(`AdMob SSV missing user_id or transaction_id: qs=${rawQs}`);
      return res.status(200).send("ok");
    }

    // Optional ad-unit allowlist
    if (env.ADMOB_REWARDED_UNIT_ID_ALLOWLIST) {
      const allowed = env.ADMOB_REWARDED_UNIT_ID_ALLOWLIST.split(",")
        .map((s) => s.trim())
        .filter(Boolean);
      if (allowed.length > 0 && adUnit && !allowed.includes(adUnit)) {
        logger.warn(`AdMob SSV ad_unit not in allowlist: ${adUnit}`);
        return res.status(200).send("ok");
      }
    }

    // Idempotency: short-circuit if we already recorded this transaction
    const existing = await Transaction.findOne({ externalTxId: txId });
    if (existing) {
      return res.status(200).send("ok");
    }

    const user = await User.findById(userId).catch(() => null);
    if (!user) {
      logger.warn(`AdMob SSV user not found: ${userId}`);
      return res.status(200).send("ok");
    }

    const result = await adReward.awardAdCredits(user, {
      source: "admob",
      amount: env.ADMOB_REWARD_AMOUNT_ANDROID,
      externalTxId: txId,
    });

    if (!result.ok) {
      logger.info(`AdMob SSV rejected ${userId}: ${result.code}`);
    } else {
      logger.info(`AdMob SSV awarded ${result.added} credits to ${userId} (tx=${txId})`);
    }

    return res.status(200).send("ok");
  } catch (error) {
    logger.error(`admobSsv error: ${error.message}\n${error.stack}`);
    // Return 200 to avoid Google retries on transient internal errors
    return res.status(200).send("ok");
  }
};

// @desc    Get Ad Watch Stats
// @route   GET /api/billing/ad-stats
// @access  Private
exports.getWatchStats = async (req, res) => {
  try {
    const today = new Date();
    today.setHours(0, 0, 0, 0);

    const watchCount = await Transaction.countDocuments({
      userId: req.user.id,
      type: "ad_reward",
      createdAt: { $gte: today },
    });

    // Find last watch time for cooldown (Phase 2)
    const lastWatch = await Transaction.findOne({
      userId: req.user.id,
      type: "ad_reward",
      createdAt: { $gte: today },
    }).sort({ createdAt: -1 });

    const user = await User.findById(req.user.id);

    // Remaining per-user ad cooldown (matches the check in awardAdCredits) so the
    // client can block a watch the grant would reject, instead of letting the
    // user watch an ad for nothing.
    const cooldownSeconds = env.ADMOB_COOLDOWN_SECONDS || 60;
    const lastAt = user?.adWatch?.lastAt ? new Date(user.adWatch.lastAt).getTime() : 0;
    const cooldownRemainingMs = lastAt
      ? Math.max(0, cooldownSeconds * 1000 - (Date.now() - lastAt))
      : 0;

    res.json({
      watchCount,
      maxDaily: 999, // Unlimited
      lastWatch: lastWatch ? lastWatch.createdAt : null,
      streak: user.adStreak ? user.adStreak.current : 0,
      cooldownSeconds,
      cooldownRemainingMs,
    });
  } catch (error) {
    console.error(error);
    res.status(500).json({ message: "Server Error" });
  }
};
// @desc    Unlock a template
// @route   POST /api/billing/unlock-template
// @access  Private
exports.unlockTemplate = async (req, res) => {
  // SECURITY: the client sends only the templateId. The price is server-owned
  // (config/templates) — never trust a client-supplied cost.
  const { templateId } = req.body;

  try {
    if (!templateId || typeof templateId !== "string") {
      return res.status(400).json({ message: "templateId is required" });
    }

    const user = await User.findById(req.user.id);
    if (!user) {
      return res.status(404).json({ message: "User not found" });
    }

    // Paid tiers (active subscription, or an admin-granted plan) unlock every
    // template for free — nothing to charge. Expiry-aware: an expired subscriber
    // falls through to the credit path.
    if (subscription.hasPaidAccess(user)) {
      return res.json({
        success: true,
        message: "Included with your plan",
        credits: user.credits,
        unlockedTemplates: user.unlockedTemplates || [],
      });
    }

    // The launch promo makes every template free while it runs. Checked HERE, on the
    // server, and not only in the UI that hides the padlock: the unlock endpoint is
    // reachable directly, and a client-side-only promo would still take 30 credits
    // from anyone whose page was open when it started.
    if (isTemplatePromoActive(await settingsService.getSettings())) {
      return res.json({
        success: true,
        message: "Free during launch",
        credits: user.credits,
        unlockedTemplates: user.unlockedTemplates || [],
      });
    }

    // Free templates never need an unlock.
    if (isFreeTemplate(templateId)) {
      return res.json({
        success: true,
        message: "Free template",
        credits: user.credits,
        unlockedTemplates: user.unlockedTemplates || [],
      });
    }

    // Already unlocked → idempotent success (no double charge).
    if (user.unlockedTemplates && user.unlockedTemplates.includes(templateId)) {
      return res.status(200).json({
        success: true,
        message: "Template already unlocked",
        credits: user.credits,
        unlockedTemplates: user.unlockedTemplates,
      });
    }

    // Atomic, balance-guarded deduction + add-to-set in one update. The
    // `unlockedTemplates: { $ne }` guard ensures a concurrent unlock of the SAME
    // template can't be charged twice (only one update matches + deducts).
    const cost = (await settingsService.getCreditCosts()).TEMPLATE_UNLOCK;
    const result = await User.updateOne(
      { _id: user._id, credits: { $gte: cost }, unlockedTemplates: { $ne: templateId } },
      { $inc: { credits: -cost }, $addToSet: { unlockedTemplates: templateId } }
    );

    if (result.modifiedCount === 0) {
      // Either not enough credits, or a race already unlocked it. Re-read to tell
      // the two apart so we return the right status.
      const fresh = await User.findById(req.user.id).select("credits unlockedTemplates");
      if (fresh?.unlockedTemplates?.includes(templateId)) {
        return res.status(200).json({
          success: true,
          message: "Template already unlocked",
          credits: fresh.credits,
          unlockedTemplates: fresh.unlockedTemplates,
        });
      }
      return res
        .status(400)
        .json({ message: "Insufficient credits", error: "INSUFFICIENT_CREDITS" });
    }

    const updated = await User.findById(req.user.id).select("credits unlockedTemplates");

    await Transaction.create({
      userId: user.id,
      amount: -cost,
      type: "usage",
      description: `Unlocked template: ${templateId}`,
      status: "completed",
    });

    res.json({
      success: true,
      credits: updated.credits,
      unlockedTemplates: updated.unlockedTemplates,
    });
  } catch (error) {
    console.error("Unlock Template Error:", error);
    res.status(500).json({ message: "Server Error" });
  }
};

// ---------------------------------------------------------------------------
// Flutterwave one-time payments (subscription tiers + minute top-ups)
// ---------------------------------------------------------------------------

// Seconds of Aria call someone can pay for right now: bought minutes plus whole 30-second
// blocks of credits.
const callSecondsFor = (user) =>
  Math.max(0, user?.ariaCall?.secondsRemaining || 0) +
  Math.floor(Math.max(0, subscription.availableCredits(user)) / ARIA_CALL_CREDITS_PER_BLOCK) *
    ARIA_CALL_BILLING_BLOCK_SEC;

// Shared helper: build the entitlement snapshot the client UI needs.
const entitlementFor = (user) => {
  const tier = subscription.getEffectiveTier(user);
  const li = user.liveInterview || {};
  const freeTasteRemaining = Math.max(0, FREE_TASTE_SEC - (li.freeTasteUsedSec || 0));
  // Aria CALL minutes — the spoken CV build. A separate balance from the interview above,
  // reported separately so each surface can show the one it actually spends.
  const ac = user.ariaCall || {};
  const dl = subscription.downloadStatus(user);
  // Human-readable plan name for the UI. Only meaningful while the subscription is
  // still active (tier !== "free"); an expired plan falls back to no label so the
  // card reads "Free plan" rather than a stale marketing name.
  const planItem =
    tier !== "free" && user.subscription?.planId ? getItem(user.subscription.planId) : null;
  return {
    tier,
    // Client's EFFECTIVE (expiry-aware) paid status — expired subscribers read
    // "free". The raw stored User.plan field is unchanged in the DB.
    plan: subscription.hasPaidAccess(user) ? "paid" : "free",
    expiresAt: user.subscription?.expiresAt || null,
    planId: user.subscription?.planId || null,
    planLabel: planItem?.label || null,
    minutesRemaining: Math.floor((li.secondsRemaining || 0) / 60),
    secondsRemaining: li.secondsRemaining || 0,
    freeTasteRemainingSec: tier === "free" ? freeTasteRemaining : 0,
    // The Aria-call balance. Purchased minutes only — Aria calls have no free taste.
    // Since voice plan stage 4 a call is paid by bought minutes first, then credits at
    // ARIA_CALL_CREDITS_PER_MINUTE. secondsRemaining/minutesRemaining are what a call can use
    // in all; boughtSecondsRemaining is the minutes part alone.
    ariaCall: {
      minutesRemaining: Math.floor(callSecondsFor(user) / 60),
      secondsRemaining: callSecondsFor(user),
      boughtSecondsRemaining: ac.secondsRemaining || 0,
      creditsPerMinute: ARIA_CALL_CREDITS_PER_MINUTE,
      maxSessionSec: ARIA_CALL_MAX_SESSION_SEC,
    },
    // Credit balances: the resettable per-tier allowance, the persistent wallet,
    // and the combined total the user can actually spend.
    planCredits: tier !== "free" ? user.subscription?.creditsRemaining || 0 : 0,
    walletCredits: user.credits || 0,
    availableCredits: subscription.availableCredits(user),
    // Per-tier cap on a single interview's length — the intro slider's upper bound.
    maxSessionSec: subscription.maxSessionSecForTier(user),
    // Minimum interview length before the AI scorecard ("review") unlocks. The UI
    // uses this to gate the End & review action; below it, ending only exits.
    minReviewSec: MIN_REVIEW_SEC,
    model: subscription.modelForUser(user),
    downloads: {
      unlimited: dl.unlimited,
      passRemaining: dl.passRemaining,
      // Passes in the current run (what the app shows as "2 of 5 used").
      passTotal: dl.passTotal,
      passUsed: dl.passUsed,
      freeAvailable: dl.freeAvailable,
    },
  };
};

// @desc    Start a Flutterwave checkout for a catalog item
// @route   POST /api/billing/checkout
// @access  Private
exports.createCheckout = async (req, res) => {
  try {
    const { planId, currency } = req.body || {};
    const item = getItem(planId);
    if (!item) {
      return res.status(400).json({ message: "Unknown plan", code: "UNKNOWN_PLAN" });
    }
    if (item.retired === true) {
      return res
        .status(400)
        .json({ message: "This plan is no longer available", code: "PLAN_RETIRED" });
    }

    const user = await User.findById(req.user.id);
    if (!user) return res.status(404).json({ message: "User not found" });

    // Currency is a SERVER decision, not a client one — the body's `currency`
    // is only ever honoured, never trusted outright. Otherwise anyone can post
    // NGN and pay ~1/1.8x of the USD price regardless of where they actually are.
    const requestCountry = countryFromIp(clientIp(req));
    // A Nigerian who signed up from Nigeria still gets naira while travelling —
    // that's the whole reason Phase 1 stored signupCountry.
    const isNigerian = requestCountry === "NG" || user.signupCountry === "NG";
    const requestedCurrency = currency === "USD" ? "USD" : "NGN";

    let selectedCurrency;
    if (isNigerian) {
      // A Nigerian may legitimately choose either currency.
      selectedCurrency = requestedCurrency;
    } else if (requestCountry) {
      // Confidently foreign — USD only, the body is ignored entirely.
      selectedCurrency = "USD";
      if (requestedCurrency === "NGN") {
        logger.info(
          `[billing] currency override: userId=${user._id} requestCountry=${requestCountry} signupCountry=${user.signupCountry || "null"} requested=NGN forced=USD`
        );
      }
    } else {
      // Unknown geo — never block a real sale on a failed IP lookup; matches
      // today's behaviour.
      selectedCurrency = requestedCurrency;
    }

    // An item with no dollar price is sold in naira only (the 5-pass bundle, for now).
    // Refuse rather than let Flutterwave build a checkout for an empty USD amount.
    if (selectedCurrency === "USD" && !(Number(item.amountUsd) > 0)) {
      return res.status(400).json({
        message: "This pack can only be paid for in naira.",
        code: "NGN_ONLY",
      });
    }

    // Our reference — also the create-idempotency key on the Payment row.
    const txRef = `AR-${crypto.randomUUID()}`;
    await Payment.create({
      userId: user._id,
      amountNgn: item.amountNgn, // from catalog, never the client
      currency: selectedCurrency,
      countryAtCheckout: requestCountry,
      flwTxRef: txRef,
      status: "pending",
      purpose: item.purpose,
      planId: item.id,
    });

    const redirectUrl = `${env.FRONTEND_URL || ""}/billing/return`;
    const { link } = await flutterwave.buildCheckout({
      user,
      item,
      txRef,
      redirectUrl,
      currency: selectedCurrency,
    });

    return res.status(200).json({ link, txRef });
  } catch (error) {
    if (error.code === "FLW_UNAVAILABLE") {
      return res
        .status(503)
        .json({ message: "Payments are temporarily unavailable.", code: "FLW_UNAVAILABLE" });
    }
    console.error("createCheckout error:", error.message);
    return res.status(500).json({ message: "Failed to start checkout" });
  }
};

// Core verify+grant, shared by the webhook and the redirect fallback. Idempotent.
// Returns { granted, payment } or throws on provider/verify failure.
const settlePayment = async (payment, flwTransactionId) => {
  // Already settled — short-circuit (idempotent).
  if (payment.status === "successful" && payment.grantedAt) {
    return { granted: false, payment };
  }

  const verify = await flutterwave.verifyTransaction(flwTransactionId);

  const item = getItem(payment.planId);
  const expectedAmount = payment.currency === "USD" ? item?.amountUsd : payment.amountNgn;
  const expectedCurrency = payment.currency || "NGN";

  const ok =
    verify.status === "successful" &&
    verify.currency === expectedCurrency &&
    verify.txRef === payment.flwTxRef &&
    Number(verify.amount) >= Number(expectedAmount);

  if (!ok) {
    payment.status = "failed";
    payment.raw = verify.raw || {};
    await payment.save();
    logger.warn(
      `Flutterwave settle rejected txRef=${payment.flwTxRef} status=${verify.status} amount=${verify.amount}`
    );
    return { granted: false, payment };
  }

  payment.flwTransactionId = verify.id;
  payment.status = "successful";
  payment.raw = verify.raw || {};
  await payment.save();

  const granted = await subscription.grantEntitlement(payment);
  return { granted, payment };
};

// @desc    Flutterwave webhook (payment.completed)
// @route   POST /api/billing/flutterwave-webhook
// @access  Public (verified via verif-hash shared secret)
//
// Always 200 on business-logic rejections so Flutterwave stops retrying; 401 only
// on a bad signature. Mirrors the AdMob SSV handler's response discipline.
exports.flutterwaveWebhook = async (req, res) => {
  try {
    const sigHeader = req.headers["verif-hash"] || "";
    const secret = env.FLW_SECRET_HASH || "";
    // Constant-time compare; reject if not configured or mismatched.
    const a = Buffer.from(String(sigHeader));
    const b = Buffer.from(String(secret));
    if (!secret || a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
      logger.warn("Flutterwave webhook: invalid verif-hash");
      return res.status(401).send("invalid signature");
    }

    const data = req.body?.data || {};
    const txRef = data.tx_ref;
    const flwId = data.id;
    if (!txRef || flwId == null) return res.status(200).send("ok");

    const payment = await Payment.findOne({ flwTxRef: txRef });
    if (!payment) return res.status(200).send("ok"); // not ours

    await settlePayment(payment, flwId);
    return res.status(200).send("ok");
  } catch (error) {
    logger.error(`flutterwaveWebhook error: ${error.message}`);
    // 200 to avoid retries on transient internal errors; redirect fallback covers us.
    return res.status(200).send("ok");
  }
};

// @desc    Verify a payment on redirect-return (webhook fallback)
// @route   POST /api/billing/verify
// @access  Private
exports.verifyPaymentRedirect = async (req, res) => {
  try {
    const { txRef, transactionId } = req.body || {};
    if (!txRef) return res.status(400).json({ message: "Missing txRef" });

    const payment = await Payment.findOne({ flwTxRef: txRef });
    if (!payment) return res.status(404).json({ message: "Payment not found" });
    if (String(payment.userId) !== String(req.user.id)) {
      return res.status(401).json({ message: "Not authorized" });
    }

    if (payment.status !== "successful") {
      // transactionId from the redirect query lets us verify even if the webhook
      // hasn't landed yet. Fall back to the stored id if the webhook beat us.
      const flwId = transactionId || payment.flwTransactionId;
      if (flwId != null) await settlePayment(payment, flwId);
    }

    const user = await User.findById(req.user.id);
    return res.status(200).json({
      status: payment.status,
      entitlement: entitlementFor(user),
    });
  } catch (error) {
    if (error.code === "FLW_UNAVAILABLE") {
      return res
        .status(503)
        .json({ message: "Could not verify payment yet.", code: "FLW_UNAVAILABLE" });
    }
    console.error("verifyPaymentRedirect error:", error.message);
    return res.status(500).json({ message: "Failed to verify payment" });
  }
};

// @desc    Current subscription/minute entitlement
// @route   GET /api/billing/entitlement
// @access  Private
exports.getEntitlement = async (req, res) => {
  try {
    const user = await User.findById(req.user.id);
    if (!user) return res.status(404).json({ message: "User not found" });
    return res.status(200).json(entitlementFor(user));
  } catch (error) {
    console.error("getEntitlement error:", error.message);
    return res.status(500).json({ message: "Server Error" });
  }
};
