
const express = require("express");
const router = express.Router();

const resultPinController = require("../controllers/resultPinController");
const whatsappBotAuth = require("../middlewares/whatsappBotAuth");

// POST /api/whatsapp-result-pin/student-enquiry
router.post(
    "/student-enquiry",
    whatsappBotAuth,
    resultPinController.getStudentResultPinsForWhatsApp
);

module.exports = router;
