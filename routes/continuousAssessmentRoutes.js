
const express = require('express');
const router = express.Router();

const authenticateToken =
    require('../middlewares/authMiddleware').authenticateToken;

const caController =
    require('../controllers/continuousAssessmentController');

// ===================================================================
// CONTINUOUS ASSESSMENT (CA) ROUTES
// ===================================================================

// Get all CA records
router.get('/', authenticateToken, caController.getCAs);

// Get teacher's eligible classes and subjects
router.get(
    '/teacher/ca/eligible',
    authenticateToken,
    caController.getTeacherCAEligible
);

// Get teacher's CA entry progress across assigned subjects
router.get(
    '/teacher/ca/progress',
    authenticateToken,
    caController.getTeacherCAProgress
);

// Get students for a selected class and subject
router.get(
    '/teacher/ca/:classId/:subjectId/students',
    authenticateToken,
    caController.getTeacherCAStudents
);

// Upload CA for a student
router.post(
    '/teacher/ca/upload',
    authenticateToken,
    caController.uploadCA
);

// Bulk upload CA for multiple students
router.post(
    '/teacher/ca/upload/bulk',
    authenticateToken,
    caController.bulkUploadCA
);

// Submit CA for approval
router.put(
    '/teacher/ca/submit/:classId/:subjectId',
    authenticateToken,
    caController.submitForApproval
);

// Delete a draft or submitted CA record
router.delete(
    '/teacher/ca/:id',
    authenticateToken,
    caController.deleteDraftCA
);

module.exports = router;
