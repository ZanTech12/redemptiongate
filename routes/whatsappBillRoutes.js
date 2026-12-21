// ============================================================
// routes/whatsappBillRoutes.js
// SECURE AFOOBOT SCHOOL BILL ENQUIRY
// Uses the existing ABACK billing calculation.
// READ-ONLY: Does not create, update, or delete bills.
// ============================================================

const express = require('express');
const crypto = require('crypto');

const prisma = require('../config/db');
const billsRouter = require('./bills');

const router = express.Router();

// ============================================================
// AUTHENTICATION
// ============================================================

const authenticateBot = (req, res, next) => {
    const expectedSecret = process.env.ABACK_BOT_API_SECRET;
    const suppliedSecret = req.get('x-bot-secret');

    if (!expectedSecret) {
        console.error(
            'ABACK_BOT_API_SECRET is not configured.'
        );

        return res.status(503).json({
            success: false,
            message: 'WhatsApp bill enquiry is temporarily unavailable.'
        });
    }

    if (
        typeof suppliedSecret !== 'string' ||
        suppliedSecret.length === 0
    ) {
        return res.status(401).json({
            success: false,
            message: 'Unauthorized request.'
        });
    }

    const expectedBuffer = Buffer.from(expectedSecret);
    const suppliedBuffer = Buffer.from(suppliedSecret);

    if (
        expectedBuffer.length !== suppliedBuffer.length ||
        !crypto.timingSafeEqual(expectedBuffer, suppliedBuffer)
    ) {
        return res.status(401).json({
            success: false,
            message: 'Unauthorized request.'
        });
    }

    next();
};

// ============================================================
// PHONE NUMBER HELPERS
// ============================================================

const normalizePhone = (value) => {
    if (typeof value !== 'string') {
        return null;
    }

    // WhatsApp LID is not necessarily a verified phone number.
    if (value.includes('@lid')) {
        return null;
    }

    let phone = value
        .replace('@s.whatsapp.net', '')
        .replace('@c.us', '')
        .trim();

    phone = phone.replace(/\D/g, '');

    if (phone.startsWith('00')) {
        phone = phone.slice(2);
    }

    // Convert Nigerian local format to international format.
    if (phone.length === 11 && phone.startsWith('0')) {
        phone = '234' + phone.slice(1);
    }

    // Accept international phone numbers with 10â€“15 digits.
    if (!/^\d{10,15}$/.test(phone)) {
        return null;
    }

    return phone;
};

const getPhoneVariants = (phone) => {
    const variants = [phone];

    if (phone.startsWith('234')) {
        variants.push('0' + phone.slice(3));
        variants.push('+' + phone);
    }

    return [...new Set(variants)];
};

// ============================================================
// INPUT HELPERS
// ============================================================

const parsePositiveInt = (value) => {
    const parsed = Number(value);

    if (
        !Number.isSafeInteger(parsed) ||
        parsed <= 0
    ) {
        return null;
    }

    return parsed;
};

// ============================================================
// SAFE BILL RESPONSE
// Only returns information required for a parent enquiry.
// ============================================================

const safeBillItem = (item) => ({
    name: item.name || item.itemName || 'Bill item',
    description: item.description || null,
    amount: Number(item.amount) || 0,
    isAdjusted: Boolean(item.isAdjusted),
    originalAmount:
        item.originalAmount == null
            ? null
            : Number(item.originalAmount),
    adjustmentNote: item.adjustmentNote || null
});

const safeBillResponse = (bill) => ({
    hasBill: Boolean(bill.hasBill),

    message: bill.message || null,

    schoolName: bill.schoolName || null,
    sessionName: bill.sessionName || null,
    termName: bill.termName || null,

    class: bill.class
        ? {
            name: bill.class.name || null,
            level: bill.class.level || null,
            section: bill.class.section || null
        }
        : null,

    student: bill.student
        ? {
            id: bill.student.id,
            firstName: bill.student.firstName,
            lastName: bill.student.lastName,
            admissionNumber: bill.student.admissionNumber || null
        }
        : null,

    classItems: (bill.classItems || []).map(safeBillItem),

    personalItems: (bill.personalItems || []).map(safeBillItem),

    adjustments: (bill.adjustments || []).map(safeBillItem),

    classTotal: Number(bill.classTotal) || 0,
    personalTotal: Number(bill.personalTotal) || 0,
    grandTotal: Number(bill.grandTotal) || 0
});

// ============================================================
// POST /api/whatsapp-bill/enquiry
// ============================================================

router.post('/enquiry', authenticateBot, async (req, res) => {
    try {
        const { schoolCode, phone, studentId } = req.body || {};

        // ----------------------------------------------------
        // Validate school code
        // ----------------------------------------------------

        if (
            typeof schoolCode !== 'string' ||
            !schoolCode.trim()
        ) {
            return res.status(400).json({
                success: false,
                message: 'School code is required.'
            });
        }

        // ----------------------------------------------------
        // Validate sender phone number
        // ----------------------------------------------------

        const normalizedPhone = normalizePhone(phone);

        if (!normalizedPhone) {
            return res.status(400).json({
                success: false,
                message: 'A valid WhatsApp phone number is required.'
            });
        }

        // ----------------------------------------------------
        // Find the school
        // ----------------------------------------------------

        const school = await prisma.admin.findUnique({
            where: {
                schoolCode: schoolCode.trim()
            },
            select: {
                id: true,
                schoolCode: true,
                schoolName: true,
                isActive: true
            }
        });

        if (!school || !school.isActive) {
            return res.status(404).json({
                success: false,
                message: 'School not found or inactive.'
            });
        }

        // ----------------------------------------------------
        // Find approved parent-to-student WhatsApp links
        // ----------------------------------------------------

        const phoneVariants = getPhoneVariants(normalizedPhone);

        const links = await prisma.parentWhatsAppLink.findMany({
            where: {
                adminId: school.id,
                phone: {
                    in: phoneVariants
                },
                isActive: true,
                approvedAt: {
                    not: null
                }
            },
            include: {
                student: true
            }
        });

        // Remove deleted students and duplicate student links.
        const linkedStudents = [];
        const seenStudentIds = new Set();

        for (const link of links) {
            const student = link.student;

            if (
                !student ||
                student.isDeleted ||
                seenStudentIds.has(student.id)
            ) {
                continue;
            }

            seenStudentIds.add(student.id);

            linkedStudents.push({
                id: student.id,
                firstName: student.firstName,
                lastName: student.lastName,
                admissionNumber: student.admissionNumber || null,
                classId: student.classId
            });
        }

        if (linkedStudents.length === 0) {
            return res.status(403).json({
                success: false,
                message:
                    'This WhatsApp number is not linked to an approved student record. Please contact your school administrator.'
            });
        }

        // ----------------------------------------------------
        // If no student ID was supplied, return linked children.
        // The bot can ask the parent to select a child.
        // ----------------------------------------------------

        if (studentId === undefined || studentId === null || studentId === '') {
            return res.status(200).json({
                success: true,
                requiresStudentSelection: true,
                school: {
                    name: school.schoolName,
                    code: school.schoolCode
                },
                children: linkedStudents
            });
        }

        // ----------------------------------------------------
        // Validate selected student
        // ----------------------------------------------------

        const selectedStudentId = parsePositiveInt(studentId);

        if (!selectedStudentId) {
            return res.status(400).json({
                success: false,
                message: 'Invalid student selection.'
            });
        }

        // A parent can only request a student linked to their number.
        const selectedStudent = linkedStudents.find(
            student => student.id === selectedStudentId
        );

        if (!selectedStudent) {
            return res.status(403).json({
                success: false,
                message:
                    'You are not authorized to access this student record.'
            });
        }

        // ----------------------------------------------------
        // Find the student's latest class bill
        // ----------------------------------------------------

        let classBill = null;

        if (selectedStudent.classId) {
            classBill = await prisma.classBill.findFirst({
                where: {
                    adminId: school.id,
                    classId: selectedStudent.classId
                },
                orderBy: {
                    createdAt: 'desc'
                }
            });
        }

        // ----------------------------------------------------
        // Reuse the EXISTING billing calculation helper.
        // No duplicate bill calculation is performed here.
        // ----------------------------------------------------

        if (typeof billsRouter.buildStudentBillData !== 'function') {
            console.error(
                'buildStudentBillData is not exported from routes/bills.js'
            );

            return res.status(500).json({
                success: false,
                message: 'The billing enquiry service is not configured correctly.'
            });
        }

        // Fetch the full student record under the correct school.
        const student = await prisma.student.findFirst({
            where: {
                id: selectedStudentId,
                adminId: school.id,
                isDeleted: false
            }
        });

        if (!student) {
            return res.status(404).json({
                success: false,
                message: 'Student record not found.'
            });
        }

        const billData = await billsRouter.buildStudentBillData(
            student,
            classBill
        );

        // ----------------------------------------------------
        // Return safe bill information
        // ----------------------------------------------------

        return res.status(200).json({
            success: true,
            requiresStudentSelection: false,
            school: {
                name: school.schoolName,
                code: school.schoolCode
            },
            bill: safeBillResponse(billData)
        });

    } catch (error) {
        console.error(
            'WhatsApp school bill enquiry error:',
            error
        );

        return res.status(500).json({
            success: false,
            message: 'Unable to retrieve the student bill at this time.'
        });
    }
});


// ============================================================
// POST /api/whatsapp-bill/student-enquiry
// STUDENT OR PARENT BILL ENQUIRY
// Verification: School Code + Admission Number + First Name
// ============================================================

router.post('/student-enquiry', authenticateBot, async (req, res) => {
    try {
        const {
            schoolCode,
            admissionNumber,
            firstName
        } = req.body || {};

        // ----------------------------------------------------
        // Validate input
        // ----------------------------------------------------

        if (
            typeof schoolCode !== 'string' ||
            !schoolCode.trim()
        ) {
            return res.status(400).json({
                success: false,
                message: 'School code is required.'
            });
        }

        if (
            typeof admissionNumber !== 'string' ||
            !admissionNumber.trim()
        ) {
            return res.status(400).json({
                success: false,
                message: 'Student admission number is required.'
            });
        }

        if (
            typeof firstName !== 'string' ||
            !firstName.trim()
        ) {
            return res.status(400).json({
                success: false,
                message: 'Student first name is required.'
            });
        }

        const cleanSchoolCode = schoolCode.trim();
        const cleanAdmissionNumber = admissionNumber.trim();
        const cleanFirstName = firstName.trim().replace(/\s+/g, ' ');

        if (
            cleanSchoolCode.length > 100 ||
            cleanAdmissionNumber.length > 100 ||
            cleanFirstName.length > 100
        ) {
            return res.status(400).json({
                success: false,
                message: 'One or more submitted details are too long.'
            });
        }

        // ----------------------------------------------------
        // Find the school
        // ----------------------------------------------------

        const school = await prisma.admin.findUnique({
            where: {
                schoolCode: cleanSchoolCode
            },
            select: {
                id: true,
                schoolCode: true,
                schoolName: true,
                isActive: true
            }
        });

        if (!school || !school.isActive) {
            return res.status(404).json({
                success: false,
                message: 'School not found or inactive.'
            });
        }

        // ----------------------------------------------------
        // Verify student using admission number and first name.
        // The adminId condition prevents cross-school access.
        // ----------------------------------------------------

        const student = await prisma.student.findFirst({
            where: {
                adminId: school.id,
                admissionNumber: {
                    equals: cleanAdmissionNumber,
                    mode: 'insensitive'
                },
                firstName: {
                    equals: cleanFirstName,
                    mode: 'insensitive'
                },
                isDeleted: false
            }
        });

        if (!student) {
            return res.status(404).json({
                success: false,
                message:
                    'No student record matched the supplied admission number and first name. Please check the details and try again.'
            });
        }

        // ----------------------------------------------------
        // Find the student's latest class bill
        // ----------------------------------------------------

        let classBill = null;

        if (student.classId) {
            classBill = await prisma.classBill.findFirst({
                where: {
                    adminId: school.id,
                    classId: student.classId
                },
                orderBy: {
                    createdAt: 'desc'
                }
            });
        }

        // ----------------------------------------------------
        // Reuse existing ABACK billing calculation
        // ----------------------------------------------------

        if (typeof billsRouter.buildStudentBillData !== 'function') {
            console.error(
                'buildStudentBillData is not exported from routes/bills.js'
            );

            return res.status(500).json({
                success: false,
                message: 'The billing enquiry service is not configured correctly.'
            });
        }

        const billData = await billsRouter.buildStudentBillData(
            student,
            classBill
        );

        // ----------------------------------------------------
        // Return safe student and bill information
        // ----------------------------------------------------

        return res.status(200).json({
            success: true,
            verification: {
                method: 'admission_number_and_first_name',
                verified: true
            },
            school: {
                name: school.schoolName,
                code: school.schoolCode
            },
            bill: safeBillResponse(billData)
        });

    } catch (error) {
        console.error(
            'Student bill enquiry error:',
            error
        );

        return res.status(500).json({
            success: false,
            message: 'Unable to retrieve the student bill at this time.'
        });
    }
});

module.exports = router;
