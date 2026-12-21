// Aria Live — session minting and minute accounting for the spoken CV build.
//
// The money shape is lifted from interviewPrep.controller's reserve-then-reconcile, because
// it is correct and battle-tested: debit up front under a guarded update so a race loses
// cleanly, record WHICH bucket was debited, and settle against real usage at the end. Two
// things are deliberately different, and both are improvements the interview can't make:
//
//   1. A RESERVATION CANNOT STAY OPEN. The interview's does: if a client never calls
//      assess-interview, its reservation sits there fully debited forever. Here a settle
//      TIMER fires at the cap, and a stale reservation is swept on the next call attempt —
//      which also means a crashed call can never leave someone permanently locked out with
//      "a call is already in progress".
//
//   2. THE CLIENT CAN ONLY EVER REDUCE THE BILL. settleReservation clamps a reported
//      duration to what was reserved, so the worst a bad client achieves is paying full
//      price for a short call.
//
// What we do NOT have, and the interview does not either: a way to stop OUR OpenAI spend if
// a client holds the session past its reservation. The Realtime API hands the browser an
// ephemeral secret and never tells the server the session id, so there is nothing to hang up.
// The secret's short life is the only backstop. The abandoned gpt-live design could do this
// via a sideband, but it cost ~40% more per minute, which mattered more.
const crypto = require("crypto");
const UserModel = require("../models/User");
const Transaction = require("../models/Transaction");
const DraftCV = require("../models/DraftCV");
const {
  ARIA_CALL_MAX_SESSION_SEC,
  ARIA_CALL_BILLING_BLOCK_SEC,
  ARIA_CALL_CREDITS_PER_BLOCK,
} = require("../config/catalog");
const subscription = require("../services/subscription.service");
const { TRANSACTION_TYPES } = require("../config/transactionTypes");
const ariaLive = require("../services/ariaLive.service");
const ariaVoice = require("../services/ariaVoice.service");
const buildCall = require("../services/ariaBuildCall.service");
const SettingsService = require("../services/settings.service");
const aiService = require("../services/ai.service");
const { normalizeCallSettings, PACE_SPEED } = require("../config/ariaCallSettings");

// Which engine runs a NEW call: "realtime" (today's speech-to-speech in the browser) or
// "pipeline" (ElevenLabs speech to text, a light text model, ElevenLabs voice, one turn at a
// time on this server). Admin-switchable; a pipeline with no ElevenLabs key falls back to
// realtime rather than failing the call.
const resolveEngine = async () => {
  let engine = "realtime";
  try {
    engine = String((await SettingsService.get("ariaLive.engine")) || "realtime");
  } catch {
    engine = "realtime";
  }
  // Calls switched off in Admin > Settings: none is offered or started.
  if (engine === "off") return "off";
  if (engine === "pipeline" && ariaVoice.isConfigured()) return "pipeline";
  return "realtime";
};

// Sections that can be built by voice. Education, skills and the summary are short factual
// fields where typing is faster than talking — offering a call there would spend minutes to
// make the user slower.
const VOICE_SECTIONS = new Set(["experience", "project"]);
// The whole-CV call from the section menu (ariaBuildCall.service). Three-part engine only.
const BUILD_SECTION = "cv";

// How long past its reserved length a reservation may linger before we treat it as dead.
// Covers the gap between the browser deciding the call is over and it telling us.
const STALE_GRACE_SEC = 60;

// How long the trade-vocabulary lookup may hold up a call before we start without it. Long
// enough for a warm cache and a quick model, short enough to disappear inside the WebRTC
// handshake that follows — the user is watching a "Connecting…" chip either way.
const TRADE_LOOKUP_MS = 1200;

/**
 * Resolve a promise, or give up on it.
 *
 * Give up, NOT cancel: the work carries on and its result still reaches the cache, so the
 * deadline costs this call its answer and buys it for the next one. Any failure resolves null
 * for the same reason a missing brief does — a less fluent call, never a failed one.
 */
const withDeadline = (promise, ms) =>
  Promise.race([
    Promise.resolve(promise).catch(() => null),
    new Promise((resolve) => setTimeout(() => resolve(null), ms).unref?.()),
  ]);

/**
 * This entry's interview so far, pulled out of the studio transcript.
 *
 * The studio keeps ONE stream for the whole build, so the turns about this role sit in it
 * among target-job talk, section hand-offs and every other entry. `pinrole` is the marker that
 * opens an entry's interview and it carries the sortId, so the conversation about this role is
 * everything after the LAST time it was pinned — which is also the right answer when a role has
 * been opened, left, and come back to.
 *
 * Only real turns survive: the stream is full of UI markers (`focus`, `calltips`, `rolerecord`)
 * that are state, not speech, and a message that failed to send never reached Aria at all.
 *
 * @param {Array}  stream  draft.coachChats.studio
 * @param {string} sortId  the entry being called about
 * @returns {Array<{who: 'user'|'aria', text: string}>}
 */
const entryConversation = (stream, sortId) => {
  if (!Array.isArray(stream) || !sortId) return [];
  let from = -1;
  for (let i = stream.length - 1; i >= 0; i -= 1) {
    const m = stream[i];
    if (m?.who === "pinrole" && m?.sortId === sortId) {
      from = i;
      break;
    }
  }
  if (from < 0) return [];
  return stream
    .slice(from + 1)
    .filter((m) => (m?.who === "user" || m?.who === "aria") && !m?.failed)
    .map((m) => ({ who: m.who, text: String(m.text || "").trim() }))
    .filter((m) => m.text);
};

/**
 * Settle a reservation. Idempotent and safe to call from either the sideband or the client.
 *
 * Guarded on the reservationId so a double-settle writes nothing: whichever call lands
 * second matches no document and returns modifiedCount 0.
 *
 * @param {object} opts
 * @param {string} opts.userId
 * @param {string} opts.reservationId
 * @param {number} opts.usedSec  seconds actually consumed (clamped to the reservation)
 * @returns {Promise<boolean>} whether THIS call was the one that settled it
 */
const settleReservation = async ({ userId, reservationId, usedSec }) => {
  const user = await UserModel.findById(userId).select("ariaCall").lean();
  const ar = user?.ariaCall?.activeReservation;
  if (!ar?.reservationId || ar.reservationId !== reservationId) return false;

  const reservedSec = Math.max(0, Number(ar.reservedSec) || 0);
  // The clamp is the trust boundary: a reported duration can only ever REDUCE what was
  // already debited, never extend it into minutes the user has not got.
  const used = Math.min(Math.max(0, Math.round(Number(usedSec) || 0)), reservedSec);

  // Bought minutes are spent first, then credits in 30-second blocks. A reservation stored
  // before credits paid for calls has no minutesSec: it was all minutes.
  const minutesSec = ar.minutesSec == null ? reservedSec : Math.max(0, Number(ar.minutesSec));
  const creditsReserved = Math.max(0, Number(ar.creditsReserved) || 0);
  const usedMinutes = Math.min(used, minutesSec);
  const minutesRefund = minutesSec - usedMinutes;
  const creditsUsed = Math.min(
    creditsReserved,
    Math.ceil((used - usedMinutes) / ARIA_CALL_BILLING_BLOCK_SEC) * ARIA_CALL_CREDITS_PER_BLOCK
  );
  const creditsRefund = creditsReserved - creditsUsed;

  // Paid minutes are the only minutes bucket. A reservation in any other mode can only be a
  // free-taste call started before the taste was removed; it settles, but nothing is refunded
  // into a balance that no longer exists.
  const inc = {};
  if (minutesRefund > 0 && ar.mode === "paid") inc["ariaCall.secondsRemaining"] = minutesRefund;
  if (creditsRefund > 0) inc.credits = creditsRefund;

  const settled = await UserModel.updateOne(
    { _id: userId, "ariaCall.activeReservation.reservationId": reservationId },
    {
      ...(Object.keys(inc).length ? { $inc: inc } : {}),
      $set: {
        "ariaCall.activeReservation": {
          reservationId: null,
          reservedSec: 0,
          startedAt: null,
          mode: null,
          sessionId: null,
          minutesSec: null,
          creditsReserved: 0,
        },
      },
    }
  );
  if (settled.modifiedCount === 0) return false;

  // Zero-amount usage row, exactly as the interview does: minutes are not credits, so this
  // records that time was spent without touching the credit ledger the admin charts read.
  try {
    await Transaction.create({
      userId,
      amount: 0,
      type: "usage",
      description: `Aria call ${used}s`,
      status: "completed",
    });
    if (creditsRefund > 0) {
      await Transaction.create({
        userId,
        amount: creditsRefund,
        type: TRANSACTION_TYPES.ARIA_CALL,
        description: `Aria call: unused time returned (${creditsUsed} of ${creditsReserved} credits used)`,
        status: "completed",
      });
    }
  } catch (err) {
    console.error("[AriaLive] usage transaction failed", err?.message);
  }
  return true;
};

// Give back credits held for a call that never started. To the wallet, which never expires,
// whichever bucket they came from.
const returnCredits = async (userId, credits) => {
  if (!credits) return;
  try {
    await UserModel.updateOne({ _id: userId }, { $inc: { credits } });
    await Transaction.create({
      userId,
      amount: credits,
      type: TRANSACTION_TYPES.ARIA_CALL,
      description: "Aria call did not start: credits returned",
      status: "completed",
    });
  } catch (err) {
    console.error("[AriaLive] credit return failed", err?.message);
  }
};

const scheduleSettle = ({ userId, reservationId, reservedSec }) => {
  const settleAt = (reservedSec + STALE_GRACE_SEC) * 1000;
  setTimeout(() => {
    ariaVoice.closeSession(reservationId);
    settleReservation({ userId, reservationId, usedSec: reservedSec }).catch((err) =>
      console.error("[AriaLive] timed settle failed", err?.message)
    );
  }, settleAt).unref?.();
};

// @desc    Mint a GPT-Live session for a build call and reserve its minutes
// @route   POST /api/aria-live/session
// @access  Private
exports.createAriaLiveSession = async (req, res) => {
  try {
    const { section, draftId, lang, callSettings, sortId } = req.body || {};
    // Sent by the client with each call, so a change made seconds before pressing the button
    // applies to THIS call without waiting on the profile save. Normalised to the allow-list:
    // nothing unlisted reaches the prompt or OpenAI.
    const settings = normalizeCallSettings(callSettings);
    const isBuild = section === BUILD_SECTION;
    if (!VOICE_SECTIONS.has(section) && !isBuild) {
      return res
        .status(400)
        .json({ message: "Calls are only available for roles and projects.", code: "NO_VOICE" });
    }
    // Checked before anything is reserved. Calls switched off: no call of any kind.
    const current = await resolveEngine();
    if (current === "off") {
      return res.status(403).json({
        message: "Calls with ARIA are switched off right now.",
        code: "CALLS_OFF",
      });
    }
    // A build call needs the three-part engine.
    if (isBuild && current !== "pipeline") {
      return res.status(409).json({
        message: "Building the whole CV on a call isn't available right now.",
        code: "BUILD_CALL_UNAVAILABLE",
      });
    }

    const user = req.user;
    const ac = user.ariaCall || {};
    const engine = isBuild ? "pipeline" : current;

    // An open reservation usually means a call is genuinely live, and minting a second would
    // debit twice for one conversation. But it can also mean a call that CRASHED — the tab
    // closed, the laptop slept, the server restarted and lost its settle timer — and a flat
    // 409 there locks the user out of the feature permanently with no way back.
    //
    // So: sweep it if it is older than it could possibly still be running, then carry on.
    // This is the restart-proof half of settlement; the timer below is the fast half.
    const open = ac.activeReservation;
    if (open?.reservationId) {
      const ageSec = open.startedAt
        ? (Date.now() - new Date(open.startedAt).getTime()) / 1000
        : Infinity;
      const expiredAfter = (Number(open.reservedSec) || 0) + STALE_GRACE_SEC;
      // A call on the ElevenLabs engine runs only through its session in this server's
      // memory. With that gone (the call was ended, or the server restarted on a deploy),
      // it cannot still be live, so it is settled for the time it could have run rather
      // than locking the user out until it would have expired (GENIUS, Dec 20 2026:
      // "ARIA couldn't get the call going" right after a deploy).
      const pipelineGone =
        open.engine === "pipeline" && !ariaVoice.getSession(open.reservationId, user._id);
      if (pipelineGone && ageSec < expiredAfter) {
        await settleReservation({
          userId: user._id,
          reservationId: open.reservationId,
          usedSec: Math.max(0, Math.min(Number(open.reservedSec) || 0, Math.ceil(ageSec))),
        });
      } else if (ageSec < expiredAfter) {
        return res
          .status(409)
          .json({ message: "A call is already in progress.", code: "CALL_IN_PROGRESS" });
      }
      // Charged in full: we never heard how long it ran, and a call we cannot account for
      // must not be free. The clamp in settleReservation makes this the maximum, not a guess.
      if (!pipelineGone || ageSec >= expiredAfter) {
        await settleReservation({
          userId: user._id,
          reservationId: open.reservationId,
          usedSec: open.reservedSec,
        });
      }
    }

    // WHAT PAYS FOR THE CALL (voice plan stage 4, owner's decision 2026-12-19). Minutes
    // they already bought go first; credits pay for the rest at 10 a minute, held in 30-second
    // blocks and returned unused when the call settles. No free minutes, so nothing to spend
    // is the out-of-minutes boundary.
    const minutesAvail = Math.max(0, Number(ac.secondsRemaining) || 0);
    const creditBlocks = Math.floor(
      Math.max(0, subscription.availableCredits(user)) / ARIA_CALL_CREDITS_PER_BLOCK
    );
    const creditSecAvail = creditBlocks * ARIA_CALL_BILLING_BLOCK_SEC;
    if (minutesAvail + creditSecAvail <= 0) {
      return res.status(402).json({
        message: "You need credits or call minutes to call Aria.",
        code: "NO_ARIA_MINUTES",
      });
    }

    const envCap = Number(process.env.ARIA_LIVE_MAX_SESSION_SEC) || ARIA_CALL_MAX_SESSION_SEC;
    let reservedSec = Math.max(
      1,
      Math.min(ARIA_CALL_MAX_SESSION_SEC, envCap, minutesAvail + creditSecAvail)
    );
    const minutesSec = Math.min(minutesAvail, reservedSec);
    let creditsReserved =
      Math.ceil((reservedSec - minutesSec) / ARIA_CALL_BILLING_BLOCK_SEC) *
      ARIA_CALL_CREDITS_PER_BLOCK;
    const reservationId = crypto.randomUUID();
    const startedAt = new Date();

    // Credits first, so a lost race on them shortens the call rather than failing it.
    if (creditsReserved > 0) {
      const charge = await subscription.spendCredits(user, creditsReserved, {
        type: TRANSACTION_TYPES.ARIA_CALL,
        description: "Aria call (held until the call ends)",
      });
      if (!charge.charged) {
        creditsReserved = 0;
        reservedSec = minutesSec;
        if (reservedSec <= 0) {
          return res.status(402).json({
            message: "You need credits or call minutes to call Aria.",
            code: "NO_ARIA_MINUTES",
          });
        }
      }
    }

    const reserveQuery = { _id: user._id, "ariaCall.secondsRemaining": { $gte: minutesSec } };
    const reserveUpdate = {
      $inc: { "ariaCall.secondsRemaining": -minutesSec },
      $set: {
        "ariaCall.activeReservation": {
          reservationId,
          reservedSec,
          startedAt,
          mode: "paid",
          sessionId: null,
          engine,
          minutesSec,
          creditsReserved,
        },
      },
    };

    const reserved = await UserModel.updateOne(reserveQuery, reserveUpdate);
    if (reserved.modifiedCount === 0) {
      if (creditsReserved > 0) await returnCredits(user._id, creditsReserved);
      return res
        .status(402)
        .json({ message: "Could not reserve Aria call minutes.", code: "NO_ARIA_MINUTES" });
    }

    // THE WHOLE-CV CALL. Its instructions are built turn by turn from the live draft
    // (ariaVoiceTurn), so nothing is read here beyond who they are.
    if (isBuild) {
      let careerStage = "";
      try {
        if (draftId) {
          const draft = await DraftCV.findOne({ _id: draftId, userId: user._id })
            .select("careerStage")
            .lean();
          careerStage = String(draft?.careerStage || "");
        }
      } catch (err) {
        console.error("[AriaLive] build call draft lookup failed", err?.message);
      }
      ariaVoice.openSession({
        reservationId,
        userId: user._id,
        instructions: "",
        lang,
        speed: PACE_SPEED[settings.pace],
        ttlSec: reservedSec + STALE_GRACE_SEC,
        build: {
          draftId: draftId ? String(draftId) : "",
          firstName: String(user.firstName || "").trim(),
          careerStage,
          settings,
        },
      });
      scheduleSettle({ userId: user._id, reservationId, reservedSec });
      return res.json({ engine: "pipeline", reservationId, reservedSec, mode: "paid" });
    }

    // Everything the call's prompt needs, read from what is ALREADY on the draft.
    //
    // Deliberately no resolveDraftBrief here: that can trigger an AI rebuild, and this is the
    // path a user waits on with their finger on a call button. targetJob.brief is persisted
    // and hash-cached by the capture step, so it is already there whenever there is a target
    // job at all — and when there isn't, the requirement block simply doesn't render.
    let entryTitle = "";
    let entryCompany = "";
    let entryType = "";
    let careerStage = "";
    let brief = null;
    let priorTurns = [];
    let noJd = null;
    let cvSummary = "";
    try {
      if (draftId) {
        const draft = await DraftCV.findOne({ _id: draftId, userId: user._id })
          .select(
            "experience projects education skills professionalSummary careerStage targetJob coachChats"
          )
          .lean();
        const list = section === "project" ? draft?.projects : draft?.experience;
        // BY sortId when the client says which entry, and only then by "the last one".
        // The fallback is right for a build, where the open entry is always the newest — but
        // wrong the moment someone reopens an earlier role to add to it, which is exactly the
        // case this call is about to be given a memory of.
        const entry =
          (sortId && (list || []).find((e) => e?._sortId === sortId)) ||
          (Array.isArray(list) ? list[list.length - 1] : null);
        entryTitle = String(entry?.title || entry?.name || "").slice(0, 80);
        entryCompany = String(entry?.company || "").slice(0, 80);
        entryType = String(entry?.entryType || "");
        careerStage = String(draft?.careerStage || "");
        brief = draft?.targetJob?.brief || null;
        priorTurns = entryConversation(draft?.coachChats?.studio, entry?._sortId);
        // The whole document, bounded — the same read-only digest the typed interviewer gets.
        // Pure string work, no model call, so it costs the call nothing.
        cvSummary = aiService.cvDigest(draft, draft?.targetJob?.title || "");

        // The title-inferred trade vocabulary — the no-JD counterpart of the brief.
        //
        // Most people building a CV here have no job posting, so this is the COMMON path, and
        // without it the call has a job title and nothing else: generic questions in generic
        // language, which is exactly what a model produces when it has no vocabulary.
        //
        // FROM THIS ENTRY'S OWN TITLE, and nothing else. The draft also carries a cached
        // keyword set (targetJob.noJd), but that one describes the DRAFT — the target job if
        // there is one, otherwise whatever the FIRST experience entry happens to be. Feeding it
        // to an interview about the third entry would put one role's vocabulary into another
        // role's questions, which is the exact bug tests/coachPromptRegister.test.js exists to
        // prevent, arriving as data instead of as prose. Per-entry is the only correct grain.
        //
        // inferRoleKeywords is extraction-cached by title across all users, so asking per entry
        // costs nothing extra on a title anyone has used in the last month — and it is raced
        // against a deadline regardless, because this runs between the tap on the call button
        // and the session being minted, and this feature has been called sluggish once already.
        if (entryTitle && !brief?.mustHaves?.length) {
          const inferred = await withDeadline(
            aiService.inferRoleKeywords(entryTitle, {
              userId: String(user._id),
              operation: "ariaLiveTradeVocabulary",
            }),
            TRADE_LOOKUP_MS
          );
          if (inferred?.keywords?.length) {
            noJd = { roleFamily: entryTitle, keywords: inferred.keywords };
          }
        }
      }
    } catch (err) {
      console.error("[AriaLive] draft lookup failed", err?.message);
    }

    const instructions = ariaLive.buildAriaLiveInstructions({
      section,
      entryTitle,
      entryCompany,
      entryType,
      careerStage,
      brief,
      lang,
      depth: settings.depth,
      style: settings.style,
      priorTurns,
      noJd,
      cvSummary,
    });

    // THE CHEAPER ENGINE. Nothing to mint: the call runs turn by turn through
    // POST /aria-live/turn, against the instructions held here for the reservation's life.
    if (engine === "pipeline") {
      ariaVoice.openSession({
        reservationId,
        userId: user._id,
        instructions,
        lang,
        speed: PACE_SPEED[settings.pace],
        ttlSec: reservedSec + STALE_GRACE_SEC,
      });
      scheduleSettle({ userId: user._id, reservationId, reservedSec });
      return res.json({ engine: "pipeline", reservationId, reservedSec, mode: "paid" });
    }

    let session = null;
    try {
      session = await ariaLive.mintAriaLiveSession({
        instructions,
        maxSessionSec: reservedSec,
        voice: settings.voice,
        pace: settings.pace,
      });
    } catch (err) {
      // Refund the whole reservation: the call never started, so none of it was used.
      if (creditsReserved > 0) await returnCredits(user._id, creditsReserved);
      await UserModel.updateOne(
        { _id: user._id, "ariaCall.activeReservation.reservationId": reservationId },
        {
          $inc: { "ariaCall.secondsRemaining": minutesSec },
          $set: {
            "ariaCall.activeReservation": {
              reservationId: null,
              reservedSec: 0,
              startedAt: null,
              mode: null,
              sessionId: null,
            },
          },
        }
      );
      const unavailable = err?.code === "ARIA_LIVE_UNAVAILABLE";
      console.error("[AriaLive] mint failed", err?.response?.data || err?.message);
      return res.status(unavailable ? 503 : 502).json({
        message: unavailable
          ? "Aria calls are not available right now."
          : "Could not start the call. You have not been charged.",
        code: unavailable ? "ARIA_LIVE_UNAVAILABLE" : "ARIA_LIVE_FAILED",
      });
    }

    // THE SETTLE TIMER. The client normally settles when it hangs up; this is what happens
    // when it doesn't — a closed tab, a dead battery, a lost connection. Charging the full
    // reservation is correct rather than harsh: we genuinely do not know how long the call
    // ran, and settleReservation's clamp means this is the ceiling the user already paid.
    //
    // In-process, so a server restart loses it — which is exactly what the stale sweep above
    // is for. The two together cover both failure shapes.
    scheduleSettle({ userId: user._id, reservationId, reservedSec });

    return res.json({
      engine: "realtime",
      clientSecret: session.clientSecret,
      expiresAt: session.expiresAt,
      reservationId,
      reservedSec,
      mode: "paid",
      model: session.model,
      voice: session.voice,
    });
  } catch (error) {
    console.error("[AriaLive] createAriaLiveSession error", error);
    return res.status(500).json({ message: "Could not start the call." });
  }
};

// @desc    Settle a finished call immediately (the sideband would do it anyway)
// @route   POST /api/aria-live/end
// @access  Private
exports.endAriaLiveSession = async (req, res) => {
  try {
    const { reservationId, durationSec } = req.body || {};
    if (!reservationId) {
      return res.status(400).json({ message: "reservationId is required." });
    }
    ariaVoice.closeSession(reservationId);
    const settled = await settleReservation({
      userId: req.user._id,
      reservationId,
      usedSec: durationSec,
    });
    // Not an error when it returns false: the sideband very likely got there first, which
    // is the system working. The client only needs the fresh balance either way.
    const fresh = await UserModel.findById(req.user._id).select("ariaCall").lean();
    return res.json({
      settled,
      secondsRemaining: fresh?.ariaCall?.secondsRemaining || 0,
    });
  } catch (error) {
    console.error("[AriaLive] endAriaLiveSession error", error);
    return res.status(500).json({ message: "Could not end the call cleanly." });
  }
};

// ── The whole-CV call, turn by turn ──
//
// Which instructions this turn runs on: the door (no entry open) or the entry the app says
// is open. Both are rebuilt from the live draft every turn, so whatever was saved a moment
// ago is what ARIA sees.
const buildTurnPrompt = async ({ session, focus, userId }) => {
  const b = session.build;
  let draft = null;
  if (b.draftId) {
    try {
      draft = await DraftCV.findOne({ _id: b.draftId, userId })
        .select(
          "experience projects education certifications skills professionalSummary careerStage targetJob"
        )
        .lean();
    } catch (err) {
      console.error("[AriaVoice] build draft read failed", err?.message);
    }
  }
  const careerStage = String(draft?.careerStage || b.careerStage || "");
  const list =
    focus?.section === "project"
      ? draft?.projects
      : focus?.section === "experience"
        ? draft?.experience
        : null;
  const entry = focus?.sortId ? (list || []).find((e) => e?._sortId === focus.sortId) : null;

  if (entry) {
    const entryTitle = String(entry.title || entry.name || "").slice(0, 80);
    const brief = draft?.targetJob?.brief || null;
    // The trade vocabulary, looked up once per entry and kept for the call.
    b.noJd = b.noJd || {};
    if (entryTitle && !brief?.mustHaves?.length && !(focus.sortId in b.noJd)) {
      const inferred = await withDeadline(
        aiService.inferRoleKeywords(entryTitle, {
          userId: String(userId),
          operation: "ariaLiveTradeVocabulary",
        }),
        TRADE_LOOKUP_MS
      );
      b.noJd[focus.sortId] = inferred?.keywords?.length
        ? { roleFamily: entryTitle, keywords: inferred.keywords }
        : null;
    }
    const instructions = ariaLive.buildAriaLiveInstructions({
      section: focus.section,
      entryTitle,
      entryCompany: String(entry.company || "").slice(0, 80),
      entryType: String(entry.entryType || ""),
      careerStage,
      brief,
      lang: session.lang,
      depth: b.settings?.depth,
      style: b.settings?.style,
      noJd: b.noJd[focus.sortId] || null,
      cvSummary: aiService.cvDigest(draft, draft?.targetJob?.title || ""),
    });
    return {
      instructions: `${instructions}${buildCall.ENTRY_IN_BUILD_BLOCK}`,
      onEntry: true,
    };
  }

  return {
    instructions: buildCall.buildDoorInstructions({
      firstName: b.firstName,
      lang: session.lang,
      style: b.settings?.style,
      careerStage,
      status: buildCall.sectionStatus(draft || {}),
      greeted: session.greeted,
    }),
    onEntry: false,
  };
};

const LOOKUP_MISS = {
  en: "Sorry, I lost track of that. Could you remind me?",
  fr: "Pardon, je n'ai plus ce détail en tête. Vous pouvez me le rappeler ?",
};

// @desc    One turn of a call on the cheaper engine
// @route   POST /api/aria-live/turn   (multipart: audio?, reservationId, greet?, notes?)
// @access  Private
//
// Three shapes, one endpoint:
//   greet  — the call has just connected: ARIA opens. No audio.
//   audio  — the user's recorded clip: transcribed, then ARIA answers.
//   notes only (no audio, no greet) — ARIA speaks because the app asked her to, e.g. reading
//            the bullets aloud while the call is on hold.
// Returns her words, whether she has finished the interview, and her voice as base64 mp3.
// The user's words are returned too, for the transcript the bullets are written from; the
// call screen does not show them.
exports.ariaVoiceTurn = async (req, res) => {
  try {
    const { reservationId } = req.body || {};
    const greet = String(req.body?.greet || "") === "true";
    let notes = [];
    try {
      notes = req.body?.notes ? JSON.parse(req.body.notes) : [];
    } catch {
      notes = [];
    }
    notes = (Array.isArray(notes) ? notes : [notes]).map((n) => String(n || "")).slice(0, 4);
    // The build call: which entry the app has open (none at the door), and whether the part
    // just worked on was finished (saved bullets, a saved school), so the next part starts
    // fresh.
    let focus = null;
    try {
      const f = req.body?.focus ? JSON.parse(req.body.focus) : null;
      if (f && (f.section === "experience" || f.section === "project") && f.sortId) {
        focus = { section: f.section, sortId: String(f.sortId).slice(0, 80) };
      }
    } catch {
      focus = null;
    }
    const reset = String(req.body?.reset || "") === "true";

    if (!reservationId) return res.status(400).json({ message: "reservationId is required." });
    const active = req.user?.ariaCall?.activeReservation;
    if (!active?.reservationId || active.reservationId !== reservationId) {
      return res.status(410).json({ message: "This call has ended.", code: "CALL_ENDED" });
    }
    const session = ariaVoice.getSession(reservationId, req.user._id);
    if (!session) {
      return res.status(410).json({ message: "This call has ended.", code: "CALL_ENDED" });
    }

    if (reset && session.build) session.segmentStart = session.turns.length;

    let userText = "";
    if (req.file?.buffer?.length) {
      try {
        userText = await ariaVoice.transcribe({
          buffer: req.file.buffer,
          mimeType: req.file.mimetype,
          lang: session.lang,
        });
      } catch (err) {
        if (err?.code === "CLIP_TOO_LARGE") throw err;
        // Her hearing, not her answer, failed: the call screen says so, so the caller isn't
        // left talking into nothing (GENIUS, Dec 20 2026: "I don't think my response is
        // going through"). A 401 here usually means the key can't use speech to text.
        console.error("[AriaVoice] speech to text failed", err?.status, err?.message);
        return res.status(502).json({
          message: "ARIA couldn't hear that. Please try again.",
          code: "HEARING_FAILED",
          sttStatus: err?.status || null,
        });
      }
      // Silence, a cough or a tap: nothing to answer, nothing charged beyond the clip.
      if (!userText) {
        return res.json({ userText: "", ariaText: "", finish: false, audio: null, heard: false });
      }
      session.turns.push({ who: "user", text: userText });
    } else if (!greet && !notes.length) {
      return res.status(400).json({ message: "Nothing to answer." });
    }

    const readingAloud = !req.file && !greet;
    const meta = {
      userId: String(req.user._id),
      lang: session.lang,
      operation: readingAloud ? "ariaVoiceRead" : "ariaVoiceTurn",
    };

    // A call about one entry: the same instructions every turn, and every turn sent.
    let line;
    let action = null;
    let onEntry = false;
    if (!session.build) {
      line = await ariaVoice.nextLine({
        instructions: session.instructions,
        turns: session.turns,
        notes,
        maxTokens: readingAloud ? 700 : 260,
        meta,
      });
      if (line.say) session.turns.push({ who: "aria", text: line.say });
    } else {
      const prompt = await buildTurnPrompt({ session, focus, userId: req.user._id });
      onEntry = prompt.onEntry;
      const window = session.turns.slice(session.segmentStart);
      const ask = (extraNotes = []) =>
        ariaVoice.nextLine({
          instructions: prompt.instructions,
          turns: window,
          notes: [...notes, ...extraNotes],
          maxTokens: readingAloud ? 700 : 320,
          meta: { ...meta, operation: readingAloud ? "ariaVoiceRead" : "ariaBuildCallTurn" },
          block: buildCall.PIPELINE_BUILD_BLOCK,
        });
      line = await ask();
      // "Hold on, let me check": she asked to look back through the whole call.
      if (line.lookup && !readingAloud) {
        const found = buildCall.searchTranscript(session.turns, line.lookup);
        line = await ask([
          found.length
            ? `You looked back through this call for "${line.lookup}". The matching lines:\n${found.join("\n")}\nAnswer now; do not look up again.`
            : `You looked back through this call for "${line.lookup}" and nothing matched. Ask them, briefly. Do not look up again.`,
        ]);
        if (!line.say) line.say = LOOKUP_MISS[session.lang] || LOOKUP_MISS.en;
      }
      if (!readingAloud) action = buildCall.sanitizeAction(line.action);
      if (line.say) session.turns.push({ who: "aria", text: line.say });
      session.greeted = true;
      // A job or project has just been opened: from here only its own part is sent, starting
      // with her question about what they did there.
      if (
        action?.type === "start_entry" &&
        (action.section === "experience" || action.section === "project")
      ) {
        session.segmentStart = Math.max(0, session.turns.length - (line.say ? 1 : 0));
      }
    }

    let audio = null;
    try {
      const mp3 = await ariaVoice.synthesize({ text: line.say, speed: session.speed });
      audio = mp3 ? mp3.toString("base64") : null;
    } catch (err) {
      // Her words still go back: the call screen shows them, and a voice that fails once
      // should not end a paid call.
      console.error("[AriaVoice] speech failed", err?.message);
    }

    return res.json({
      userText,
      ariaText: line.say,
      // Her words came back but her voice didn't, so the call screen can say so instead of
      // sitting in silence.
      ...(line.say && !audio ? { voiceFailed: true } : {}),
      finish: !!line.finish && !readingAloud,
      // The build call only. `bullets` means the entry's interview is done and the call goes
      // on hold; it only counts while an entry is open.
      ...(session.build
        ? { action, bullets: !!line.bullets && onEntry && !readingAloud && !line.finish }
        : {}),
      audio,
      audioType: "audio/mpeg",
    });
  } catch (error) {
    if (error?.code === "CLIP_TOO_LARGE") {
      return res.status(413).json({ message: "That answer was too long to send in one go." });
    }
    if (error?.code === "ARIA_VOICE_UNAVAILABLE") {
      return res.status(503).json({ message: "ARIA's voice is not available right now." });
    }
    console.error("[AriaVoice] turn failed", error?.message);
    return res.status(502).json({ message: "ARIA didn't catch that. Please try again." });
  }
};

// @desc    Which engine new calls use, and whether the whole-CV call is on
// @route   GET /api/aria-live/engine
// @access  Private
exports.getAriaLiveEngine = async (req, res) => {
  const engine = await resolveEngine();
  // `calls`: whether calls are on at all, so the app can hide call minutes and call packs.
  return res.json({ engine, buildCall: engine === "pipeline", calls: engine !== "off" });
};

exports.settleReservation = settleReservation;
exports.resolveEngine = resolveEngine;
exports.VOICE_SECTIONS = VOICE_SECTIONS;
