
// ============================================================
// routes/billRoutes.js
// SCHOOL BILLS MANAGEMENT
//
// All routes are school-scoped (adminId) and admin-only.
// Mounted at: /bills  (see api/index.js)
//
// EXISTING FEATURES RETAINED:
// - Bill categories
// - Bill items library (grouped by category)
// - Class bills per session + term
// - Personal bill items per student
// - Student bill summary (class items + personal items)
// - Class bills summary
//
// NEW FEATURE:
// - Complete class bills report for printing / PDF
// - All classes or one selected class
// - School name, session, term and class information
// - Every student in each class, including students without
//   personal extra items
// - Student names and admission numbers
// - Shared class bill items
// - Individual student personal bill items
// - Student totals, class totals and grand total
//
// REPORT ENDPOINT:
// GET /bills/reports/class-bills?sessionId=2&termId=3
// Optional: &classId=3
//
// ============================================================

const express = require('express');
const prisma = require('../config/db');
const { authenticateToken } = require('../middlewares/authMiddleware');

const router = express.Router();

// ------------------------------------------------------------
// AUTH - every bills route requires an authenticated ADMIN
// ------------------------------------------------------------

router.use(authenticateToken);

const resolveAdminId = (req) => {

    if (req.adminId) return req.adminId;

    if (req.admin && req.admin.id) return req.admin.id;

    if (req.user && req.user.adminId) return req.user.adminId;

    if (req.user && req.user.id) {
        const role = String(req.user.role || req.user.userType || '')
            .toLowerCase();

        if (role === 'admin') return req.user.id;
    }

    return null;
};

router.use((req, res, next) => {

    const adminId = resolveAdminId(req);

    if (!adminId) {
        return res.status(403).json({
            success: false,
            message: 'Admin access required'
        });
    }

    req.adminId = adminId;
    next();
});

// ------------------------------------------------------------
// HELPERS
// ------------------------------------------------------------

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

    if (error && error.code === 'P2002') {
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

const sumAmounts = (rows) =>
    rows.reduce((total, row) => total + (Number(row.amount) || 0), 0);

const getSchoolName = async (adminId) => {

    const siteInfo = await prisma.siteInformation.findFirst({
        where: { adminId }
    });

    if (siteInfo && siteInfo.schoolName) {
        return siteInfo.schoolName;
    }

    const admin = await prisma.admin.findUnique({
        where: { id: adminId }
    });

    return (admin && admin.schoolName) || 'School';
};

const mapBillItem = (item) => ({
    id: item.id,
    adminId: item.adminId,
    categoryId: item.categoryId,
    name: item.name,
    description: item.description,
    defaultAmount: item.defaultAmount,
    isActive: item.isActive,
    categoryName: item.category ? item.category.name : null,
    createdAt: item.createdAt
});

const mapClassBillItem = (row) => ({
    id: row.id,
    classBillId: row.classBillId,
    billItemId: row.billItemId,
    name: row.billItem ? row.billItem.name : 'Unknown item',
    description: row.billItem ? row.billItem.description : null,
    categoryName:
        row.billItem && row.billItem.category
            ? row.billItem.category.name
            : null,
    amount: row.amount
});

const mapStudentBillItem = (row) => ({
    id: row.id,
    studentId: row.studentId,
    classBillId: row.classBillId,
    billItemId: row.billItemId,
    name: row.billItem ? row.billItem.name : 'Unknown item',
    categoryName:
        row.billItem && row.billItem.category
            ? row.billItem.category.name
            : null,
    note: row.note,
    amount: row.amount
});

const getFullClassBill = async (adminId, billId) => {

    const bill = await prisma.classBill.findFirst({
        where: { id: billId, adminId },
        include: {
            class: {
                select: { id: true, name: true, level: true, section: true }
            },
            items: {
                include: {
                    billItem: {
                        include: { category: { select: { name: true } } }
                    }
                },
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

// ------------------------------------------------------------
// BILL CATEGORIES
// ------------------------------------------------------------

router.get('/categories', async (req, res) => {

    try {

        const categories = await prisma.billCategory.findMany({
            where: { adminId: req.adminId },
            include: { _count: { select: { items: true } } },
            orderBy: { name: 'asc' }
        });

        return res.json({ success: true, data: categories });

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

        const existing = await prisma.billCategory.findFirst({
            where: {
                adminId: req.adminId,
                name: String(name).trim()
            }
        });

        if (existing) {
            return badRequest(res, 'A category with this name already exists');
        }

        const category = await prisma.billCategory.create({
            data: {
                adminId: req.adminId,
                name: String(name).trim(),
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

        if (name && String(name).trim() && String(name).trim() !== category.name) {
            const duplicate = await prisma.billCategory.findFirst({
                where: {
                    adminId: req.adminId,
                    name: String(name).trim()
                }
            });

            if (duplicate) {
                return badRequest(res, 'A category with this name already exists');
            }
        }

        const updated = await prisma.billCategory.update({
            where: { id: category.id },
            data: {
                name: name !== undefined ? String(name).trim() : category.name,
                description:
                    description !== undefined
                        ? (description || null)
                        : category.description,
                isActive: isActive !== undefined ? Boolean(isActive) : category.isActive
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

        await prisma.billCategory.delete({ where: { id: category.id } });

        return res.json({
            success: true,
            message: 'Category and all its bill items deleted'
        });

    } catch (error) {
        return fail(res, error, 'Failed to delete category');
    }
});

// ------------------------------------------------------------
// BILL ITEMS LIBRARY
// ------------------------------------------------------------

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
            include: { category: { select: { name: true } } },
            orderBy: { name: 'asc' }
        });

        return res.json({ success: true, data: items.map(mapBillItem) });

    } catch (error) {
        return fail(res, error, 'Failed to load bill items');
    }
});

router.post('/items', async (req, res) => {

    try {

        const { categoryId, name, description, defaultAmount } = req.body;

        const catId = toInt(categoryId);

        if (!catId) return badRequest(res, 'categoryId is required');

        if (!name || !String(name).trim()) {
            return badRequest(res, 'Item name is required');
        }

        const category = await prisma.billCategory.findFirst({
            where: { id: catId, adminId: req.adminId }
        });

        if (!category) return notFound(res, 'Category not found');

        const existing = await prisma.billItem.findFirst({
            where: {
                adminId: req.adminId,
                categoryId: catId,
                name: String(name).trim()
            }
        });

        if (existing) {
            return badRequest(res, 'This item already exists in the category');
        }

        const item = await prisma.billItem.create({
            data: {
                adminId: req.adminId,
                categoryId: catId,
                name: String(name).trim(),
                description: description || null,
                defaultAmount:
                    defaultAmount !== undefined &&
                    defaultAmount !== null &&
                    defaultAmount !== ''
                        ? Number(defaultAmount)
                        : null
            },
            include: { category: { select: { name: true } } }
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

        const { name, description, defaultAmount, isActive } = req.body;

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
                        ? (defaultAmount === '' || defaultAmount === null
                            ? null
                            : Number(defaultAmount))
                        : item.defaultAmount,
                isActive: isActive !== undefined ? Boolean(isActive) : item.isActive
            },
            include: { category: { select: { name: true } } }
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

        await prisma.billItem.delete({ where: { id: item.id } });

        return res.json({
            success: true,
            message: 'Bill item deleted (removed from all bills that used it)'
        });

    } catch (error) {
        return fail(res, error, 'Failed to delete bill item');
    }
});

// ------------------------------------------------------------
// CLASS BILLS  (session + term)
// ------------------------------------------------------------

router.get('/class-bills', async (req, res) => {

    try {

        const where = { adminId: req.adminId };

        if (req.query.sessionId) where.sessionId = toInt(req.query.sessionId);
        if (req.query.termId) where.termId = toInt(req.query.termId);
        if (req.query.classId) where.classId = toInt(req.query.classId);

        const bills = await prisma.classBill.findMany({
            where,
            include: {
                class: {
                    select: { id: true, name: true, level: true, section: true }
                },
                items: {
                    include: {
                        billItem: {
                            include: { category: { select: { name: true } } }
                        }
                    }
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

// Get-or-create: opens the bill for a class for the selected
// session + term. The bill carries the school name, session
// name and term name.
router.post('/class-bills', async (req, res) => {

    try {

        const { classId, sessionId, termId } = req.body;

        const cId = toInt(classId);
        const sId = toInt(sessionId);
        const tId = toInt(termId);

        if (!cId || !sId || !tId) {
            return badRequest(res, 'classId, sessionId and termId are required');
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
            const full = await getFullClassBill(req.adminId, existing.id);

            return res.json({
                success: true,
                message: 'Class bill already exists for this term',
                data: full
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

        const full = await getFullClassBill(req.adminId, bill.id);

        return res.status(201).json({
            success: true,
            message: 'Class bill created',
            data: full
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

        await prisma.classBill.delete({ where: { id: bill.id } });

        return res.json({
            success: true,
            message: 'Class bill and all its items (including student extra items) deleted'
        });

    } catch (error) {
        return fail(res, error, 'Failed to delete class bill');
    }
});

// Add an item from the library to the class bill
router.post('/class-bills/:id/items', async (req, res) => {

    try {

        const billId = toInt(req.params.id);

        if (!billId) return badRequest(res, 'Invalid class bill id');

        const bill = await prisma.classBill.findFirst({
            where: { id: billId, adminId: req.adminId }
        });

        if (!bill) return notFound(res, 'Class bill not found');

        const { billItemId, amount } = req.body;

        const itemId = toInt(billItemId);

        if (!itemId) return badRequest(res, 'billItemId is required');

        if (amount === undefined || amount === null || isNaN(Number(amount))) {
            return badRequest(res, 'A valid amount is required');
        }

        const libraryItem = await prisma.billItem.findFirst({
            where: { id: itemId, adminId: req.adminId }
        });

        if (!libraryItem) return notFound(res, 'Bill item not found in library');

        const duplicate = await prisma.classBillItem.findFirst({
            where: { classBillId: bill.id, billItemId: itemId }
        });

        if (duplicate) {
            return badRequest(res, 'This item is already on the class bill');
        }

        await prisma.classBillItem.create({
            data: {
                adminId: req.adminId,
                classBillId: bill.id,
                billItemId: itemId,
                amount: Number(amount)
            }
        });

        const full = await getFullClassBill(req.adminId, bill.id);

        return res.status(201).json({
            success: true,
            message: 'Item added to class bill',
            data: full
        });

    } catch (error) {
        return fail(res, error, 'Failed to add item to class bill');
    }
});

router.put('/class-bill-items/:id', async (req, res) => {

    try {

        const id = toInt(req.params.id);

        if (!id) return badRequest(res, 'Invalid class bill item id');

        const row = await prisma.classBillItem.findFirst({
            where: { id, adminId: req.adminId }
        });

        if (!row) return notFound(res, 'Class bill item not found');

        const { amount } = req.body;

        if (amount === undefined || isNaN(Number(amount))) {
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

        if (!id) return badRequest(res, 'Invalid class bill item id');

        const row = await prisma.classBillItem.findFirst({
            where: { id, adminId: req.adminId }
        });

        if (!row) return notFound(res, 'Class bill item not found');

        await prisma.classBillItem.delete({ where: { id: row.id } });

        return res.json({
            success: true,
            message: 'Item removed from class bill'
        });

    } catch (error) {
        return fail(res, error, 'Failed to remove class bill item');
    }
});

// Students of the class with their personal bill items
router.get('/class-bills/:id/students', async (req, res) => {

    try {

        const billId = toInt(req.params.id);

        if (!billId) return badRequest(res, 'Invalid class bill id');

        const bill = await prisma.classBill.findFirst({
            where: { id: billId, adminId: req.adminId }
        });

        if (!bill) return notFound(res, 'Class bill not found');

        const students = await prisma.student.findMany({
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
                    include: {
                        billItem: {
                            include: { category: { select: { name: true } } }
                        }
                    }
                }
            },
            orderBy: [{ firstName: 'asc' }, { lastName: 'asc' }]
        });

        const data = students.map((student) => {

            const personalItems = student.studentBillItems.map(mapStudentBillItem);

            return {
                id: student.id,
                fullName: `${student.firstName} ${student.lastName}`.trim(),
                admissionNumber: student.admissionNumber,
                gender: student.gender,
                owingFees: student.owingFees,
                feesAccessGranted: student.feesAccessGranted,
                personalItemsCount: personalItems.length,
                personalTotal: sumAmounts(personalItems),
                personalItems
            };
        });

        return res.json({ success: true, data });

    } catch (error) {
        return fail(res, error, 'Failed to load class students');
    }
});

// ------------------------------------------------------------
// STUDENT BILLS  (class items + personal items)
// ------------------------------------------------------------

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
            classTotal: 0,
            personalTotal: 0,
            grandTotal: 0
        };
    }

    const [klass, classRows, personalRows] = await Promise.all([
        prisma.class.findUnique({
            where: { id: classBill.classId },
            select: { id: true, name: true, level: true, section: true }
        }),
        prisma.classBillItem.findMany({
            where: { classBillId: classBill.id },
            include: {
                billItem: {
                    include: { category: { select: { name: true } } }
                }
            },
            orderBy: { createdAt: 'asc' }
        }),
        prisma.studentBillItem.findMany({
            where: {
                studentId: student.id,
                classBillId: classBill.id
            },
            include: {
                billItem: {
                    include: { category: { select: { name: true } } }
                }
            },
            orderBy: { createdAt: 'asc' }
        })
    ]);

    const classItems = classRows.map(mapClassBillItem);
    const personalItems = personalRows.map(mapStudentBillItem);
    const classTotal = sumAmounts(classItems);
    const personalTotal = sumAmounts(personalItems);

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
        classItems,
        personalItems,
        classTotal,
        personalTotal,
        grandTotal: classTotal + personalTotal
    };
};

router.get('/students/:studentId/bill', async (req, res) => {

    try {

        const studentId = toInt(req.params.studentId);

        if (!studentId) return badRequest(res, 'Invalid student id');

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

            if (req.query.termId) where.termId = toInt(req.query.termId);
            else if (req.query.sessionId) where.sessionId = toInt(req.query.sessionId);

            classBill = await prisma.classBill.findFirst({
                where,
                orderBy: { createdAt: 'desc' }
            });
        }

        if (classBill && student.classId && classBill.classId !== student.classId) {
            return badRequest(
                res,
                'This class bill does not belong to the student\'s class'
            );
        }

        const data = await buildStudentBillData(student, classBill);

        return res.json({ success: true, data });

    } catch (error) {
        return fail(res, error, 'Failed to load student bill');
    }
});

// Add a personal item to ONE student's bill
// e.g. a JSS 2 student buying a new uniform for next term
router.post('/students/:studentId/bill-items', async (req, res) => {

    try {

        const studentId = toInt(req.params.studentId);

        if (!studentId) return badRequest(res, 'Invalid student id');

        const student = await prisma.student.findFirst({
            where: {
                id: studentId,
                adminId: req.adminId,
                isDeleted: false
            }
        });

        if (!student) return notFound(res, 'Student not found');

        const { classBillId, billItemId, amount, note } = req.body;

        const billId = toInt(classBillId);
        const itemId = toInt(billItemId);

        if (!billId) return badRequest(res, 'classBillId is required');
        if (!itemId) return badRequest(res, 'billItemId is required');

        if (amount === undefined || amount === null || isNaN(Number(amount))) {
            return badRequest(res, 'A valid amount is required');
        }

        const classBill = await prisma.classBill.findFirst({
            where: { id: billId, adminId: req.adminId }
        });

        if (!classBill) return notFound(res, 'Class bill not found');

        if (student.classId !== classBill.classId) {
            return badRequest(
                res,
                'This student does not belong to the class on this bill'
            );
        }

        const libraryItem = await prisma.billItem.findFirst({
            where: { id: itemId, adminId: req.adminId }
        });

        if (!libraryItem) return notFound(res, 'Bill item not found in library');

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
            include: {
                billItem: {
                    include: { category: { select: { name: true } } }
                }
            }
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

        if (!id) return badRequest(res, 'Invalid student bill item id');

        const row = await prisma.studentBillItem.findFirst({
            where: { id, adminId: req.adminId }
        });

        if (!row) return notFound(res, 'Student bill item not found');

        const { amount, note } = req.body;

        const updated = await prisma.studentBillItem.update({
            where: { id: row.id },
            data: {
                amount:
                    amount !== undefined && !isNaN(Number(amount))
                        ? Number(amount)
                        : row.amount,
                note: note !== undefined ? (note || null) : row.note
            }
        });

        return res.json({
            success: true,
            message: 'Student bill item updated',
            data: updated
        });

    } catch (error) {
        return fail(res, error, 'Failed to update student bill item');
    }
});

router.delete('/student-bill-items/:id', async (req, res) => {

    try {

        const id = toInt(req.params.id);

        if (!id) return badRequest(res, 'Invalid student bill item id');

        const row = await prisma.studentBillItem.findFirst({
            where: { id, adminId: req.adminId }
        });

        if (!row) return notFound(res, 'Student bill item not found');

        await prisma.studentBillItem.delete({ where: { id: row.id } });

        return res.json({
            success: true,
            message: 'Item removed from student bill'
        });

    } catch (error) {
        return fail(res, error, 'Failed to remove student bill item');
    }
});

// ------------------------------------------------------------
// NEW: PRINT / PDF CLASS BILLS REPORT
//
// GET /bills/reports/class-bills?sessionId=2&termId=3
// Optional: &classId=3
//
// Returns:
// - School information
// - Session and term
// - All class bills matching the selection
// - Every active student in each class
// - Shared class bill items
// - Each student's personal bill items
// - Student totals
// - Class totals
// - Overall report totals
//
// This endpoint does not create or modify any bill records.
// ------------------------------------------------------------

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

        // Confirm that the selected session belongs to this admin.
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

        // If a class is specified, verify that it belongs to this admin.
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

        if (classId) {
            billWhere.classId = classId;
        }

        // Fetch all matching class bills and their shared bill items.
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
                    include: {
                        billItem: {
                            include: {
                                category: {
                                    select: { name: true }
                                }
                            }
                        }
                    },
                    orderBy: {
                        createdAt: 'asc'
                    }
                }
            },
            orderBy: [
                { class: { name: 'asc' } },
                { createdAt: 'asc' }
            ]
        });

        // School name is used as a fallback if an older class bill
        // does not have its schoolName snapshot populated.
        const currentSchoolName = await getSchoolName(req.adminId);

        // No bills for the selected session and term.
        if (!bills.length) {

            return res.json({
                success: true,
                message: 'No class bills found for the selected session and term',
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
                    reportType: classId ? 'single-class' : 'all-classes',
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

        // Fetch all active students in the classes in one query.
        // The nested personal items are restricted to the selected
        // class bills, not to bills from other sessions or terms.
        const students = await prisma.student.findMany({
            where: {
                adminId: req.adminId,
                classId: {
                    in: classIds
                },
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
                        classBillId: {
                            in: billIds
                        }
                    },
                    include: {
                        billItem: {
                            include: {
                                category: {
                                    select: { name: true }
                                }
                            }
                        }
                    },
                    orderBy: {
                        createdAt: 'asc'
                    }
                }
            },
            orderBy: [
                { firstName: 'asc' },
                { lastName: 'asc' }
            ]
        });

        // Build each class report.
        const classes = bills.map((bill) => {

            const classItems = bill.items.map(mapClassBillItem);
            const classTotal = sumAmounts(classItems);

            // Get students belonging to this class.
            // Students without personal items are also included.
            const classStudents = students
                .filter((student) => student.classId === bill.classId)
                .map((student) => {

                    const personalRows = student.studentBillItems.filter(
                        (row) => row.classBillId === bill.id
                    );

                    const personalItems = personalRows.map(mapStudentBillItem);

                    const personalTotal = sumAmounts(personalItems);

                    const studentClassTotal = classTotal;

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

                        // Shared items assigned to the entire class.
                        classItems,

                        // Additional items assigned to this student only.
                        personalItems,

                        classTotal: studentClassTotal,
                        personalTotal,

                        grandTotal: studentClassTotal + personalTotal
                    };
                });

            const totalPersonalFees = classStudents.reduce(
                (total, student) => total + student.personalTotal,
                0
            );

            const studentGrandTotal = classStudents.reduce(
                (total, student) => total + student.grandTotal,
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

                // Total of the shared class items.
                classTotal,

                students: classStudents,
                studentCount: classStudents.length,

                personalItemCount: classStudents.reduce(
                    (total, student) =>
                        total + student.personalItems.length,
                    0
                ),

                personalTotal: totalPersonalFees,

                // This represents the total amount across all students.
                // Shared class fees are counted once per student.
                grandTotal: studentGrandTotal,

                // The amount of shared class items, counted once.
                sharedClassBillTotal: classTotal,

                createdAt: bill.createdAt
            };
        });

        // Calculate report-level totals.
        const studentCount = classes.reduce(
            (total, item) => total + item.studentCount,
            0
        );

        const allClassFees = classes.reduce(
            (total, item) => total + item.grandTotal - item.personalTotal,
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

        const data = {
            schoolName:
                (bills[0] && bills[0].schoolName) || currentSchoolName,

            session: {
                id: session.id,
                name: session.name
            },

            term: {
                id: term.id,
                name: term.name
            },

            generatedAt: new Date(),

            reportType: classId ? 'single-class' : 'all-classes',

            totals: {
                classCount: classes.length,
                studentCount,
                classItemCount,
                personalItemCount,

                // Shared class charges multiplied by the number
                // of students in each class.
                allClassFees,

                allPersonalFees,

                grandTotal
            },

            classes
        };

        return res.json({
            success: true,
            message: 'Class bills report loaded successfully',
            data
        });

    } catch (error) {
        return fail(res, error, 'Failed to generate class bills report');
    }
});

// ------------------------------------------------------------
// SUMMARY  (per class totals for a session/term)
// EXISTING SUMMARY ROUTE RETAINED
// ------------------------------------------------------------

router.get('/summary', async (req, res) => {

    try {

        const where = { adminId: req.adminId };

        if (req.query.sessionId) where.sessionId = toInt(req.query.sessionId);
        if (req.query.termId) where.termId = toInt(req.query.termId);

        const bills = await prisma.classBill.findMany({
            where,
            include: {
                class: {
                    select: { id: true, name: true, level: true, section: true }
                },
                items: { select: { amount: true } },
                studentBillItems: {
                    select: { amount: true, studentId: true }
                }
            },
            orderBy: { createdAt: 'desc' }
        });

        const classes = bills.map((bill) => {

            const classTotal = sumAmounts(bill.items);
            const personalTotal = sumAmounts(bill.studentBillItems);

            return {
                classBillId: bill.id,
                class: bill.class,
                schoolName: bill.schoolName,
                sessionName: bill.sessionName,
                termName: bill.termName,
                itemCount: bill.items.length,
                classTotal,
                studentsWithExtraItems:
                    new Set(bill.studentBillItems.map((i) => i.studentId)).size,
                personalTotal,
                grandTotal: classTotal + personalTotal
            };
        });

        const allClassFees = classes.reduce((t, c) => t + c.classTotal, 0);
        const allPersonalFees = classes.reduce((t, c) => t + c.personalTotal, 0);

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

module.exports = router;
