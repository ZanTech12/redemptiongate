
const express = require('express');
const router = express.Router();

const authenticateToken =
    require('../middlewares/authMiddleware').authenticateToken;

const teacherCaPushController =
    require('../controllers/teacherCaPushController');

// POST /api/teacher-ca/push-test-results
router.post(
    '/push-test-results',
    authenticateToken,
    teacherCaPushController.pushTestResults
);

module.exports = router;
