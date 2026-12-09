'use strict';

// ============================================================
// OPTIONAL — requireBillsAccess middleware
// ============================================================
// Only needed if you want the BILLS API ENDPOINTS THEMSELVES to
// demand the page password (not just the page UI). Usage:
//
//   const requireBillsAccess = require('./middleware/billsAccess.middleware');
//   router.use('/api/bills', requireBillsAccess);   // before your bills routes
//
// The frontend must then attach the unlock token to every request —
// enable the commented-out axios interceptor in the billsAccessAPI
// snippet (frontend/api-bills-access-addition.js).
//
// It checks the same signed token issued by
// POST /api/bills-access/verify, sent in the X-Bills-Access header
// (or as a Bearer token).

const jwt = require('jsonwebtoken');

const PAGE_KEY = 'admin-bills';

const getSecret = () =>
    process.env.BILLS_ACCESS_SECRET ||
    process.env.JWT_SECRET ||
    'dev-only-insecure-bills-access-secret';

module.exports = function requireBillsAccess(req, res, next) {
    const header =
        req.get('x-bills-access') ||
        (req.get('authorization') || '').replace(/^Bearer\s+/i, '');

    const token = String(header || '').trim();

    try {
        const decoded = jwt.verify(token, getSecret());

        if (decoded.page !== PAGE_KEY) {
            throw new Error('Token was not issued for the bills page.');
        }

        req.billsAccess = decoded;

        return next();
    } catch {
        return res.status(401).json({
            message: 'This endpoint is locked. Unlock the Bills page first.',
        });
    }
};
