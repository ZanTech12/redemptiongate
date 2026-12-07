// ============================================================
// routes/mobileSyncRoutes.js
// DISL MOBILE OFFLINE / ONLINE SYNCHRONISATION
//
// Separate from routes/syncRoutes.js v4.2.
//
// POST /sync/mobile/push
// GET  /sync/mobile/pull
//
// IMPORTANT:
// Upload handlers must be registered for each entity before
// an event can be accepted. Unsupported events remain pending
// on the mobile device.
// ============================================================

const express = require('express');
const { PrismaClient } = require('@prisma/client');
const { authenticateToken } = require('../middlewares/authMiddleware');

const router = express.Router();
const prisma = new PrismaClient();

const MAX_BATCH_SIZE = 50;
const MAX_PULL_LIMIT = 500;

const ALLOWED_ROLES = ['admin', 'superadmin', 'teacher', 'student'];

const getIdentity = (req) => {
    const user = req.user || {};
    const role = String(user.role || '').toLowerCase();

    const userId = Number(user.id || user.userId);
    const adminId = Number(
        user.adminId || (role === 'admin' ? user.id : 0)
    );

    if (!ALLOWED_ROLES.includes(role)) {
        throw new Error('UNAUTHORISED_ROLE');
    }

    if (!Number.isInteger(userId) || userId <= 0) {
        throw new Error('INVALID_USER_ID');
    }

    if (!Number.isInteger(adminId) || adminId <= 0) {
        throw new Error('INVALID_SCHOOL_ID');
    }

    return { userId, adminId, role };
};

// ------------------------------------------------------------
// TEACHER ASSIGNMENTS
// ------------------------------------------------------------

const getTeacherAssignments = async (adminId, teacherId) => {
    return prisma.teacherAssignment.findMany({
        where: {
            adminId,
            teacherId,
            isActive: true
        },
        select: {
            classId: true,
            subjectId: true
        }
    });
};

// ------------------------------------------------------------
// STUDENT RECORD
// ------------------------------------------------------------

const getStudentRecord = async (adminId, studentId) => {
    return prisma.student.findFirst({
        where: {
            adminId,
            id: studentId,
            isDeleted: false
        },
        select: {
            id: true,
            classId: true
        }
    });
};

// ------------------------------------------------------------
// AUTHORISED DOWNLOAD DEFINITIONS
//
// Every model is queried with adminId. Student and teacher
// restrictions are applied separately.
// ------------------------------------------------------------

const buildPullDefinitions = async (identity) => {
    const { adminId, userId, role } = identity;

    let classIds = [];
    let subjectIds = [];
    let studentId = null;

    if (role === 'teacher') {
        const assignments = await getTeacherAssignments(adminId, userId);

        classIds = [...new Set(assignments.map(x => x.classId))];
        subjectIds = [...new Set(assignments.map(x => x.subjectId))];
    }

    if (role === 'student') {
        const student = await getStudentRecord(adminId, userId);

        if (!student) {
            throw new Error('STUDENT_RECORD_NOT_FOUND');
        }

        studentId = student.id;

        if (student.classId) {
            classIds = [student.classId];

            const studentClass = await prisma.class.findFirst({
                where: {
                    adminId,
                    id: student.classId
                },
                select: { subjects: true }
            });

            subjectIds = studentClass?.subjects || [];
        }
    }

    const adminOnly = role === 'admin' || role === 'superadmin';

    const definitions = {
        subjects: {
            model: prisma.subject,
            where: {
                adminId,
                ...(role === 'teacher'
                    ? { id: { in: subjectIds } }
                    : role === 'student'
                        ? { id: { in: subjectIds } }
                        : {})
            }
        },

        classes: {
            model: prisma.class,
            where: {
                adminId,
                ...(role === 'teacher'
                    ? { id: { in: classIds } }
                    : role === 'student'
                        ? { id: { in: classIds } }
                        : {})
            }
        },

        sessions: {
            model: prisma.session,
            where: { adminId }
        },

        terms: {
            model: prisma.term,
            where: { adminId }
        },

        students: {
            model: prisma.student,
            where: {
                adminId,
                ...(role === 'student'
                    ? { id: studentId }
                    : role === 'teacher'
                        ? { classId: { in: classIds } }
                        : {})
            }
        },

        teachers: {
            model: prisma.teacher,
            where: {
                adminId,
                ...(role === 'teacher' ? { id: userId } : {})
            }
        },

        teacherAssignments: {
            model: prisma.teacherAssignment,
            where: {
                adminId,
                ...(role === 'teacher' ? { teacherId: userId } : {})
            }
        },

        tests: {
            model: prisma.test,
            where: {
                adminId,
                ...(role === 'teacher'
                    ? { classId: { in: classIds } }
                    : role === 'student'
                        ? { classId: { in: classIds }, isActive: true }
                        : {})
            }
        },

        questions: {
            model: prisma.question,
            where: {
                adminId,
                ...(role === 'teacher'
                    ? { classId: { in: classIds } }
                    : role === 'student'
                        ? {
                            classId: { in: classIds },
                            isActive: true
                        }
                        : {})
            }
        },

        questionSets: {
            model: prisma.questionSet,
            where: {
                adminId,
                ...(role === 'teacher'
                    ? { classId: { in: classIds } }
                    : role === 'student'
                        ? {
                            classId: { in: classIds },
                            isActive: true
                        }
                        : {})
            }
        },

        continuousAssessments: {
            model: prisma.continuousAssessment,
            where: {
                adminId,
                ...(role === 'student'
                    ? { studentId }
                    : role === 'teacher'
                        ? {
                            teacherId: userId,
                            classId: { in: classIds }
                        }
                        : {})
            }
        },

        attendance: {
            model: prisma.attendance,
            where: {
                adminId,
                ...(role === 'student'
                    ? { studentId }
                    : role === 'teacher'
                        ? { classId: { in: classIds } }
                        : {})
            }
        },

        gradingSystems: {
            model: prisma.gradingSystem,
            where: { adminId }
        },

        classTeacherComments: {
            model: prisma.classTeacherComment,
            where: {
                adminId,
                ...(role === 'student'
                    ? { studentId }
                    : role === 'teacher'
                        ? { classId: { in: classIds }, teacherId: userId }
                        : {})
            }
        },

        teacherComments: {
            model: prisma.teacherComment,
            where: {
                adminId,
                ...(role === 'student'
                    ? { studentId }
                    : role === 'teacher'
                        ? { teacherId: userId, classId: { in: classIds } }
                        : {})
            }
        },

        principalComments: {
            model: prisma.principalComment,
            where: {
                adminId,
                ...(role === 'student' ? { studentId } : {})
            }
        },

        resultAccessSchedules: {
            model: prisma.resultAccessSchedule,
            where: { adminId }
        },

        schoolOpenDays: {
            model: prisma.schoolOpenDays,
            where: { adminId }
        },

        siteInformation: {
            model: prisma.siteInformation,
            where: { adminId }
        },

        testsAttempts: {
            model: prisma.testAttempt,
            where: {
                adminId,
                ...(role === 'student'
                    ? { studentId }
                    : role === 'teacher'
                        ? { test: { classId: { in: classIds } } }
                        : {})
            }
        },

        eNoteWeeks: {
            model: prisma.eNoteWeek,
            where: {
                adminId,
                ...(role === 'teacher'
                    ? { classId: { in: classIds } }
                    : role === 'student'
                        ? { classId: { in: classIds } }
                        : {})
            }
        },

        aiLessonNotes: {
            model: prisma.aILessonNote,
            where: {
                adminId,
                ...(role === 'teacher'
                    ? { classId: { in: classIds } }
                    : role === 'student'
                        ? { classId: { in: classIds }, status: 'saved' }
                        : {})
            }
        },

        billCategories: {
            model: prisma.billCategory,
            where: { adminId }
        },

        billItems: {
            model: prisma.billItem,
            where: { adminId }
        },

        classBills: {
            model: prisma.classBill,
            where: {
                adminId,
                ...(role === 'student'
                    ? { classId: { in: classIds } }
                    : role === 'teacher'
                        ? { classId: { in: classIds } }
                        : {})
            }
        }
    };

    // The variable is intentionally retained for clarity:
    // superadmins are still scoped to the authenticated
    // adminId unless a separate superadmin operation is built.
    void adminOnly;

    return definitions;
};

// ------------------------------------------------------------
// PUSH
//
// This foundation intentionally does not write arbitrary
// request payloads into Prisma models. Each entity needs an
// explicit business-logic handler.
// ------------------------------------------------------------

router.post('/push', authenticateToken, async (req, res) => {
    try {
        const identity = getIdentity(req);
        const events = req.body?.events;

        if (!Array.isArray(events) || events.length === 0) {
            return res.status(400).json({
                success: false,
                message: 'Provide a non-empty events array.'
            });
        }

        if (events.length > MAX_BATCH_SIZE) {
            return res.status(400).json({
                success: false,
                message: `Maximum batch size is ${MAX_BATCH_SIZE}.`
            });
        }

        const results = [];

        for (const event of events) {
            const eventId = String(event?.eventId || '').trim();
            const entityType = String(event?.entityType || '').trim();
            const operation = String(event?.operation || '').trim();

            if (!eventId || !entityType || !operation) {
                results.push({
                    eventId: eventId || null,
                    success: false,
                    code: 'INVALID_EVENT',
                    message: 'eventId, entityType and operation are required.'
                });
                continue;
            }

            if (eventId.length > 150 || entityType.length > 80 || operation.length > 50) {
                results.push({
                    eventId,
                    success: false,
                    code: 'INVALID_EVENT_LENGTH'
                });
                continue;
            }

            const existing = await prisma.mobileSyncEvent.findUnique({
                where: {
                    adminId_eventId: {
                        adminId: identity.adminId,
                        eventId
                    }
                }
            });

            if (existing) {
                results.push({
                    eventId,
                    success: true,
                    duplicate: true,
                    message: 'This event was already processed.'
                });
                continue;
            }

            // No event is marked as processed until its actual
            // business-logic handler has been implemented.
            results.push({
                eventId,
                success: false,
                code: 'HANDLER_NOT_REGISTERED',
                entityType,
                operation,
                message: 'No upload handler is registered for this event. It must remain pending on the device.'
            });
        }

        return res.json({
            success: true,
            message: 'Sync batch validated.',
            results
        });

    } catch (error) {
        console.error('Mobile sync push error:', error);

        const status =
            error.message === 'UNAUTHORISED_ROLE' ? 403 :
            error.message === 'INVALID_USER_ID' ||
            error.message === 'INVALID_SCHOOL_ID' ? 401 : 500;

        return res.status(status).json({
            success: false,
            message: error.message || 'Mobile sync upload failed.'
        });
    }
});

// ------------------------------------------------------------
// PULL
//
// Query:
//   since = ISO date
//   limit = maximum records per entity
//
// Returns only models explicitly listed above.
// ------------------------------------------------------------

router.get('/pull', authenticateToken, async (req, res) => {
    try {
        const identity = getIdentity(req);

        const since = req.query.since
            ? new Date(req.query.since)
            : null;

        const limit = Math.min(
            Math.max(parseInt(req.query.limit, 10) || 200, 1),
            MAX_PULL_LIMIT
        );

        if (since && Number.isNaN(since.getTime())) {
            return res.status(400).json({
                success: false,
                message: 'Invalid since date.'
            });
        }

        const definitions = await buildPullDefinitions(identity);
        const data = {};
        const errors = [];

        for (const [entityType, definition] of Object.entries(definitions)) {
            try {
                const where = {
                    ...definition.where,
                    ...(since ? { updatedAt: { gt: since } } : {})
                };

                data[entityType] = await definition.model.findMany({
                    where,
                    orderBy: [
                        { updatedAt: 'asc' },
                        { id: 'asc' }
                    ],
                    take: limit
                });

            } catch (error) {
                console.error(`Mobile sync pull failed for ${entityType}:`, error);

                errors.push({
                    entityType,
                    message: 'Could not retrieve this data.'
                });
            }
        }

        return res.json({
            success: errors.length === 0,
            serverTime: new Date().toISOString(),
            adminId: identity.adminId,
            role: identity.role,
            data,
            errors
        });

    } catch (error) {
        console.error('Mobile sync pull error:', error);

        const status =
            error.message === 'UNAUTHORISED_ROLE' ? 403 :
            error.message === 'INVALID_USER_ID' ||
            error.message === 'INVALID_SCHOOL_ID' ? 401 :
            error.message === 'STUDENT_RECORD_NOT_FOUND' ? 404 : 500;

        return res.status(status).json({
            success: false,
            message: error.message || 'Mobile sync download failed.'
        });
    }
});

module.exports = router;