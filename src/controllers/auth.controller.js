const jwt = require("jsonwebtoken");
const bcrypt = require("bcryptjs");
const crypto = require("crypto");
const User = require("../models/User");
const Transaction = require("../models/Transaction");
const EmailVerification = require("../models/EmailVerification");
const { bypassesMaintenance } = require("../utils/maintenanceBypass");
const { TRANSACTION_TYPES } = require("../config/transactionTypes");
const SettingsService = require("../services/settings.service");
const subscription = require("../services/subscription.service");
const { sendPasswordResetOTP, sendVerificationCode } = require("../utils/email.service");
const { validateRegistrationEmail } = require("../utils/emailValidation");
const { clientIp, countryFromIp, currencyForCountry } = require("../utils/geo");

const generateReferralCode = () => {
  // Basic code generation: Random 8 char alphanumeric
  return Math.random().toString(36).substring(2, 10).toUpperCase();
};

const generateToken = (id) => {
  // 7d (was 30d) shrinks the replay window for a stolen token. There's no
  // refresh-token flow yet, so going shorter would force frequent re-logins;
  // proper fix is short-lived access + refresh rotation (tracked for later).
  return jwt.sign({ id }, process.env.JWT_SECRET, {
    expiresIn: "7d",
  });
};

// How long a freshly issued code is good for, and how long a VERIFIED record then
// survives so the person has time to finish the rest of the form. Without the second
// window the record could be swept by the TTL between entering the code and pressing
// "create account", failing someone who did everything right.
const CODE_TTL_MS = 10 * 60 * 1000;
const VERIFIED_TTL_MS = 30 * 60 * 1000;
// A six-digit code is one-in-a-million per guess, which is only strong if guessing is
// expensive. This is what makes it expensive.
const MAX_CODE_ATTEMPTS = 5;

const sixDigitCode = () => Math.floor(100000 + Math.random() * 900000).toString();

// @desc    Send a signup verification code to an email address.
// @route   POST /api/auth/request-verification
// @access  Public
const requestEmailVerification = async (req, res) => {
  try {
    const email = String(req.body.email || "")
      .toLowerCase()
      .trim();

    // Same gate register uses, applied one step earlier — no point mailing a code to an
    // address that register would reject anyway.
    const emailCheck = validateRegistrationEmail(email);
    if (!emailCheck.ok) {
      return res.status(400).json({ message: emailCheck.message });
    }

    // Deliberately explicit rather than a vague success. Signup has to tell you the
    // address is taken or you cannot proceed, and /register already answers the same
    // question — hiding it here would buy no privacy while making the form unusable.
    const existing = await User.findOne({ email }).select("_id");
    if (existing) {
      return res.status(400).json({
        message: "That email already has an account. Try signing in instead.",
        code: "EMAIL_TAKEN",
      });
    }

    const code = sixDigitCode();
    const salt = await bcrypt.genSalt(10);
    const codeHash = await bcrypt.hash(code, salt);

    // Upsert: asking for a new code invalidates the old one instead of leaving
    // several live at once, and resets the attempt counter for the new code.
    await EmailVerification.findOneAndUpdate(
      { email },
      {
        email,
        codeHash,
        expiresAt: new Date(Date.now() + CODE_TTL_MS),
        attempts: 0,
        verifiedAt: null,
        consumedAt: null,
      },
      { upsert: true, new: true, setDefaultsOnInsert: true }
    );

    try {
      await sendVerificationCode(email, code);
    } catch (err) {
      // Drop the record rather than leaving a code nobody can ever receive.
      await EmailVerification.deleteOne({ email });
      console.error("[requestEmailVerification] send failed:", err.message);
      return res.status(503).json({
        message: "We could not send the code right now. Please try again shortly.",
        code: "EMAIL_UNAVAILABLE",
      });
    }

    return res.status(200).json({ success: true, message: "Verification code sent." });
  } catch (err) {
    console.error("[requestEmailVerification]", err);
    return res.status(500).json({ message: "Server Error" });
  }
};

// @desc    Check a signup verification code.
// @route   POST /api/auth/verify-code
// @access  Public
const verifyEmailCode = async (req, res) => {
  try {
    const email = String(req.body.email || "")
      .toLowerCase()
      .trim();
    const code = String(req.body.code || "").trim();
    if (!email || !code) {
      return res.status(400).json({ message: "Email and code are required" });
    }

    const record = await EmailVerification.findOne({ email, consumedAt: null });
    // Covers "never requested", "already used" and "expired but not yet swept" with
    // one message — distinguishing them would only help someone probing.
    if (!record || record.expiresAt.getTime() < Date.now()) {
      return res
        .status(400)
        .json({ message: "That code has expired. Request a new one.", code: "CODE_EXPIRED" });
    }

    if (record.attempts >= MAX_CODE_ATTEMPTS) {
      return res.status(429).json({
        message: "Too many incorrect attempts. Request a new code.",
        code: "TOO_MANY_ATTEMPTS",
      });
    }

    const match = await bcrypt.compare(code, record.codeHash);
    if (!match) {
      await EmailVerification.updateOne({ _id: record._id }, { $inc: { attempts: 1 } });
      const left = MAX_CODE_ATTEMPTS - (record.attempts + 1);
      return res.status(400).json({
        message:
          left > 0
            ? `That code is not right. ${left} attempt(s) left.`
            : "Too many incorrect attempts. Request a new code.",
        code: "CODE_INVALID",
      });
    }

    // Verified. Extend the window so the rest of the form can be completed at a
    // human pace without the TTL sweeping the proof out from under them.
    await EmailVerification.updateOne(
      { _id: record._id },
      { $set: { verifiedAt: new Date(), expiresAt: new Date(Date.now() + VERIFIED_TTL_MS) } }
    );

    return res.status(200).json({ success: true, message: "Email verified." });
  } catch (err) {
    console.error("[verifyEmailCode]", err);
    return res.status(500).json({ message: "Server Error" });
  }
};

// @desc    Register a new user
// @route   POST /api/auth/register
// @access  Public
const registerUser = async (req, res, next) => {
  try {
    const { email, password, referralCode, accountType, interfaceLang } = req.body;

    if (!email || !password) {
      return res.status(400).json({ message: "Please add all fields" });
    }

    // Validate email format and domain
    const emailCheck = validateRegistrationEmail(email);
    if (!emailCheck.ok) {
      return res.status(400).json({ message: emailCheck.message });
    }

    // Validate password strength
    if (password.length < 8) {
      return res.status(400).json({ message: "Password must be at least 8 characters long" });
    }
    if (!/[a-z]/.test(password)) {
      return res
        .status(400)
        .json({ message: "Password must contain at least one lowercase letter" });
    }
    if (!/[A-Z]/.test(password)) {
      return res
        .status(400)
        .json({ message: "Password must contain at least one uppercase letter" });
    }
    if (!/[0-9]/.test(password)) {
      return res.status(400).json({ message: "Password must contain at least one number" });
    }

    // Check if user exists
    const userExists = await User.findOne({ email });

    if (userExists) {
      return res.status(400).json({ message: "User already exists" });
    }

    // Hash password
    const salt = await bcrypt.genSalt(10);
    const hashedPassword = await bcrypt.hash(password, salt);

    // Create unique referral code for new user
    let newReferralCode = generateReferralCode();
    let codeExists = await User.findOne({ referralCode: newReferralCode });
    while (codeExists) {
      newReferralCode = generateReferralCode();
      codeExists = await User.findOne({ referralCode: newReferralCode });
    }

    // The account cannot exist until the mailbox has been proved. This is the whole
    // anti-bot measure: a script can POST here all day and get nowhere without having
    // received a code at that address first.
    const verification = await EmailVerification.findOne({
      email: String(email).toLowerCase().trim(),
      consumedAt: null,
      verifiedAt: { $ne: null },
    });
    if (!verification || verification.expiresAt.getTime() < Date.now()) {
      return res.status(400).json({
        message: "Please verify your email address first.",
        code: "EMAIL_NOT_VERIFIED",
      });
    }

    // Handle Referral Logic
    // Handle Referral Logic
    let referrer = null;
    const settings = await SettingsService.getSettings();
    // While the pre-launch campaign runs, an early signup is worth more. This REPLACES
    // the usual signup bonus rather than stacking on it, so a pre-launch account lands
    // on exactly launch.bonusCredits.
    const launchOn = settings.launch?.enabled === true;
    const initialCredits = launchOn
      ? (settings.launch.bonusCredits ?? 50)
      : settings.credits.signupBonus;
    const REFERRAL_BONUS = settings.credits.referralBonus;

    if (referralCode) {
      referrer = await User.findOne({ referralCode: referralCode.toUpperCase() });
    }

    // Self-serve CV-agent signup. Only "agent" is honored here; "admin" still
    // requires the secret-key route. Defaults to a normal job-seeker account.
    const role = accountType === "agent" ? "agent" : "user";

    // App language picked at signup. Invalid values are ignored (not fatal) and
    // fall back to the request language, which the client already sent as
    // X-App-Language — so a French visitor gets a French account either way.
    const lang = ["en", "fr"].includes(interfaceLang) ? interfaceLang : req.lang;

    // geoip-lite is an in-memory lookup (no await) and countryFromIp never
    // throws, so this can't fail or slow down registration — worst case null.
    const signupCountry = countryFromIp(clientIp(req));

    // Create user
    const user = await User.create({
      email,
      password: hashedPassword,
      role,
      referralCode: newReferralCode,
      credits: initialCredits,
      referredBy: referrer ? referrer._id : null,
      interfaceLang: lang,
      signupCountry,
      lastSeenCountry: signupCountry,
      // Stamped HERE, at signup, precisely so the admin backfill skips this account —
      // they already received the launch allocation as their signup credits.
      launchBonusGrantedAt: launchOn ? new Date() : null,
      emailVerifiedAt: verification.verifiedAt,
    });

    // Single use. Burn the proof so the same verified code cannot be replayed to
    // register a second account.
    await EmailVerification.updateOne(
      { _id: verification._id },
      { $set: { consumedAt: new Date() } }
    );

    if (user) {
      // Unlike the plain signup bonus (which writes no ledger row at all), the launch
      // grant is auditable — it is real value handed out during a campaign. Best-effort:
      // a ledger failure must never cost someone their account.
      if (launchOn) {
        try {
          await Transaction.create({
            userId: user._id,
            amount: initialCredits,
            type: TRANSACTION_TYPES.LAUNCH_BONUS,
            description: "Early-bird launch bonus (signup)",
            status: "completed",
            // NOTE: externalTxId is deliberately ABSENT, never null — the index is
            // unique+sparse, and an explicit null IS indexed, so nulls collide.
          });
        } catch (err) {
          console.error("Launch bonus ledger write failed:", err.message);
        }
      }

      // Only award credits to the REFERRER, not the new user
      if (referrer) {
        // $inc, not read-add-write. This used to read referrer.credits into memory, add
        // the bonus and write the ABSOLUTE total back — so two people signing up with the
        // same code in the same moment both read the old balance and both wrote the same
        // new one. The referrer was paid once for two referrals, and referralCount lost a
        // signup with it. A referral code shared in a group chat is exactly the situation
        // that produces simultaneous signups, so this was likeliest when it mattered most.
        await referrer.updateOne({
          $inc: { credits: REFERRAL_BONUS, referralCount: 1 },
        });
        // Keep the in-memory copy consistent for anything below that reads it.
        referrer.credits += REFERRAL_BONUS;
        referrer.referralCount += 1;

        await Transaction.create({
          userId: referrer.id,
          amount: REFERRAL_BONUS,
          type: "streak_bonus",
          description: `Referral Bonus (Invited ${user.email})`,
          status: "completed",
        });
      }

      res.status(201).json({
        _id: user.id,
        email: user.email,
        role: user.role,
        firstName: user.firstName,
        lastName: user.lastName,
        referralCode: user.referralCode,
        credits: user.credits,
        settings: user.settings,
        unlockedTemplates: user.unlockedTemplates,
        // Mirrors the login response so the client seeds its language the same way.
        interfaceLang: user.interfaceLang,
        token: generateToken(user.id),
      });
    } else {
      res.status(400).json({ message: "Invalid user data" });
    }
  } catch (error) {
    next(error);
  }
};

// @desc    Register a new ADMIN user
// @route   POST /api/auth/register-admin
// @access  Public (Protected by Secret Key)
const registerAdmin = async (req, res, next) => {
  try {
    const { email, password, adminSecret } = req.body;

    if (!email || !password || !adminSecret) {
      return res.status(400).json({ message: "Please add all fields including admin secret" });
    }

    // Validate Admin Secret
    if (adminSecret !== process.env.ADMIN_SECRET_KEY) {
      return res.status(401).json({ message: "Invalid Admin Secret Key" });
    }

    // Validate password strength for admin
    if (password.length < 12) {
      return res.status(400).json({ message: "Password must be at least 12 characters long" });
    }
    if (!/[a-z]/.test(password)) {
      return res
        .status(400)
        .json({ message: "Password must contain at least one lowercase letter" });
    }
    if (!/[A-Z]/.test(password)) {
      return res
        .status(400)
        .json({ message: "Password must contain at least one uppercase letter" });
    }
    if (!/[0-9]/.test(password)) {
      return res.status(400).json({ message: "Password must contain at least one number" });
    }
    if (!/[!@#$%^&*()_+\-=\[\]{};':"\\|,.<>\/?]/.test(password)) {
      return res
        .status(400)
        .json({ message: "Password must contain at least one special character" });
    }

    // Check if user exists
    const userExists = await User.findOne({ email });

    if (userExists) {
      return res.status(400).json({ message: "User already exists" });
    }

    // Hash password
    const salt = await bcrypt.genSalt(10);
    const hashedPassword = await bcrypt.hash(password, salt);

    // Create Admin User
    const user = await User.create({
      email,
      password: hashedPassword,
      role: "admin",
      credits: 9999, // Admins get more credits
      firstName: "Admin",
      lastName: "User",
    });

    if (user) {
      res.status(201).json({
        _id: user.id,
        email: user.email,
        role: user.role,
        token: generateToken(user.id),
      });
    } else {
      res.status(400).json({ message: "Invalid user data" });
    }
  } catch (error) {
    next(error);
  }
};

// @desc    Authenticate a user
// @route   POST /api/auth/login
// @access  Public
const loginUser = async (req, res, next) => {
  try {
    const { email, password } = req.body;

    // Check Maintenance Mode.
    //
    // This used to allow ONLY `role === "admin"`, which broke two things: an account
    // granted User.maintenanceAccess could never sign in (the grant only ever worked for
    // requests that already carried a token), and a pre-launch registrant who closed the
    // tab could never get back to their countdown. The rule below mirrors exactly what
    // maintenance.middleware.js and GET /system/status already enforce, plus the
    // pre-launch case — so all three agree on who gets in.
    const settings = await SettingsService.getSettings();
    if (settings.features.maintenanceMode) {
      const candidate = await User.findOne({ email }).select("role maintenanceAccess");
      const privileged =
        !!candidate && (candidate.role === "admin" || candidate.maintenanceAccess === true);
      // During the pre-launch campaign anyone with an account may sign in — they land on
      // the countdown page, not the app, and the whole point is that they can come back
      // to it. The API itself stays gated by maintenance.middleware.js.
      const preLaunchGuest = settings.launch?.enabled === true && !!candidate;

      if (!privileged && !preLaunchGuest) {
        return res.status(503).json({
          message: "System is currently under maintenance. Please try again later.",
        });
      }
    }

    // Check for user email
    const user = await User.findOne({ email });

    if (user && (await bcrypt.compare(password, user.password))) {
      // Generate referral code if user doesn't have one (for existing users)
      if (!user.referralCode) {
        let newReferralCode = generateReferralCode();
        let codeExists = await User.findOne({ referralCode: newReferralCode });
        while (codeExists) {
          newReferralCode = generateReferralCode();
          codeExists = await User.findOne({ referralCode: newReferralCode });
        }
        await user.updateOne({ referralCode: newReferralCode });
        user.referralCode = newReferralCode;
      }

      // Record login activity for active-user analytics. Fire-and-forget: a
      // logging failure must never block or fail the login itself.
      const loginAt = new Date();
      const LoginEvent = require("../models/LoginEvent");
      user
        .updateOne({ $set: { lastLoginAt: loginAt }, $inc: { loginCount: 1 } })
        .catch((e) => console.error("[login] activity update failed:", e.message));
      LoginEvent.create({ userId: user._id, role: user.role, createdAt: loginAt }).catch((e) =>
        console.error("[login] LoginEvent create failed:", e.message)
      );

      // Best-effort "where are they now" refresh — never awaited into the
      // response path, never surfaced to the user on failure.
      const loginCountry = countryFromIp(clientIp(req));
      if (loginCountry && loginCountry !== user.lastSeenCountry) {
        user
          .updateOne({ $set: { lastSeenCountry: loginCountry } })
          .catch((e) => console.error("[login] lastSeenCountry update failed:", e.message));
      }

      res.json({
        _id: user.id,
        email: user.email,
        role: user.role,
        firstName: user.firstName,
        lastName: user.lastName,
        credits: user.credits,
        // Client's EFFECTIVE (expiry-aware) paid status — an expired subscriber
        // reads "free". The raw stored User.plan field is unchanged in the DB.
        plan: subscription.hasPaidAccess(user) ? "paid" : "free",
        tier: user.tier,
        // Expiry-aware paid checks on the client (e.g. template unlock-all) read
        // subscription.expiresAt; include it so paid status reverts on expiry.
        subscription: user.subscription,
        location: user.location,
        skills: user.skills,
        experience: user.experience,
        education: user.education,
        settings: user.settings,
        onboardingCompleted: user.onboardingCompleted,
        referralCode: user.referralCode,
        unlockedTemplates: user.unlockedTemplates,
        // App language — the client seeds localStorage.lang from this so a
        // returning user gets their saved language on any device.
        interfaceLang: user.interfaceLang,
        // Whether the pre-launch gate applies to THIS caller. Sent as a decided boolean
        // rather than the raw flag so the rule stays server-side — the client only needs
        // to know where to send them, not who qualifies.
        bypassesMaintenance: bypassesMaintenance(user),
        token: generateToken(user.id),
      });
    } else {
      res.status(401).json({ message: "Invalid credentials" });
    }
  } catch (error) {
    next(error);
  }
};

// @desc    Get user data
// @route   GET /api/auth/me
// @access  Private
const getMe = async (req, res) => {
  // Free / low-credit users are the audience for AdMob interstitials.
  const FREE_FOR_ADS_THRESHOLD = 30;
  const userObj = typeof req.user.toObject === "function" ? req.user.toObject() : { ...req.user };
  userObj.isFreeForAds =
    !req.user.hasEverPurchased && (req.user.credits ?? 0) < FREE_FOR_ADS_THRESHOLD;
  // The frontend refreshes the user via /auth/me and gates premium UI on `plan`.
  // Return the EFFECTIVE (expiry-aware) paid status so an expired subscriber isn't
  // treated as paid; the raw stored User.plan field is unchanged in the DB.
  userObj.plan = subscription.hasPaidAccess(req.user) ? "paid" : "free";
  res.status(200).json(userObj);
};

// @desc    Update user profile
// @route   PUT /api/auth/profile
// @access  Private
const updateProfile = async (req, res, next) => {
  try {
    const user = await User.findById(req.user.id);

    if (user) {
      user.firstName = req.body.firstName || user.firstName;
      user.lastName = req.body.lastName || user.lastName;
      user.currentStatus = req.body.currentStatus || user.currentStatus;

      // Update Education object if provided
      if (req.body.education) {
        user.education = {
          ...user.education,
          ...req.body.education,
        };
      }

      // Update Settings
      if (req.body.settings) {
        user.settings = {
          ...user.settings,
          ...req.body.settings,
        };
      }

      // Prepare update object to avoid validation errors
      const updateFields = {
        firstName: user.firstName,
        lastName: user.lastName,
        currentStatus: user.currentStatus,
        education: user.education,
        settings: user.settings,
      };

      const updatedUser = await User.findByIdAndUpdate(
        user.id,
        { $set: updateFields },
        { new: true, runValidators: true }
      );

      res.json({
        _id: updatedUser.id,
        email: updatedUser.email,
        firstName: updatedUser.firstName,
        lastName: updatedUser.lastName,
        // Client's EFFECTIVE (expiry-aware) paid status; raw DB field unchanged.
        plan: subscription.hasPaidAccess(updatedUser) ? "paid" : "free",
        education: updatedUser.education,
        currentStatus: updatedUser.currentStatus,
        settings: updatedUser.settings,
        token: generateToken(updatedUser.id),
      });
    } else {
      res.status(404).json({ message: "User not found" });
    }
  } catch (error) {
    next(error);
  }
};

// @desc    Forgot Password
// @route   POST /api/auth/forgotpassword
// @access  Public
const forgotPassword = async (req, res) => {
  const { email } = req.body;

  if (!email) {
    return res.status(400).json({ message: "Email is required" });
  }

  try {
    const user = await User.findOne({ email: email.toLowerCase().trim() });

    // Don't reveal whether the email exists — always respond with success.
    // This prevents account enumeration via the reset endpoint.
    if (!user) {
      return res.status(200).json({
        success: true,
        data: "If an account exists for that email, a reset code has been sent.",
      });
    }

    // Generate OTP
    const otp = Math.floor(100000 + Math.random() * 900000).toString();

    // Hash OTP and save to database
    const salt = await bcrypt.genSalt(10);
    const hashedToken = await bcrypt.hash(otp, salt);
    const expireTime = Date.now() + 10 * 60 * 1000; // 10 Minutes

    await user.updateOne({
      resetPasswordToken: hashedToken,
      resetPasswordExpire: expireTime,
    });

    try {
      await sendPasswordResetOTP(user.email, otp);
      res.status(200).json({
        success: true,
        data: "If an account exists for that email, a reset code has been sent.",
      });
    } catch (err) {
      // Roll back the stored token so a failed send doesn't leave a dangling OTP
      await user.updateOne({
        $unset: { resetPasswordToken: 1, resetPasswordExpire: 1 },
      });
      console.error("[forgotPassword] email send failed:", err.message);
      res.status(500).json({ message: "Reset email could not be sent. Please try again later." });
    }
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
};

// @desc    Reset Password
// @route   POST /api/auth/resetpassword
// @access  Public
const resetPassword = async (req, res) => {
  const { email, otp, password } = req.body;

  if (!email || !otp || !password) {
    return res.status(400).json({ message: "Email, code, and new password are required" });
  }

  try {
    const user = await User.findOne({
      email: email.toLowerCase().trim(),
      resetPasswordExpire: { $gt: Date.now() },
    });

    if (!user) {
      return res.status(400).json({ message: "Invalid token or token has expired" });
    }

    // Check OTP
    const isMatch = await bcrypt.compare(otp, user.resetPasswordToken);

    if (!isMatch) {
      return res.status(400).json({ message: "Invalid OTP" });
    }

    // Set new password
    const salt = await bcrypt.genSalt(10);
    const newPasswordHash = await bcrypt.hash(password, salt);

    await user.updateOne({
      password: newPasswordHash,
      $unset: { resetPasswordToken: 1, resetPasswordExpire: 1 },
    });

    res.status(200).json({ success: true, data: "Password updated successfully" });
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
};

// @desc    Get public system config (e.g. maintenance mode, global banner)
// @route   GET /api/auth/config
// @access  Public
const getConfig = async (req, res) => {
  try {
    // This response is request-dependent (geo below is derived from the
    // caller's IP) — must never be cached/shared across visitors.
    res.set("Cache-Control", "no-store");

    const settings = await SettingsService.getSettings();
    // Surface AI availability so the frontend can warn users before they
    // attempt a generation (instead of getting 503 mid-click). Reads the
    // current activeProvider from the AI service module — "mock" means no
    // API key is configured.
    const { activeProvider } = require("../services/ai.service");
    // Resolved per-action credit costs (real defaults + any admin overrides) so
    // the frontend can run accurate preflight checks. See lib/credits.js.
    const creditCosts = await SettingsService.getCreditCosts();
    // Flagship-tier costs + the exposed model list, so the model picker can show each
    // model's per-message credit cost. Only EXPOSED models are surfaced (the picker never
    // learns about hidden ones); the DEFAULT_MODEL id is included so the UI can pre-select.
    const flagshipCreditCosts = await SettingsService.getCreditCostsForTier("flagship");
    // The middle rung ships alongside it, or the picker can only quote two of the three
    // prices and the Advanced row would silently fall back to the Basic number — quoting
    // 1 credit for a message that charges 2.
    const advancedCreditCosts = await SettingsService.getCreditCostsForTier("advanced");
    const allModels = await SettingsService.getModels();
    const { DEFAULT_MODEL } = require("../config/catalog");
    const models = Object.entries(allModels)
      .filter(([, row]) => row && row.exposed === true)
      .map(([id, row]) => ({
        id,
        tier: row.tier,
        provider: row.provider,
        // Per-model prices over the tier table, so the bullets drawer quotes what is charged.
        ...(row.creditCosts ? { creditCosts: row.creditCosts } : {}),
      }));

    // Derived from THIS request's IP — never from stored user fields, so
    // pricing follows the person, not their signup/last-seen history.
    const geoCountry = countryFromIp(clientIp(req));

    // Mongoose subdocument → plain object, so the spread below actually copies the keys.
    const credits = settings.credits?.toObject?.() ?? { ...settings.credits };
    const effectiveSignupBonus =
      settings.launch?.enabled === true
        ? (settings.launch.bonusCredits ?? 50)
        : credits.signupBonus;

    res.status(200).json({
      features: {
        maintenanceMode: settings.features.maintenanceMode,
        aiAvailable: activeProvider !== "mock" || !!process.env.ANTHROPIC_API_KEY,
        admobEnabled: settings.features.admobEnabled === true,
      },
      // The EFFECTIVE signup bonus, not the raw setting. lib/credits.js hydrates
      // SIGNUP_CREDITS from this and Register.jsx renders it, so returning the raw 20
      // during the campaign would have the register page advertise 20 free credits on
      // the very page that grants 50. The admin settings screen reads the raw document,
      // so the true signupBonus is still editable there.
      credits: { ...credits, signupBonus: effectiveSignupBonus },
      // So the client can send a fresh signup straight to /pre-launch instead of showing
      // the countdown under an /onboarding URL. App.jsx already fetches this on mount.
      launch: {
        enabled: settings.launch?.enabled === true,
        date: settings.launch?.date || null,
        bonusCredits: settings.launch?.bonusCredits ?? 50,
      },
      // The launch promo on premium templates. The DATE is sent, not a boolean, so the
      // client expires it on its own clock rather than holding a verdict that went stale
      // the moment the promo ended mid-session.
      templates: { freeUntil: settings.templates?.freeUntil || null },
      creditCosts,
      // Model selection (Aria chat/tailoring): the two-tier cost tables + exposed models.
      aiModels: { models, defaultModel: DEFAULT_MODEL, flagshipCreditCosts, advancedCreditCosts },
      announcement: settings.announcement,
      geo: { country: geoCountry, currency: currencyForCountry(geoCountry) },
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: "Server Error" });
  }
};

module.exports = {
  registerUser,
  loginUser,
  getMe,
  updateProfile,
  forgotPassword,
  resetPassword,
  registerAdmin,
  getConfig,
  requestEmailVerification,
  verifyEmailCode,
};
