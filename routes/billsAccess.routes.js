
'use strict';

// ============================================================
// BILLS PAGE ACCESS ROUTES
// Datforte International Schools Limited
//
// GET  /api/bills-access/status
// POST /api/bills-access/verify
// POST /api/bills-access/validate
// ============================================================

const express = require('express');

const controller = require('../controllers/billsAccess.controller');

const {
    authenticateToken,
} = require('../middlewares/authMiddleware');

const router = express.Router();

// Public status check.
router.get(
    '/status',
    controller.getAccessStatus
);

// Only authenticated users can verify the bills-page password.
router.post(
    '/verify',
    authenticateToken,
    controller.verifyPagePassword
);

// Only authenticated users can validate their unlock session.
router.post(
    '/validate',
    authenticateToken,
    controller.validateUnlockToken
);

module.exports = router;
