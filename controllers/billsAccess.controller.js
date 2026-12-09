'use strict';

// ============================================================
// BILLS PAGE ACCESS — password gate for the Admin Bills page
// (frontend: AdminBillsPage.jsx)
// ============================================================
//
// How it works
// ------------
// 1. The frontend calls GET /api/bills-access/status to know whether
//    this page is password-protected at all (protection is ON only
//    after you set BILLS_PAGE_PASSWORD_HASH or BILLS_PAGE_PASSWORD
//    in the backend .env file).
// 2. The admin enters the page password; the frontend POSTs it to
//    /api/bills-access/verify.
// 3. The password is compared against a bcrypt hash (or the plain
//    dev fallback) from .env — it is NEVER stored in the database
//    and never sent back to the frontend.
// 4. On success the server returns a short-lived signed token
//    (JWT, default 12h). The frontend keeps it in sessionStorage,
//    so the page stays unlocked until the browser tab is closed.
// 5. POST /api/bills-access/validate re-checks an existing token
//    (handy if you later protect the bills endpoints too).
//
// Dependencies:  npm i bcryptjs jsonwebtoken
//
// Env variables (.env):
//   BILLS_PAGE_PASSWORD_HASH       bcrypt hash — preferred
//   BILLS_PAGE_PASSWORD            plain fallback (dev convenience)
//   BILLS_ACCESS_SECRET            secret for the unlock token
//                                  (falls back to JWT_SECRET)
//   BILLS_ACCESS_TOKEN_TTL_HOURS   unlock token lifetime (default 12)

const crypto = require('crypto');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');

// ------------------------------------------------------------
// CONFIG
// ------------------------------------------------------------

const PAGE_KEY = 'admin-bills';
const DEFAULT_TTL_HOURS = 12;
const MAX_FAILURES = 8;
const LOCKOUT_MS = 15 * 60 * 1000; // 15 minutes

const getSecret = () =>
    process.env.BILLS_ACCESS_SECRET ||
    process.env.JWT_SECRET ||
    'dev-only-insecure-bills-access-secret';

const getPasswordConfig = () => ({
    hash: String(process.env.BILLS_PAGE_PASSWORD_HASH || '').trim(),
    plain: String(process.env.BILLS_PAGE_PASSWORD || '').trim(),
});

const isProtectionEnabled = () => {
    const { hash, plain } = getPasswordConfig();
    return Boolean(hash || plain);
};

// Warn once if the plain-text fallback is being used.
const warnPlainPasswordOnce = (() => {
    let warned = false;

    return () => {
        if (warned) return;

        warned = true;

        console.warn(
            '[BillsAccess] Using plain-text BILLS_PAGE_PASSWORD from .env. ' +
                'For production run scripts/generate-bills-password-hash.js ' +
                'and set BILLS_PAGE_PASSWORD_HASH instead.'
        );
    };
})();

// ------------------------------------------------------------
// UNLOCK TOKENS
// ------------------------------------------------------------

const signUnlockToken = () => {
    const ttlHours =
        Number(process.env.BILLS_ACCESS_TOKEN_TTL_HOURS) || DEFAULT_TTL_HOURS;

    const expiresIn = Math.max(1, Math.round(ttlHours * 3600));
    const expiresAt = Date.now() + expiresIn * 1000;

    const token = jwt.sign({ page: PAGE_KEY }, getSecret(), { expiresIn });

    return { token, expiresIn, expiresAt };
};

const readToken = req => {
    const header =
        req.get('x-bills-access') ||
        (req.get('authorization') || '').replace(/^Bearer\s+/i, '');

    return String(header || '').trim();
};

// ------------------------------------------------------------
// BRUTE-FORCE GUARD (in-memory, per IP)
// ------------------------------------------------------------
// Good enough for a single-instance school server. For a multi-instance
// deployment swap this for express-rate-limit backed by Redis.

const attempts = new Map();

const clientIp = req =>
    req.ip ||
    req.connection?.remoteAddress ||
    req.socket?.remoteAddress ||
    'unknown';

const isLockedOut = ip => {
    const entry = attempts.get(ip);
    return Boolean(entry?.lockedUntil && entry.lockedUntil > Date.now());
};

const recordFailure = ip => {
    const entry = attempts.get(ip) || { failures: 0, lockedUntil: 0 };

    entry.failures += 1;

    if (entry.failures >= MAX_FAILURES) {
        entry.lockedUntil = Date.now() + LOCKOUT_MS;
    }

    attempts.set(ip, entry);
    return entry;
};

const clearFailures = ip => attempts.delete(ip);

// Timing-safe comparison for the plain-text dev fallback.
const safePlainCompare = (a, b) => {
    const bufA = Buffer.from(String(a));
    const bufB = Buffer.from(String(b));

    if (bufA.length !== bufB.length) return false;

    return crypto.timingSafeEqual(bufA, bufB);
};

// ------------------------------------------------------------
// CONTROLLERS
// ------------------------------------------------------------

// GET /api/bills-access/status
// Tells the frontend whether the bills page needs a password.
exports.getAccessStatus = (req, res) => {
    res.json({
        page: PAGE_KEY,
        protectionEnabled: isProtectionEnabled(),
    });
};

// POST /api/bills-access/verify   { password }
// Checks the page password and returns the signed unlock token.
exports.verifyPagePassword = async (req, res) => {
    try {
        if (!isProtectionEnabled()) {
            return res.status(503).json({
                message:
                    'The bills page password is not configured on the server. ' +
                    'Set BILLS_PAGE_PASSWORD_HASH in the backend .env file.',
            });
        }

        const ip = clientIp(req);

        if (isLockedOut(ip)) {
            const entry = attempts.get(ip);
            const minutes = Math.max(
                1,
                Math.ceil((entry.lockedUntil - Date.now()) / 60000)
            );

            return res.status(429).json({
                message: `Too many wrong attempts. Try again in about ${minutes} minute(s).`,
            });
        }

        const password = req.body?.password;

        if (typeof password !== 'string' || !password.trim()) {
            return res
                .status(400)
                .json({ message: 'Enter the page password.' });
        }

        const { hash, plain } = getPasswordConfig();

        const matches = hash
            ? await bcrypt.compare(password, hash)
            : safePlainCompare(password, plain);

        if (!matches) {
            if (!hash) warnPlainPasswordOnce();

            const entry = recordFailure(ip);
            const attemptsLeft = Math.max(
                0,
                MAX_FAILURES - entry.failures
            );

            return res.status(401).json({
                message:
                    attemptsLeft > 0
                        ? `Incorrect password. ${attemptsLeft} attempt(s) left before a temporary lockout.`
                        : 'Incorrect password. This IP is temporarily locked out.',
            });
        }

        clearFailures(ip);

        const { token, expiresIn, expiresAt } = signUnlockToken();

        return res.json({
            success: true,
            page: PAGE_KEY,
            token,
            expiresIn,
            expiresAt,
        });
    } catch (error) {
        console.error('[BillsAccess] verifyPagePassword failed:', error);

        return res.status(500).json({
            message:
                'Could not verify the page password. Please try again.',
        });
    }
};

// POST /api/bills-access/validate
// Verifies an existing unlock token (send it in the X-Bills-Access
// header or as a Bearer token).
exports.validateUnlockToken = (req, res) => {
    const token = readToken(req);

    if (!token) {
        return res
            .status(401)
            .json({ valid: false, message: 'No unlock token provided.' });
    }

    try {
        const decoded = jwt.verify(token, getSecret());

        if (decoded.page !== PAGE_KEY) {
            return res.status(401).json({
                valid: false,
                message: 'This token does not unlock the bills page.',
            });
        }

        return res.json({
            valid: true,
            page: PAGE_KEY,
            expiresAt: decoded.exp * 1000,
        });
    } catch {
        return res.status(401).json({
            valid: false,
            message:
                'The unlock session has expired. Enter the page password again.',
        });
    }
};
