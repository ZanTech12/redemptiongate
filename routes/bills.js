
// ============================================================
// routes/billRoutes.js
// SCHOOL BILLS MANAGEMENT
//
// Existing features retained:
// - Bill categories
// - Bill items library
// - Class bills per session + term
// - Personal student bill items
// - Student bill summaries
// - Class bills summary
// - Printable class bills report
//
// New features:
// - Teacher access to assigned classes only
// - Individual student bill adjustments
// - Bulk student bill adjustments
// - Waive a shared class bill item for selected students
// - Restore the original class amount by deleting an adjustment
// - Correct student totals and printable reports
//
// IMPORTANT:
// - Existing Prisma schema is unchanged.
// - StudentBillItem stores both personal charges and overrides.
// - An override replaces the shared class item amount for that
//   student; it is not added to the shared amount.
// ============================================================

const express = require('express');
const prisma = require('../config/db');

const {
    authenticateToken
} = require('../middlewares/authMiddleware');

const router = express.Router();

// ============================================================
// AUTHENTICATION AND SCHOOL SCOPE
// ============================================================

router.use(authenticateToken);

const getRole = (req) =>
    String(req.user?.role || req.user?.userType || '')
        .trim()
        .toLowerCase();

const isAdminRole = (req) =>
    ['admin', 'superadmin'].includes(getRole(req));

const isTeacherRole = (req) =>
    getRole(req) === 'teacher';

const resolveAdminId = (req) => {
    if (req.adminId) return req.adminId;
    if (req.admin?.id) return req.admin.id;
    if (req.user?.adminId) return req.user.adminId;

    if (req.user?.id && isAdminRole(req)) {
        return req.user.id;
    }

    return null;
};

router.use((req, res, next) => {
    const adminId = resolveAdminId(req);

    if (!adminId) {
        return res.status(403).json({
            success: false,
            message: 'School account could not be identified'
        });
    }

    req.adminId = adminId;
    next();
});

const adminOnly = (req, res, next) => {
    if (!isAdminRole(req)) {
        return res.status(403).json({
            success: false,
            message: 'Admin access required'
        });
    }

    next();
};

// ============================================================
// GENERAL HELPERS
// ============================================================

const toInt = (value) => {
    const parsed = parseInt(value, 10);
    return Number.isNaN(parsed) ? null : parsed;
};

const badRequest = (res, message) =>
    res.status(400).json({ success: false, message });

const notFound = (res, message) =>
    res.status(404).json({ success: false, message });

const fail = (res, error, fallback) => {
    console.error('Bill route error:', error);

    if (error?.code === 'P2002') {
        return res.status(400).json({
            success: false,
            message: 'This record already exists'
        });
    }

    return res.status(500).json({
        success: false,
        message: error.message || fallback
    });
};

const sumAmounts = (rows = []) =>
    rows.reduce(
        (total, row) => total + (Number(row.amount) || 0),
        0
    );

const validAmount = (value) =>
    value !== undefined &&
    value !== null &&
    value !== '' &&
    Number.isFinite(Number(value)) &&
    Number(value) >= 0;

const getSchoolName = async (adminId) => {
    const siteInfo = await prisma.siteInformation.findFirst({
        where: { adminId }
    });

    if (siteInfo?.schoolName) return siteInfo.schoolName;

    const admin = await prisma.admin.findUnique({
        where: { id: adminId }
    });

    return admin?.schoolName || 'School';
};

const mapBillItem = (item) => ({
    id: item.id,
    adminId: item.adminId,
    categoryId: item.categoryId,
    name: item.name,
    description: item.description,
    defaultAmount: item.defaultAmount,
    isActive: item.isActive,
    categoryName: item.category?.name || null,
    createdAt: item.createdAt
});

const mapClassBillItem = (row) => ({
    id: row.id,
    classBillId: row.classBillId,
    billItemId: row.billItemId,
    name: row.billItem?.name || 'Unknown item',
    description: row.billItem?.description || null,
    categoryName: row.billItem?.category?.name || null,
    amount: Number(row.amount) || 0
});

const mapStudentBillItem = (row) => ({
    id: row.id,
    studentId: row.studentId,
    classBillId: row.classBillId,
    billItemId: row.billItemId,
    name: row.billItem?.name || 'Unknown item',
    categoryName: row.billItem?.category?.name || null,
    note: row.note,
    amount: Number(row.amount) || 0
});

const billItemInclude = {
    billItem: {
        include: {
            category: { select: { name: true } }
        }
    }
};

const getFullClassBill = async (adminId, billId) => {
    const bill = await prisma.classBill.findFirst({
        where: { id: billId, adminId },
        include: {
            class: {
                select: {
                    id: true,
                    name: true,
                    level: true,
                    section: true
                }
            },
            items: {
                include: billItemInclude,
                orderBy: { createdAt: 'asc' }
            }
        }
    });

    if (!bill) return null;

    const items = bill.items.map(mapClassBillItem);

    return {
        ...bill,
        items,
        itemCount: items.length,
        totalAmount: sumAmounts(items)
    };
};

// ============================================================
// TEACHER CLASS ACCESS
// ============================================================

const getTeacherId = (req) =>
    toInt(
        req.user?.teacherId ||
        req.user?.id ||
        req.user?.userId
    );

const teacherCanAccessClass = async (req, classId) => {
    if (isAdminRole(req)) return true;
    if (!isTeacherRole(req)) return false;

    const teacherId = getTeacherId(req);

    if (!teacherId) return false;

    // First check the class's directly assigned class teacher.
    const klass = await prisma.class.findFirst({
        where: {
            id: classId,
            adminId: req.adminId
        },
        select: {
            id: true,
            teacherId: true
        }
    });

    if (!klass) return false;

    if (Number(klass.teacherId) === teacherId) {
        return true;
    }

    // Also allow a teacher assigned to the class through
    // the existing TeacherAssignment model.
    const assignment = await prisma.teacherAssignment.findFirst({
        where: {
            teacherId,
            classId
        },
        select: { id: true }
    });

    return Boolean(assignment);
};

const authorizeBillAccess = async (req, bill) => {
    if (!bill || bill.adminId !== req.adminId) return false;

    if (isAdminRole(req)) return true;

    if (!isTeacherRole(req)) return false;

    return teacherCanAccessClass(req, bill.classId);
};

const getBillForTeacherOrAdmin = async (req, billId) => {
    const bill = await prisma.classBill.findFirst({
        where: {
            id: billId,
            adminId: req.adminId
        }
    });

    if (!bill) return { error: 'not-found' };

    const allowed = await authorizeBillAccess(req, bill);

    if (!allowed) return { error: 'forbidden' };

    return { bill };
};

// ============================================================
// STUDENT BILL CALCULATION
// ============================================================

// A StudentBillItem whose billItemId matches a ClassBillItem
// is an override of that shared item for that student.
//
// A StudentBillItem without a matching ClassBillItem remains
// an additional personal charge.

const calculateStudentBill = (
    classRows,
    personalRows
) => {
    const personalByBillItem = new Map(
        personalRows.map((row) => [
            row.billItemId,
            row
        ])
    );

    const sharedBillItemIds = new Set(
        classRows.map((row) => row.billItemId)
    );

    const classItems = classRows.map((row) => {
        const override = personalByBillItem.get(row.billItemId);

        const base = mapClassBillItem(row);

        if (!override) {
            return {
                ...base,
                isAdjusted: false,
                originalAmount: base.amount,
                adjustmentId: null,
                adjustmentNote: null
            };
        }

        return {
            ...base,
            amount: Number(override.amount) || 0,
            isAdjusted: true,
            originalAmount: Number(row.amount) || 0,
            adjustmentId: override.id,
            adjustmentNote: override.note || null
        };
    });

    const additionalPersonalItems = personalRows
        .filter((row) => !sharedBillItemIds.has(row.billItemId))
        .map(mapStudentBillItem);

    const adjustments = personalRows
        .filter((row) => sharedBillItemIds.has(row.billItemId))
        .map((row) => ({
            ...mapStudentBillItem(row),
            isAdjustment: true
        }));

    const classTotal = sumAmounts(classItems);
    const personalTotal = sumAmounts(additionalPersonalItems);

    return {
        classItems,
        personalItems: additionalPersonalItems,
        adjustments,
        classTotal,
        personalTotal,
        grandTotal: classTotal + personalTotal
    };
};

const getStudentBillRows = async (studentId, classBillId) => {
    const [classRows, personalRows] = await Promise.all([
        prisma.classBillItem.findMany({
            where: { classBillId },
            include: billItemInclude,
            orderBy: { createdAt: 'asc' }
        }),

        prisma.studentBillItem.findMany({
            where: {
                studentId,
                classBillId
            },
            include: billItemInclude,
            orderBy: { createdAt: 'asc' }
        })
    ]);

    return calculateStudentBill(classRows, personalRows);
};

// ============================================================
// TEACHER BILL ROUTES
//
// These routes are registered BEFORE the admin-only guard.
// Teachers can only access their assigned classes.
// ============================================================

// GET students and their effective bills for an assigned class.
router.get(
    '/teacher/class-bills/:id/students',
    async (req, res) => {
        try {
            if (!isTeacherRole(req) && !isAdminRole(req)) {
                return res.status(403).json({
                    success: false,
                    message: 'Teacher or Admin access required'
                });
            }

            const billId = toInt(req.params.id);

            if (!billId) {
                return badRequest(res, 'Invalid class bill id');
            }

            const result = await getBillForTeacherOrAdmin(
                req,
                billId
            );

            if (result.error === 'not-found') {
                return notFound(res, 'Class bill not found');
            }

            if (result.error === 'forbidden') {
                return res.status(403).json({
                    success: false,
                    message: 'You are not assigned to this class'
                });
            }

            const bill = result.bill;

            const [classRows, students] = await Promise.all([
                prisma.classBillItem.findMany({
                    where: { classBillId: bill.id },
                    include: billItemInclude,
                    orderBy: { createdAt: 'asc' }
                }),

                prisma.student.findMany({
                    where: {
                        adminId: req.adminId,
                        classId: bill.classId,
                        isDeleted: false
                    },
                    select: {
                        id: true,
                        firstName: true,
                        lastName: true,
                        admissionNumber: true,
                        gender: true,
                        owingFees: true,
                        feesAccessGranted: true,
                        studentBillItems: {
                            where: { classBillId: bill.id },
                            include: billItemInclude,
                            orderBy: { createdAt: 'asc' }
                        }
                    },
                    orderBy: [
                        { firstName: 'asc' },
                        { lastName: 'asc' }
                    ]
                })
            ]);

            const data = students.map((student) => {
                const calculated = calculateStudentBill(
                    classRows,
                    student.studentBillItems
                );

                return {
                    id: student.id,
                    fullName:
                        `${student.firstName || ''} ${student.lastName || ''}`
                            .trim(),
                    firstName: student.firstName,
                    lastName: student.lastName,
                    admissionNumber: student.admissionNumber,
                    gender: student.gender,
                    owingFees: student.owingFees,
                    feesAccessGranted: student.feesAccessGranted,

                    classItems: calculated.classItems,
                    personalItems: calculated.personalItems,
                    adjustments: calculated.adjustments,

                    classTotal: calculated.classTotal,
                    personalTotal: calculated.personalTotal,
                    grandTotal: calculated.grandTotal,

                    personalItemsCount:
                        calculated.personalItems.length,

                    adjustedItemsCount:
                        calculated.adjustments.length
                };
            });

            return res.json({
                success: true,
                data: {
                    classBillId: bill.id,
                    classId: bill.classId,
                    sessionId: bill.sessionId,
                    termId: bill.termId,
                    sessionName: bill.sessionName,
                    termName: bill.termName,
                    students: data,
                    studentCount: data.length
                }
            });
        } catch (error) {
            return fail(
                res,
                error,
                'Failed to load assigned class students'
            );
        }
    }
);

// INDIVIDUAL STUDENT ADJUSTMENT
//
// PUT /bills/teacher/class-bills/:id/student-adjustments
//
// Body:
// {
//   "studentId": 12,
//   "billItemId": 5,
//   "amount": 10000,
//   "note": "Approved reduced payment"
// }
//
// Set amount to 0 to waive the item.

router.put(
    '/teacher/class-bills/:id/student-adjustments',
    async (req, res) => {
        try {
            if (!isTeacherRole(req) && !isAdminRole(req)) {
                return res.status(403).json({
                    success: false,
                    message: 'Teacher or Admin access required'
                });
            }

            const billId = toInt(req.params.id);
            const studentId = toInt(req.body.studentId);
            const billItemId = toInt(req.body.billItemId);
            const { amount, note } = req.body;

            if (!billId) {
                return badRequest(res, 'Invalid class bill id');
            }

            if (!studentId) {
                return badRequest(res, 'studentId is required');
            }

            if (!billItemId) {
                return badRequest(res, 'billItemId is required');
            }

            if (!validAmount(amount)) {
                return badRequest(
                    res,
                    'A valid non-negative amount is required'
                );
            }

            const result = await getBillForTeacherOrAdmin(
                req,
                billId
            );

            if (result.error === 'not-found') {
                return notFound(res, 'Class bill not found');
            }

            if (result.error === 'forbidden') {
                return res.status(403).json({
                    success: false,
                    message: 'You are not assigned to this class'
                });
            }

            const bill = result.bill;

            const [student, classItem] = await Promise.all([
                prisma.student.findFirst({
                    where: {
                        id: studentId,
                        adminId: req.adminId,
                        classId: bill.classId,
                        isDeleted: false
                    }
                }),

                prisma.classBillItem.findFirst({
                    where: {
                        classBillId: bill.id,
                        billItemId
                    }
                })
            ]);

            if (!student) {
                return notFound(
                    res,
                    'Student not found in this class'
                );
            }

            if (!classItem) {
                return badRequest(
                    res,
                    'The selected item is not part of this class bill'
                );
            }

            const existing = await prisma.studentBillItem.findFirst({
                where: {
                    adminId: req.adminId,
                    studentId,
                    classBillId: bill.id,
                    billItemId
                }
            });

            let saved;

            if (existing) {
                saved = await prisma.studentBillItem.update({
                    where: { id: existing.id },
                    data: {
                        amount: Number(amount),
                        note: note !== undefined
                            ? (note || null)
                            : existing.note
                    },
                    include: billItemInclude
                });
            } else {
                saved = await prisma.studentBillItem.create({
                    data: {
                        adminId: req.adminId,
                        studentId,
                        classBillId: bill.id,
                        billItemId,
                        amount: Number(amount),
                        note: note || null
                    },
                    include: billItemInclude
                });
            }

            const calculated = await getStudentBillRows(
                studentId,
                bill.id
            );

            return res.json({
                success: true,
                message: Number(amount) === 0
                    ? 'Bill item waived for this student'
                    : 'Student bill amount adjusted successfully',
                data: {
                    adjustment: mapStudentBillItem(saved),
                    classItems: calculated.classItems,
                    personalItems: calculated.personalItems,
                    adjustments: calculated.adjustments,
                    classTotal: calculated.classTotal,
                    personalTotal: calculated.personalTotal,
                    grandTotal: calculated.grandTotal
                }
            });
        } catch (error) {
            return fail(
                res,
                error,
                'Failed to adjust student bill'
            );
        }
    }
);

// BULK STUDENT ADJUSTMENT
//
// PUT /bills/teacher/class-bills/:id/student-adjustments/bulk
//
// Body:
// {
//   "studentIds": [12, 13, 14],
//   "billItemId": 5,
//   "amount": 10000,
//   "note": "Approved group adjustment"
// }
//
// All selected students receive the same final amount.

router.put(
    '/teacher/class-bills/:id/student-adjustments/bulk',
    async (req, res) => {
        try {
            if (!isTeacherRole(req) && !isAdminRole(req)) {
                return res.status(403).json({
                    success: false,
                    message: 'Teacher or Admin access required'
                });
            }

            const billId = toInt(req.params.id);
            const billItemId = toInt(req.body.billItemId);
            const { studentIds, amount, note } = req.body;

            if (!billId) {
                return badRequest(res, 'Invalid class bill id');
            }

            if (!billItemId) {
                return badRequest(res, 'billItemId is required');
            }

            if (!Array.isArray(studentIds) || !studentIds.length) {
                return badRequest(
                    res,
                    'Select at least one student'
                );
            }

            if (!validAmount(amount)) {
                return badRequest(
                    res,
                    'A valid non-negative amount is required'
                );
            }

            const ids = [
                ...new Set(studentIds.map(toInt).filter(Boolean))
            ];

            if (!ids.length || ids.length !== studentIds.length) {
                return badRequest(
                    res,
                    'One or more student IDs are invalid'
                );
            }

            const result = await getBillForTeacherOrAdmin(
                req,
                billId
            );

            if (result.error === 'not-found') {
                return notFound(res, 'Class bill not found');
            }

            if (result.error === 'forbidden') {
                return res.status(403).json({
                    success: false,
                    message: 'You are not assigned to this class'
                });
            }

            const bill = result.bill;

            const classItem = await prisma.classBillItem.findFirst({
                where: {
                    classBillId: bill.id,
                    billItemId
                }
            });

            if (!classItem) {
                return badRequest(
                    res,
                    'The selected item is not part of this class bill'
                );
            }

            const students = await prisma.student.findMany({
                where: {
                    id: { in: ids },
                    adminId: req.adminId,
                    classId: bill.classId,
                    isDeleted: false
                },
                select: { id: true }
            });

            if (students.length !== ids.length) {
                return badRequest(
                    res,
                    'One or more selected students do not belong to this class'
                );
            }

            // Use a transaction so the bulk operation succeeds
            // or fails as one unit.
            const savedRows = await prisma.$transaction(
                ids.map((studentId) =>
                    prisma.studentBillItem.upsert({
                        where: {
                            studentId_classBillId_billItemId: {
                                studentId,
                                classBillId: bill.id,
                                billItemId
                            }
                        },
                        create: {
                            adminId: req.adminId,
                            studentId,
                            classBillId: bill.id,
                            billItemId,
                            amount: Number(amount),
                            note: note || null
                        },
                        update: {
                            amount: Number(amount),
                            note: note || null
                        }
                    })
                )
            );

            return res.json({
                success: true,
                message: Number(amount) === 0
                    ? 'Bill item waived for all selected students'
                    : 'Bulk student bill adjustment completed',
                data: {
                    classBillId: bill.id,
                    billItemId,
                    amount: Number(amount),
                    studentsUpdated: savedRows.length,
                    studentIds: ids
                }
            });
        } catch (error) {
            return fail(
                res,
                error,
                'Failed to apply bulk student bill adjustment'
            );
        }
    }
);

// ============================================================
// REMOVE STUDENT BILL ADJUSTMENT
//
// DELETE /bills/teacher/class-bills/:id/student-adjustments
//
// Body:
// {
//   "studentId": 12,
//   "billItemId": 5
// }
//
// Or several students at once:
// {
//   "studentIds": [12, 13],
//   "billItemId": 5
// }
//
// Deleting the StudentBillItem override restores the shared
// class bill amount for the selected student(s). Personal
// charges without a matching class item are not touched.

router.delete(
    '/teacher/class-bills/:id/student-adjustments',
    async (req, res) => {
        try {
            if (!isTeacherRole(req) && !isAdminRole(req)) {
                return res.status(403).json({
                    success: false,
                    message: 'Teacher or Admin access required'
                });
            }

            const billId = toInt(req.params.id);
            const billItemId = toInt(req.body.billItemId);

            if (!billId) {
                return badRequest(res, 'Invalid class bill id');
            }

            if (!billItemId) {
                return badRequest(res, 'billItemId is required');
            }

            // Accept one studentId or a studentIds array —
            // the frontend sends both shapes.
            const rawIds = Array.isArray(req.body.studentIds)
                ? req.body.studentIds
                : [req.body.studentId];

            const studentIds = [
                ...new Set(rawIds.map(toInt).filter(Boolean))
            ];

            if (!studentIds.length) {
                return badRequest(res, 'studentId is required');
            }

            const result = await getBillForTeacherOrAdmin(
                req,
                billId
            );

            if (result.error === 'not-found') {
                return notFound(res, 'Class bill not found');
            }

            if (result.error === 'forbidden') {
                return res.status(403).json({
                    success: false,
                    message: 'You are not assigned to this class'
                });
            }

            const bill = result.bill;

            const [classItem, students] = await Promise.all([
                prisma.classBillItem.findFirst({
                    where: {
                        classBillId: bill.id,
                        billItemId
                    }
                }),

                prisma.student.findMany({
                    where: {
                        id: { in: studentIds },
                        adminId: req.adminId,
                        classId: bill.classId,
                        isDeleted: false
                    },
                    select: { id: true }
                })
            ]);

            if (!classItem) {
                return badRequest(
                    res,
                    'The selected item is not part of this class bill'
                );
            }

            if (students.length !== studentIds.length) {
                return badRequest(
                    res,
                    'One or more selected students do not belong to this class'
                );
            }

            // Delete only the rows that override a shared class
            // bill item. deleteMany is used so a missing row is
            // reported as count 0 instead of throwing.
            const removedRows = await prisma.$transaction(
                studentIds.map((studentId) =>
                    prisma.studentBillItem.deleteMany({
                        where: {
                            adminId: req.adminId,
                            studentId,
                            classBillId: bill.id,
                            billItemId
                        }
                    })
                )
            );

            const removedCount = removedRows.reduce(
                (total, rows) => total + (rows.count || 0),
                0
            );

            if (!removedCount) {
                return notFound(
                    res,
                    'No adjustment exists for the selected student(s) yet'
                );
            }

            return res.json({
                success: true,
                message:
                    'Adjustment removed. The original class bill amount applies again.',
                data: {
                    classBillId: bill.id,
                    billItemId,
                    studentsUpdated: removedCount,
                    studentIds
                }
            });
        } catch (error) {
            return fail(
                res,
                error,
                'Failed to remove student bill adjustment'
            );
        }
    }
);

// ============================================================
// ADMIN-ONLY ROUTES
//
// Everything below this point retains the existing admin-only
// access restriction.
// ============================================================

router.use(adminOnly);

// ============================================================
// BILL CATEGORIES
// ============================================================

router.get('/categories', async (req, res) => {
    try {
        const categories = await prisma.billCategory.findMany({
            where: { adminId: req.adminId },
            include: {
                _count: { select: { items: true } }
            },
            orderBy: { name: 'asc' }
        });

        return res.json({
            success: true,
            data: categories
        });
    } catch (error) {
        return fail(res, error, 'Failed to load bill categories');
    }
});

router.post('/categories', async (req, res) => {
    try {
        const { name, description } = req.body;

        if (!name || !String(name).trim()) {
            return badRequest(res, 'Category name is required');
        }

        const cleanName = String(name).trim();

        const existing = await prisma.billCategory.findFirst({
            where: {
                adminId: req.adminId,
                name: cleanName
            }
        });

        if (existing) {
            return badRequest(
                res,
                'A category with this name already exists'
            );
        }

        const category = await prisma.billCategory.create({
            data: {
                adminId: req.adminId,
                name: cleanName,
                description: description || null
            }
        });

        return res.status(201).json({
            success: true,
            message: 'Category created',
            data: category
        });
    } catch (error) {
        return fail(res, error, 'Failed to create category');
    }
});

router.put('/categories/:id', async (req, res) => {
    try {
        const id = toInt(req.params.id);

        if (!id) return badRequest(res, 'Invalid category id');

        const category = await prisma.billCategory.findFirst({
            where: { id, adminId: req.adminId }
        });

        if (!category) return notFound(res, 'Category not found');

        const { name, description, isActive } = req.body;

        if (
            name &&
            String(name).trim() &&
            String(name).trim() !== category.name
        ) {
            const duplicate = await prisma.billCategory.findFirst({
                where: {
                    adminId: req.adminId,
                    name: String(name).trim()
                }
            });

            if (duplicate) {
                return badRequest(
                    res,
                    'A category with this name already exists'
                );
            }
        }

        const updated = await prisma.billCategory.update({
            where: { id: category.id },
            data: {
                name: name !== undefined
                    ? String(name).trim()
                    : category.name,
                description: description !== undefined
                    ? (description || null)
                    : category.description,
                isActive: isActive !== undefined
                    ? Boolean(isActive)
                    : category.isActive
            }
        });

        return res.json({
            success: true,
            message: 'Category updated',
            data: updated
        });
    } catch (error) {
        return fail(res, error, 'Failed to update category');
    }
});

router.delete('/categories/:id', async (req, res) => {
    try {
        const id = toInt(req.params.id);

        if (!id) return badRequest(res, 'Invalid category id');

        const category = await prisma.billCategory.findFirst({
            where: { id, adminId: req.adminId }
        });

        if (!category) return notFound(res, 'Category not found');

        await prisma.billCategory.delete({
            where: { id: category.id }
        });

        return res.json({
            success: true,
            message: 'Category and all its bill items deleted'
        });
    } catch (error) {
        return fail(res, error, 'Failed to delete category');
    }
});

// ============================================================
// BILL ITEMS LIBRARY
// ============================================================

router.get('/items', async (req, res) => {
    try {
        const where = { adminId: req.adminId };

        if (req.query.categoryId) {
            const categoryId = toInt(req.query.categoryId);

            if (!categoryId) {
                return badRequest(res, 'Invalid category id');
            }

            where.categoryId = categoryId;
        }

        const items = await prisma.billItem.findMany({
            where,
            include: {
                category: { select: { name: true } }
            },
            orderBy: { name: 'asc' }
        });

        return res.json({
            success: true,
            data: items.map(mapBillItem)
        });
    } catch (error) {
        return fail(res, error, 'Failed to load bill items');
    }
});

router.post('/items', async (req, res) => {
    try {
        const {
            categoryId,
            name,
            description,
            defaultAmount
        } = req.body;

        const catId = toInt(categoryId);

        if (!catId) {
            return badRequest(res, 'categoryId is required');
        }

        if (!name || !String(name).trim()) {
            return badRequest(res, 'Item name is required');
        }

        if (
            defaultAmount !== undefined &&
            defaultAmount !== null &&
            defaultAmount !== '' &&
            !validAmount(defaultAmount)
        ) {
            return badRequest(res, 'Invalid default amount');
        }

        const category = await prisma.billCategory.findFirst({
            where: {
                id: catId,
                adminId: req.adminId
            }
        });

        if (!category) return notFound(res, 'Category not found');

        const cleanName = String(name).trim();

        const existing = await prisma.billItem.findFirst({
            where: {
                adminId: req.adminId,
                categoryId: catId,
                name: cleanName
            }
        });

        if (existing) {
            return badRequest(
                res,
                'This item already exists in the category'
            );
        }

        const item = await prisma.billItem.create({
            data: {
                adminId: req.adminId,
                categoryId: catId,
                name: cleanName,
                description: description || null,
                defaultAmount:
                    defaultAmount !== undefined &&
                    defaultAmount !== null &&
                    defaultAmount !== ''
                        ? Number(defaultAmount)
                        : null
            },
            include: {
                category: { select: { name: true } }
            }
        });

        return res.status(201).json({
            success: true,
            message: 'Bill item created',
            data: mapBillItem(item)
        });
    } catch (error) {
        return fail(res, error, 'Failed to create bill item');
    }
});

router.put('/items/:id', async (req, res) => {
    try {
        const id = toInt(req.params.id);

        if (!id) return badRequest(res, 'Invalid item id');

        const item = await prisma.billItem.findFirst({
            where: { id, adminId: req.adminId }
        });

        if (!item) return notFound(res, 'Bill item not found');

        const {
            name,
            description,
            defaultAmount,
            isActive
        } = req.body;

        if (
            defaultAmount !== undefined &&
            defaultAmount !== null &&
            defaultAmount !== '' &&
            !validAmount(defaultAmount)
        ) {
            return badRequest(res, 'Invalid default amount');
        }

        const updated = await prisma.billItem.update({
            where: { id: item.id },
            data: {
                name:
                    name !== undefined && String(name).trim()
                        ? String(name).trim()
                        : item.name,
                description:
                    description !== undefined
                        ? (description || null)
                        : item.description,
                defaultAmount:
                    defaultAmount !== undefined
                        ? (
                            defaultAmount === '' ||
                            defaultAmount === null
                                ? null
                                : Number(defaultAmount)
                        )
                        : item.defaultAmount,
                isActive:
                    isActive !== undefined
                        ? Boolean(isActive)
                        : item.isActive
            },
            include: {
                category: { select: { name: true } }
            }
        });

        return res.json({
            success: true,
            message: 'Bill item updated',
            data: mapBillItem(updated)
        });
    } catch (error) {
        return fail(res, error, 'Failed to update bill item');
    }
});

router.delete('/items/:id', async (req, res) => {
    try {
        const id = toInt(req.params.id);

        if (!id) return badRequest(res, 'Invalid item id');

        const item = await prisma.billItem.findFirst({
            where: { id, adminId: req.adminId }
        });

        if (!item) return notFound(res, 'Bill item not found');

        await prisma.billItem.delete({
            where: { id: item.id }
        });

        return res.json({
            success: true,
            message: 'Bill item deleted (removed from all bills that used it)'
        });
    } catch (error) {
        return fail(res, error, 'Failed to delete bill item');
    }
});

// ============================================================
// CLASS BILLS
// ============================================================

router.get('/class-bills', async (req, res) => {
    try {
        const where = { adminId: req.adminId };

        if (req.query.sessionId) {
            where.sessionId = toInt(req.query.sessionId);
        }

        if (req.query.termId) {
            where.termId = toInt(req.query.termId);
        }

        if (req.query.classId) {
            where.classId = toInt(req.query.classId);
        }

        const bills = await prisma.classBill.findMany({
            where,
            include: {
                class: {
                    select: {
                        id: true,
                        name: true,
                        level: true,
                        section: true
                    }
                },
                items: {
                    include: billItemInclude
                }
            },
            orderBy: { createdAt: 'desc' }
        });

        const data = bills.map((bill) => {
            const items = bill.items.map(mapClassBillItem);

            return {
                id: bill.id,
                classId: bill.classId,
                sessionId: bill.sessionId,
                termId: bill.termId,
                schoolName: bill.schoolName,
                sessionName: bill.sessionName,
                termName: bill.termName,
                class: bill.class,
                itemCount: items.length,
                totalAmount: sumAmounts(items),
                createdAt: bill.createdAt
            };
        });

        return res.json({ success: true, data });
    } catch (error) {
        return fail(res, error, 'Failed to load class bills');
    }
});

router.post('/class-bills', async (req, res) => {
    try {
        const { classId, sessionId, termId } = req.body;

        const cId = toInt(classId);
        const sId = toInt(sessionId);
        const tId = toInt(termId);

        if (!cId || !sId || !tId) {
            return badRequest(
                res,
                'classId, sessionId and termId are required'
            );
        }

        const [klass, session, term] = await Promise.all([
            prisma.class.findFirst({
                where: { id: cId, adminId: req.adminId }
            }),
            prisma.session.findFirst({
                where: { id: sId, adminId: req.adminId }
            }),
            prisma.term.findFirst({
                where: { id: tId, adminId: req.adminId }
            })
        ]);

        if (!klass) return notFound(res, 'Class not found');
        if (!session) return notFound(res, 'Session not found');
        if (!term) return notFound(res, 'Term not found');

        if (term.sessionId !== session.id) {
            return badRequest(
                res,
                'The selected term does not belong to the selected session'
            );
        }

        const existing = await prisma.classBill.findFirst({
            where: {
                adminId: req.adminId,
                classId: cId,
                sessionId: sId,
                termId: tId
            }
        });

        if (existing) {
            return res.json({
                success: true,
                message: 'Class bill already exists for this term',
                data: await getFullClassBill(req.adminId, existing.id)
            });
        }

        const schoolName = await getSchoolName(req.adminId);

        const bill = await prisma.classBill.create({
            data: {
                adminId: req.adminId,
                classId: cId,
                sessionId: sId,
                termId: tId,
                schoolName,
                sessionName: session.name,
                termName: term.name
            }
        });

        return res.status(201).json({
            success: true,
            message: 'Class bill created',
            data: await getFullClassBill(req.adminId, bill.id)
        });
    } catch (error) {
        return fail(res, error, 'Failed to open class bill');
    }
});

router.get('/class-bills/:id', async (req, res) => {
    try {
        const id = toInt(req.params.id);

        if (!id) return badRequest(res, 'Invalid class bill id');

        const bill = await getFullClassBill(req.adminId, id);

        if (!bill) return notFound(res, 'Class bill not found');

        return res.json({ success: true, data: bill });
    } catch (error) {
        return fail(res, error, 'Failed to load class bill');
    }
});

router.delete('/class-bills/:id', async (req, res) => {
    try {
        const id = toInt(req.params.id);

        if (!id) return badRequest(res, 'Invalid class bill id');

        const bill = await prisma.classBill.findFirst({
            where: { id, adminId: req.adminId }
        });

        if (!bill) return notFound(res, 'Class bill not found');

        await prisma.classBill.delete({
            where: { id: bill.id }
        });

        return res.json({
            success: true,
            message: 'Class bill and all its items (including student extra items) deleted'
        });
    } catch (error) {
        return fail(res, error, 'Failed to delete class bill');
    }
});

// Add an item from the library to the class bill.
router.post('/class-bills/:id/items', async (req, res) => {
    try {
        const billId = toInt(req.params.id);

        if (!billId) {
            return badRequest(res, 'Invalid class bill id');
        }

        const bill = await prisma.classBill.findFirst({
            where: {
                id: billId,
                adminId: req.adminId
            }
        });

        if (!bill) return notFound(res, 'Class bill not found');

        const { billItemId, amount } = req.body;
        const itemId = toInt(billItemId);

        if (!itemId) {
            return badRequest(res, 'billItemId is required');
        }

        if (!validAmount(amount)) {
            return badRequest(res, 'A valid amount is required');
        }

        const libraryItem = await prisma.billItem.findFirst({
            where: {
                id: itemId,
                adminId: req.adminId
            }
        });

        if (!libraryItem) {
            return notFound(res, 'Bill item not found in library');
        }

        const duplicate = await prisma.classBillItem.findFirst({
            where: {
                classBillId: bill.id,
                billItemId: itemId
            }
        });

        if (duplicate) {
            return badRequest(
                res,
                'This item is already on the class bill'
            );
        }

        await prisma.classBillItem.create({
            data: {
                adminId: req.adminId,
                classBillId: bill.id,
                billItemId: itemId,
                amount: Number(amount)
            }
        });

        return res.status(201).json({
            success: true,
            message: 'Item added to class bill',
            data: await getFullClassBill(req.adminId, bill.id)
        });
    } catch (error) {
        return fail(res, error, 'Failed to add item to class bill');
    }
});

router.put('/class-bill-items/:id', async (req, res) => {
    try {
        const id = toInt(req.params.id);

        if (!id) {
            return badRequest(res, 'Invalid class bill item id');
        }

        const row = await prisma.classBillItem.findFirst({
            where: {
                id,
                adminId: req.adminId
            }
        });

        if (!row) {
            return notFound(res, 'Class bill item not found');
        }

        const { amount } = req.body;

        if (!validAmount(amount)) {
            return badRequest(res, 'A valid amount is required');
        }

        const updated = await prisma.classBillItem.update({
            where: { id: row.id },
            data: { amount: Number(amount) }
        });

        return res.json({
            success: true,
            message: 'Amount updated',
            data: updated
        });
    } catch (error) {
        return fail(res, error, 'Failed to update class bill item');
    }
});

router.delete('/class-bill-items/:id', async (req, res) => {
    try {
        const id = toInt(req.params.id);

        if (!id) {
            return badRequest(res, 'Invalid class bill item id');
        }

        const row = await prisma.classBillItem.findFirst({
            where: {
                id,
                adminId: req.adminId
            }
        });

        if (!row) {
            return notFound(res, 'Class bill item not found');
        }

        await prisma.classBillItem.delete({
            where: { id: row.id }
        });

        return res.json({
            success: true,
            message: 'Item removed from class bill'
        });
    } catch (error) {
        return fail(res, error, 'Failed to remove class bill item');
    }
});

// ============================================================
// CLASS BILL STUDENTS
//
// Admin endpoint retained.
// Returns effective class items and personal charges.
// ============================================================

router.get('/class-bills/:id/students', async (req, res) => {
    try {
        const billId = toInt(req.params.id);

        if (!billId) {
            return badRequest(res, 'Invalid class bill id');
        }

        const bill = await prisma.classBill.findFirst({
            where: {
                id: billId,
                adminId: req.adminId
            }
        });

        if (!bill) return notFound(res, 'Class bill not found');

        const [classRows, students] = await Promise.all([
            prisma.classBillItem.findMany({
                where: { classBillId: bill.id },
                include: billItemInclude,
                orderBy: { createdAt: 'asc' }
            }),

            prisma.student.findMany({
                where: {
                    adminId: req.adminId,
                    classId: bill.classId,
                    isDeleted: false
                },
                select: {
                    id: true,
                    firstName: true,
                    lastName: true,
                    admissionNumber: true,
                    gender: true,
                    owingFees: true,
                    feesAccessGranted: true,
                    studentBillItems: {
                        where: { classBillId: bill.id },
                        include: billItemInclude
                    }
                },
                orderBy: [
                    { firstName: 'asc' },
                    { lastName: 'asc' }
                ]
            })
        ]);

        const data = students.map((student) => {
            const calculated = calculateStudentBill(
                classRows,
                student.studentBillItems
            );

            return {
                id: student.id,
                fullName:
                    `${student.firstName || ''} ${student.lastName || ''}`
                        .trim(),
                admissionNumber: student.admissionNumber,
                gender: student.gender,
                owingFees: student.owingFees,
                feesAccessGranted: student.feesAccessGranted,

                classItems: calculated.classItems,
                personalItems: calculated.personalItems,
                adjustments: calculated.adjustments,

                personalItemsCount: calculated.personalItems.length,
                adjustedItemsCount: calculated.adjustments.length,

                classTotal: calculated.classTotal,
                personalTotal: calculated.personalTotal,
                grandTotal: calculated.grandTotal
            };
        });

        return res.json({ success: true, data });
    } catch (error) {
        return fail(res, error, 'Failed to load class students');
    }
});

// ============================================================
// STUDENT BILL SUMMARY
// ============================================================

const buildStudentBillData = async (student, classBill) => {
    if (!classBill) {
        return {
            hasBill: false,
            message:
                'No class bill has been created for this student\'s class for the selected session and term yet.',
            student: {
                id: student.id,
                firstName: student.firstName,
                lastName: student.lastName,
                admissionNumber: student.admissionNumber
            },
            schoolName: null,
            sessionName: null,
            termName: null,
            classItems: [],
            personalItems: [],
            adjustments: [],
            classTotal: 0,
            personalTotal: 0,
            grandTotal: 0
        };
    }

    const [klass, calculated] = await Promise.all([
        prisma.class.findUnique({
            where: { id: classBill.classId },
            select: {
                id: true,
                name: true,
                level: true,
                section: true
            }
        }),

        getStudentBillRows(student.id, classBill.id)
    ]);

    return {
        hasBill: true,
        schoolName: classBill.schoolName,
        sessionName: classBill.sessionName,
        termName: classBill.termName,
        class: klass,
        student: {
            id: student.id,
            firstName: student.firstName,
            lastName: student.lastName,
            admissionNumber: student.admissionNumber,
            owingFees: student.owingFees,
            feesAccessGranted: student.feesAccessGranted
        },
        classItems: calculated.classItems,
        personalItems: calculated.personalItems,
        adjustments: calculated.adjustments,
        classTotal: calculated.classTotal,
        personalTotal: calculated.personalTotal,
        grandTotal: calculated.grandTotal
    };
};

router.get('/students/:studentId/bill', async (req, res) => {
    try {
        const studentId = toInt(req.params.studentId);

        if (!studentId) {
            return badRequest(res, 'Invalid student id');
        }

        const student = await prisma.student.findFirst({
            where: {
                id: studentId,
                adminId: req.adminId,
                isDeleted: false
            }
        });

        if (!student) return notFound(res, 'Student not found');

        let classBill = null;

        if (req.query.classBillId) {
            const classBillId = toInt(req.query.classBillId);

            if (!classBillId) {
                return badRequest(res, 'Invalid class bill id');
            }

            classBill = await prisma.classBill.findFirst({
                where: {
                    id: classBillId,
                    adminId: req.adminId
                }
            });
        } else {
            const where = {
                adminId: req.adminId,
                classId: student.classId
            };

            if (req.query.termId) {
                where.termId = toInt(req.query.termId);
            } else if (req.query.sessionId) {
                where.sessionId = toInt(req.query.sessionId);
            }

            classBill = await prisma.classBill.findFirst({
                where,
                orderBy: { createdAt: 'desc' }
            });
        }

        if (
            classBill &&
            student.classId &&
            classBill.classId !== student.classId
        ) {
            return badRequest(
                res,
                'This class bill does not belong to the student\'s class'
            );
        }

        const data = await buildStudentBillData(
            student,
            classBill
        );

        return res.json({ success: true, data });
    } catch (error) {
        return fail(res, error, 'Failed to load student bill');
    }
});

// Add a personal item to one student's bill.
// If the item is already on the class bill, this record is
// treated as a student-specific override.
router.post('/students/:studentId/bill-items', async (req, res) => {
    try {
        const studentId = toInt(req.params.studentId);

        if (!studentId) {
            return badRequest(res, 'Invalid student id');
        }

        const student = await prisma.student.findFirst({
            where: {
                id: studentId,
                adminId: req.adminId,
                isDeleted: false
            }
        });

        if (!student) return notFound(res, 'Student not found');

        const {
            classBillId,
            billItemId,
            amount,
            note
        } = req.body;

        const billId = toInt(classBillId);
        const itemId = toInt(billItemId);

        if (!billId) {
            return badRequest(res, 'classBillId is required');
        }

        if (!itemId) {
            return badRequest(res, 'billItemId is required');
        }

        if (!validAmount(amount)) {
            return badRequest(res, 'A valid amount is required');
        }

        const classBill = await prisma.classBill.findFirst({
            where: {
                id: billId,
                adminId: req.adminId
            }
        });

        if (!classBill) {
            return notFound(res, 'Class bill not found');
        }

        if (student.classId !== classBill.classId) {
            return badRequest(
                res,
                'This student does not belong to the class on this bill'
            );
        }

        const libraryItem = await prisma.billItem.findFirst({
            where: {
                id: itemId,
                adminId: req.adminId
            }
        });

        if (!libraryItem) {
            return notFound(res, 'Bill item not found in library');
        }

        const duplicate = await prisma.studentBillItem.findFirst({
            where: {
                studentId: student.id,
                classBillId: classBill.id,
                billItemId: itemId
            }
        });

        if (duplicate) {
            return badRequest(
                res,
                'This item is already on the student\'s bill for this term'
            );
        }

        const created = await prisma.studentBillItem.create({
            data: {
                adminId: req.adminId,
                classBillId: classBill.id,
                studentId: student.id,
                billItemId: itemId,
                amount: Number(amount),
                note: note || null
            },
            include: billItemInclude
        });

        return res.status(201).json({
            success: true,
            message: 'Item added to student bill',
            data: mapStudentBillItem(created)
        });
    } catch (error) {
        return fail(res, error, 'Failed to add item to student bill');
    }
});

router.put('/student-bill-items/:id', async (req, res) => {
    try {
        const id = toInt(req.params.id);

        if (!id) {
            return badRequest(res, 'Invalid student bill item id');
        }

        const row = await prisma.studentBillItem.findFirst({
            where: {
                id,
                adminId: req.adminId
            }
        });

        if (!row) {
            return notFound(res, 'Student bill item not found');
        }

        const { amount, note } = req.body;

        if (
            amount !== undefined &&
            !validAmount(amount)
        ) {
            return badRequest(res, 'A valid amount is required');
        }

        const updated = await prisma.studentBillItem.update({
            where: { id: row.id },
            data: {
                amount: amount !== undefined
                    ? Number(amount)
                    : row.amount,
                note: note !== undefined
                    ? (note || null)
                    : row.note
            },
            include: billItemInclude
        });

        return res.json({
            success: true,
            message: 'Student bill item updated',
            data: mapStudentBillItem(updated)
        });
    } catch (error) {
        return fail(res, error, 'Failed to update student bill item');
    }
});

router.delete('/student-bill-items/:id', async (req, res) => {
    try {
        const id = toInt(req.params.id);

        if (!id) {
            return badRequest(res, 'Invalid student bill item id');
        }

        const row = await prisma.studentBillItem.findFirst({
            where: {
                id,
                adminId: req.adminId
            }
        });

        if (!row) {
            return notFound(res, 'Student bill item not found');
        }

        await prisma.studentBillItem.delete({
            where: { id: row.id }
        });

        return res.json({
            success: true,
            message:
                'Student bill item removed. If it was an adjustment, the original class bill amount now applies again.'
        });
    } catch (error) {
        return fail(res, error, 'Failed to remove student bill item');
    }
});

// ============================================================
// PRINT / PDF CLASS BILLS REPORT
// ============================================================

router.get('/reports/class-bills', async (req, res) => {
    try {
        const sessionId = toInt(req.query.sessionId);
        const termId = toInt(req.query.termId);
        const classId = req.query.classId
            ? toInt(req.query.classId)
            : null;

        if (!sessionId) {
            return badRequest(res, 'A valid sessionId is required');
        }

        if (!termId) {
            return badRequest(res, 'A valid termId is required');
        }

        if (req.query.classId && !classId) {
            return badRequest(res, 'Invalid classId');
        }

        const [session, term] = await Promise.all([
            prisma.session.findFirst({
                where: {
                    id: sessionId,
                    adminId: req.adminId
                }
            }),
            prisma.term.findFirst({
                where: {
                    id: termId,
                    adminId: req.adminId
                }
            })
        ]);

        if (!session) return notFound(res, 'Session not found');
        if (!term) return notFound(res, 'Term not found');

        if (term.sessionId !== session.id) {
            return badRequest(
                res,
                'The selected term does not belong to the selected session'
            );
        }

        if (classId) {
            const selectedClass = await prisma.class.findFirst({
                where: {
                    id: classId,
                    adminId: req.adminId
                }
            });

            if (!selectedClass) {
                return notFound(res, 'Class not found');
            }
        }

        const billWhere = {
            adminId: req.adminId,
            sessionId,
            termId
        };

        if (classId) billWhere.classId = classId;

        const bills = await prisma.classBill.findMany({
            where: billWhere,
            include: {
                class: {
                    select: {
                        id: true,
                        name: true,
                        level: true,
                        section: true
                    }
                },
                items: {
                    include: billItemInclude,
                    orderBy: { createdAt: 'asc' }
                }
            },
            orderBy: [
                { class: { name: 'asc' } },
                { createdAt: 'asc' }
            ]
        });

        const currentSchoolName = await getSchoolName(req.adminId);

        if (!bills.length) {
            return res.json({
                success: true,
                message:
                    'No class bills found for the selected session and term',
                data: {
                    schoolName: currentSchoolName,
                    session: {
                        id: session.id,
                        name: session.name
                    },
                    term: {
                        id: term.id,
                        name: term.name
                    },
                    generatedAt: new Date(),
                    reportType: classId
                        ? 'single-class'
                        : 'all-classes',
                    totals: {
                        classCount: 0,
                        studentCount: 0,
                        classItemCount: 0,
                        personalItemCount: 0,
                        allClassFees: 0,
                        allPersonalFees: 0,
                        grandTotal: 0
                    },
                    classes: []
                }
            });
        }

        const billIds = bills.map((bill) => bill.id);

        const classIds = [
            ...new Set(bills.map((bill) => bill.classId))
        ];

        const students = await prisma.student.findMany({
            where: {
                adminId: req.adminId,
                classId: { in: classIds },
                isDeleted: false
            },
            select: {
                id: true,
                classId: true,
                firstName: true,
                lastName: true,
                admissionNumber: true,
                gender: true,
                owingFees: true,
                feesAccessGranted: true,
                studentBillItems: {
                    where: {
                        classBillId: { in: billIds }
                    },
                    include: billItemInclude,
                    orderBy: { createdAt: 'asc' }
                }
            },
            orderBy: [
                { firstName: 'asc' },
                { lastName: 'asc' }
            ]
        });

        const classes = bills.map((bill) => {
            const classRows = bill.items;

            const classItems = classRows.map(mapClassBillItem);
            const sharedClassTotal = sumAmounts(classItems);

            const classStudents = students
                .filter((student) => student.classId === bill.classId)
                .map((student) => {
                    const personalRows =
                        student.studentBillItems.filter(
                            (row) => row.classBillId === bill.id
                        );

                    const calculated = calculateStudentBill(
                        classRows,
                        personalRows
                    );

                    return {
                        id: student.id,
                        firstName: student.firstName,
                        lastName: student.lastName,
                        fullName:
                            `${student.firstName || ''} ${student.lastName || ''}`
                                .trim(),
                        admissionNumber: student.admissionNumber,
                        gender: student.gender,
                        owingFees: student.owingFees,
                        feesAccessGranted: student.feesAccessGranted,

                        classItems: calculated.classItems,
                        personalItems: calculated.personalItems,
                        adjustments: calculated.adjustments,

                        classTotal: calculated.classTotal,
                        personalTotal: calculated.personalTotal,
                        grandTotal: calculated.grandTotal
                    };
                });

            const totalEffectiveClassFees = classStudents.reduce(
                (total, student) => total + student.classTotal,
                0
            );

            const totalPersonalFees = classStudents.reduce(
                (total, student) => total + student.personalTotal,
                0
            );

            const studentGrandTotal = classStudents.reduce(
                (total, student) => total + student.grandTotal,
                0
            );

            const personalItemCount = classStudents.reduce(
                (total, student) =>
                    total + student.personalItems.length,
                0
            );

            const adjustmentCount = classStudents.reduce(
                (total, student) =>
                    total + student.adjustments.length,
                0
            );

            return {
                classBillId: bill.id,
                classId: bill.classId,
                class: bill.class,

                schoolName: bill.schoolName || currentSchoolName,

                sessionId: bill.sessionId,
                sessionName: bill.sessionName || session.name,

                termId: bill.termId,
                termName: bill.termName || term.name,

                classItems,
                itemCount: classItems.length,

                // Shared amount before student-specific adjustments.
                sharedClassBillTotal: sharedClassTotal,

                // Effective shared charges after adjustments,
                // counted once for each student.
                classTotal: totalEffectiveClassFees,

                students: classStudents,
                studentCount: classStudents.length,

                personalItemCount,
                adjustmentCount,

                personalTotal: totalPersonalFees,
                grandTotal: studentGrandTotal,

                createdAt: bill.createdAt
            };
        });

        const studentCount = classes.reduce(
            (total, item) => total + item.studentCount,
            0
        );

        const allClassFees = classes.reduce(
            (total, item) => total + item.classTotal,
            0
        );

        const allPersonalFees = classes.reduce(
            (total, item) => total + item.personalTotal,
            0
        );

        const grandTotal = allClassFees + allPersonalFees;

        const classItemCount = classes.reduce(
            (total, item) => total + item.itemCount,
            0
        );

        const personalItemCount = classes.reduce(
            (total, item) => total + item.personalItemCount,
            0
        );

        const adjustmentCount = classes.reduce(
            (total, item) => total + item.adjustmentCount,
            0
        );

        return res.json({
            success: true,
            message: 'Class bills report loaded successfully',
            data: {
                schoolName:
                    bills[0]?.schoolName || currentSchoolName,

                session: {
                    id: session.id,
                    name: session.name
                },

                term: {
                    id: term.id,
                    name: term.name
                },

                generatedAt: new Date(),

                reportType: classId
                    ? 'single-class'
                    : 'all-classes',

                totals: {
                    classCount: classes.length,
                    studentCount,
                    classItemCount,
                    personalItemCount,
                    adjustmentCount,
                    allClassFees,
                    allPersonalFees,
                    grandTotal
                },

                classes
            }
        });
    } catch (error) {
        return fail(
            res,
            error,
            'Failed to generate class bills report'
        );
    }
});

// ============================================================
// SUMMARY
// ============================================================

router.get('/summary', async (req, res) => {
    try {
        const where = { adminId: req.adminId };

        if (req.query.sessionId) {
            where.sessionId = toInt(req.query.sessionId);
        }

        if (req.query.termId) {
            where.termId = toInt(req.query.termId);
        }

        const bills = await prisma.classBill.findMany({
            where,
            include: {
                class: {
                    select: {
                        id: true,
                        name: true,
                        level: true,
                        section: true
                    }
                },
                items: {
                    include: billItemInclude
                },
                studentBillItems: {
                    include: billItemInclude
                }
            },
            orderBy: { createdAt: 'desc' }
        });

        const classes = await Promise.all(
            bills.map(async (bill) => {
                const [students, classRows] = await Promise.all([
                    prisma.student.findMany({
                        where: {
                            adminId: req.adminId,
                            classId: bill.classId,
                            isDeleted: false
                        },
                        select: {
                            id: true,
                            studentBillItems: {
                                where: { classBillId: bill.id }
                            }
                        }
                    }),

                    prisma.classBillItem.findMany({
                        where: { classBillId: bill.id },
                        include: billItemInclude
                    })
                ]);

                let effectiveClassFees = 0;
                let personalFees = 0;
                let adjustedCount = 0;

                for (const student of students) {
                    const calculated = await getStudentBillRows(
                        student.id,
                        bill.id
                    );

                    effectiveClassFees += calculated.classTotal;
                    personalFees += calculated.personalTotal;
                    adjustedCount += calculated.adjustments.length;
                }

                return {
                    classBillId: bill.id,
                    class: bill.class,
                    schoolName: bill.schoolName,
                    sessionName: bill.sessionName,
                    termName: bill.termName,

                    itemCount: classRows.length,

                    // Original shared total for one student.
                    classTotal: sumAmounts(classRows),

                    // Effective total across all students.
                    effectiveClassFees,

                    studentsWithExtraItems:
                        new Set(
                            bill.studentBillItems.map(
                                (item) => item.studentId
                            )
                        ).size,

                    adjustedItemsCount: adjustedCount,
                    personalTotal: personalFees,

                    grandTotal:
                        effectiveClassFees + personalFees
                };
            })
        );

        const allClassFees = classes.reduce(
            (total, item) => total + item.effectiveClassFees,
            0
        );

        const allPersonalFees = classes.reduce(
            (total, item) => total + item.personalTotal,
            0
        );

        return res.json({
            success: true,
            data: {
                totals: {
                    classBills: classes.length,
                    allClassFees,
                    allPersonalFees,
                    grandTotal: allClassFees + allPersonalFees
                },
                classes
            }
        });
    } catch (error) {
        return fail(res, error, 'Failed to load bills summary');
    }
});


// Expose the existing bill builder for WhatsApp enquiries.
router.buildStudentBillData = buildStudentBillData;

module.exports = router;
