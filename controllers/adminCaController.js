
const prisma = require('../config/db');
const { Prisma } = require('@prisma/client'); // kept for any future raw queries
const { getTenantFilter } = require('../utils/helpers');

// ==========================================================
// SHARED HELPERS
// ==========================================================
const ALLOWED_RESET_TO = ['draft', 'submitted'];

const toInt = (v) => {
    const n = Number(v);
    return Number.isSafeInteger(n) && n > 0 ? n : undefined;
};

const classFullNameOf = (c) =>
    (c ? [c.name, c.level, c.section].filter(Boolean).join(' ') : '');

const computeGrade = (total) => {
    if (total >= 70) return 'A';
    if (total >= 60) return 'B';
    if (total >= 50) return 'C';
    if (total >= 45) return 'D';
    if (total >= 40) return 'E';
    return 'F';
};

// ContinuousAssessment stores plain FK ints (no Prisma relations),
// so we batch-fetch related records and merge display fields into each row.
async function hydrateAssessments(rows) {
    if (!rows.length) return [];

    const idsOf = (key) => [
        ...new Set(rows.map((r) => r[key]).filter((v) => v != null)),
    ];

    const [students, classes, subjects, terms, sessions] = await Promise.all([
        prisma.student.findMany({
            where: { id: { in: idsOf('studentId') } },
        }),
        prisma.class.findMany({
            where: { id: { in: idsOf('classId') } },
        }),
        prisma.subject.findMany({
            where: { id: { in: idsOf('subjectId') } },
        }),
        prisma.term.findMany({
            where: { id: { in: idsOf('termId') } },
        }),
        prisma.session.findMany({
            where: { id: { in: idsOf('sessionId') } },
        }),
    ]);

    const sMap = new Map(students.map((x) => [x.id, x]));
    const cMap = new Map(classes.map((x) => [x.id, x]));
    const suMap = new Map(subjects.map((x) => [x.id, x]));
    const tMap = new Map(terms.map((x) => [x.id, x]));
    const seMap = new Map(sessions.map((x) => [x.id, x]));

    return rows.map((r) => {
        const st = sMap.get(r.studentId);
        const c = cMap.get(r.classId);
        const su = suMap.get(r.subjectId);
        const t = tMap.get(r.termId);
        const se = seMap.get(r.sessionId);

        const fullName = st
            ? `${st.firstName} ${st.lastName}`.trim()
            : 'Unknown';

        return {
            ...r,
            _id: r.id,
            studentName: fullName,
            name: fullName,
            firstName: st?.firstName || '',
            lastName: st?.lastName || '',
            admissionNumber: st?.admissionNumber || '',
            student: st
                ? {
                    id: st.id,
                    firstName: st.firstName,
                    lastName: st.lastName,
                    name: fullName,
                    admissionNumber: st.admissionNumber,
                }
                : null,
            className: c?.name || '',
            classFullName: classFullNameOf(c),
            subjectName: su?.name || '',
            termName: t?.name || '',
            sessionName: se?.name || '',
        };
    });
}

// Resolve matching student IDs for search (name / admission number)
async function resolveStudentIdsForSearch(q, tenantFilter) {
    const matches = await prisma.student.findMany({
        where: {
            ...tenantFilter,
            isDeleted: false,
            OR: [
                { firstName: { contains: q, mode: 'insensitive' } },
                { lastName: { contains: q, mode: 'insensitive' } },
                { admissionNumber: { contains: q, mode: 'insensitive' } },
            ],
        },
        select: { id: true },
    });

    return matches.map((s) => s.id);
}

// ==========================================================
// GET /admin/ca/filter-options
// ==========================================================
exports.getFilterOptions = async (req, res) => {
    try {
        if (!['admin', 'superadmin'].includes(req.user.role)) {
            return res.status(403).json({
                success: false,
                message: 'Access denied.',
            });
        }

        const tenantFilter = getTenantFilter(req);

        const activeTerm = await prisma.term.findFirst({
            where: {
                ...tenantFilter,
                status: 'active',
                isActive: true,
            },
        });

        const terms = await prisma.term.findMany({
            where: tenantFilter,
            orderBy: { name: 'asc' },
        });

        const sessions = await prisma.session.findMany({
            where: tenantFilter,
            orderBy: { name: 'desc' },
        });

        const classes = await prisma.class.findMany({
            where: {
                ...tenantFilter,
                isActive: true,
            },
            orderBy: { name: 'asc' },
        });

        res.json({
            success: true,
            data: {
                terms,
                sessions,
                classes,
                activeTerm,
            },
        });
    } catch (error) {
        console.error('[getFilterOptions]', error);

        res.status(500).json({
            success: false,
            message: 'Internal server error',
            error: error.message,
        });
    }
};

// ==========================================================
// GET /admin/ca/teacher-progress
//
// Supports:
// ?termId=
// ?sessionId=
// ?classId=
//
// Returns progress grouped by teacher and assigned subject.
//
// Completion is calculated using:
// Active students in Student.classId
// versus active CA records for that student/class/subject.
//
// A subject is completed only when every eligible student
// has an active CA record.
// ==========================================================
exports.getTeacherProgress = async (req, res) => {
    try {
        if (!['admin', 'superadmin'].includes(req.user.role)) {
            return res.status(403).json({
                success: false,
                message: 'Access denied.',
            });
        }

        const tenantFilter = getTenantFilter(req);

        const termId = req.query.termId
            ? toInt(req.query.termId)
            : undefined;

        const sessionId = req.query.sessionId
            ? toInt(req.query.sessionId)
            : undefined;

        const classId = req.query.classId
            ? toInt(req.query.classId)
            : undefined;

        if (req.query.termId && !termId) {
            return res.status(400).json({
                success: false,
                message: 'Invalid termId.',
            });
        }

        if (req.query.sessionId && !sessionId) {
            return res.status(400).json({
                success: false,
                message: 'Invalid sessionId.',
            });
        }

        if (req.query.classId && !classId) {
            return res.status(400).json({
                success: false,
                message: 'Invalid classId.',
            });
        }

        // --------------------------------------------------
        // 1. Resolve selected term
        // --------------------------------------------------
        const term = termId
            ? await prisma.term.findFirst({
                where: {
                    ...tenantFilter,
                    id: termId,
                },
            })
            : await prisma.term.findFirst({
                where: {
                    ...tenantFilter,
                    status: 'active',
                    isActive: true,
                },
                orderBy: {
                    startDate: 'desc',
                },
            });

        if (!term) {
            return res.status(404).json({
                success: false,
                message: 'No valid term found. Select an available term.',
            });
        }

        // --------------------------------------------------
        // 2. Resolve session
        // --------------------------------------------------
        const selectedSessionId = sessionId || term.sessionId;

        if (sessionId && sessionId !== term.sessionId) {
            return res.status(400).json({
                success: false,
                message: 'The selected session does not belong to the selected term.',
            });
        }

        const session = await prisma.session.findFirst({
            where: {
                ...tenantFilter,
                id: selectedSessionId,
            },
        });

        if (!session) {
            return res.status(404).json({
                success: false,
                message: 'No valid session found.',
            });
        }

        // --------------------------------------------------
        // 3. Get active teacher assignments
        // --------------------------------------------------
        const assignmentQuery = {
            ...tenantFilter,
            isActive: true,
        };

        if (classId) {
            assignmentQuery.classId = classId;
        }

        const assignments = await prisma.teacherAssignment.findMany({
            where: assignmentQuery,
            orderBy: [
                { teacherId: 'asc' },
                { classId: 'asc' },
                { subjectId: 'asc' },
            ],
        });

        if (!assignments.length) {
            return res.json({
                success: true,
                data: {
                    term: {
                        id: term.id,
                        name: term.name,
                    },
                    session: {
                        id: session.id,
                        name: session.name,
                    },
                    summary: {
                        totalTeachers: 0,
                        totalAssignments: 0,
                        filledAssignments: 0,
                        completedAssignments: 0,
                        partialAssignments: 0,
                        notStartedAssignments: 0,
                        totalStudents: 0,
                        studentsEntered: 0,
                        studentsOutstanding: 0,
                        draftRecords: 0,
                        submittedRecords: 0,
                        approvedRecords: 0,
                        progressPercentage: 0,
                    },
                    teachers: [],
                },
            });
        }

        // --------------------------------------------------
        // 4. Collect assignment IDs
        // --------------------------------------------------
        const teacherIds = [
            ...new Set(assignments.map((a) => a.teacherId)),
        ];

        const classIds = [
            ...new Set(assignments.map((a) => a.classId)),
        ];

        const subjectIds = [
            ...new Set(assignments.map((a) => a.subjectId)),
        ];

        // --------------------------------------------------
        // 5. Fetch related records and current CA entries
        // --------------------------------------------------
        const [
            teachers,
            classes,
            subjects,
            students,
            caEntries,
        ] = await Promise.all([
            prisma.teacher.findMany({
                where: {
                    ...tenantFilter,
                    id: { in: teacherIds },
                },
            }),

            prisma.class.findMany({
                where: {
                    ...tenantFilter,
                    id: { in: classIds },
                },
            }),

            prisma.subject.findMany({
                where: {
                    ...tenantFilter,
                    id: { in: subjectIds },
                },
            }),

            // Student.classId is the class membership field.
            // Deleted students are excluded from expected counts.
            prisma.student.findMany({
                where: {
                    ...tenantFilter,
                    classId: { in: classIds },
                    isDeleted: false,
                },
                select: {
                    id: true,
                    classId: true,
                },
            }),

            // Only active CA records count towards progress.
            prisma.continuousAssessment.findMany({
                where: {
                    ...tenantFilter,
                    termId: term.id,
                    sessionId: session.id,
                    classId: { in: classIds },
                    subjectId: { in: subjectIds },
                    teacherId: { in: teacherIds },
                    isActive: true,
                },
                select: {
                    id: true,
                    teacherId: true,
                    classId: true,
                    subjectId: true,
                    studentId: true,
                    status: true,
                    updatedAt: true,
                    createdAt: true,
                },
            }),
        ]);

        // --------------------------------------------------
        // 6. Build lookup maps
        // --------------------------------------------------
        const teacherMap = new Map(
            teachers.map((teacher) => [
                teacher.id,
                {
                    teacherId: teacher.id,
                    teacherName: `${teacher.firstName} ${teacher.lastName}`.trim(),
                    totalAssignments: 0,
                    filledAssignments: 0,
                    completedAssignments: 0,
                    partialAssignments: 0,
                    notStartedAssignments: 0,
                    totalStudents: 0,
                    studentsEntered: 0,
                    studentsOutstanding: 0,
                    draftRecords: 0,
                    submittedRecords: 0,
                    approvedRecords: 0,
                    progressPercentage: 0,
                    subjects: [],
                },
            ])
        );

        const classMap = new Map(
            classes.map((c) => [c.id, c])
        );

        const subjectMap = new Map(
            subjects.map((s) => [s.id, s])
        );

        // --------------------------------------------------
        // 7. Expected students by class
        // --------------------------------------------------
        const studentsByClass = new Map();

        for (const student of students) {
            if (!student.classId) continue;

            if (!studentsByClass.has(student.classId)) {
                studentsByClass.set(student.classId, new Set());
            }

            studentsByClass.get(student.classId).add(student.id);
        }

        // --------------------------------------------------
        // 8. Build CA records map by teacher/class/subject
        // --------------------------------------------------
        const caMap = new Map();

        for (const ca of caEntries) {
            const key = `${ca.teacherId}::${ca.classId}::${ca.subjectId}`;

            if (!caMap.has(key)) {
                caMap.set(key, {
                    students: new Set(),
                    draftRecords: 0,
                    submittedRecords: 0,
                    approvedRecords: 0,
                    totalRecords: 0,
                    latestTime: null,
                });
            }

            const entry = caMap.get(key);

            entry.totalRecords++;

            // Avoid counting records for students who are no
            // longer active members of the assigned class.
            const eligibleStudents =
                studentsByClass.get(ca.classId) || new Set();

            if (eligibleStudents.has(ca.studentId)) {
                entry.students.add(ca.studentId);
            }

            const status = String(ca.status || 'draft').toLowerCase();

            if (status === 'draft') {
                entry.draftRecords++;
            } else if (status === 'submitted') {
                entry.submittedRecords++;
            } else if (status === 'approved') {
                entry.approvedRecords++;
            }

            const updatedTime = ca.updatedAt || ca.createdAt;

            if (
                updatedTime &&
                (!entry.latestTime || updatedTime > entry.latestTime)
            ) {
                entry.latestTime = updatedTime;
            }
        }

        // --------------------------------------------------
        // 9. Process each teacher assignment
        // --------------------------------------------------
        const processedAssignments = new Set();

        for (const assignment of assignments) {
            const teacherData = teacherMap.get(assignment.teacherId);
            const classData = classMap.get(assignment.classId);
            const subjectData = subjectMap.get(assignment.subjectId);

            // Ignore invalid or cross-tenant references.
            if (!teacherData || !classData || !subjectData) {
                continue;
            }

            const assignmentKey =
                `${assignment.teacherId}::${assignment.classId}::${assignment.subjectId}`;

            // Prevent accidental duplicate counting.
            if (processedAssignments.has(assignmentKey)) {
                continue;
            }

            processedAssignments.add(assignmentKey);

            const expectedStudents =
                studentsByClass.get(assignment.classId) || new Set();

            const expectedCount = expectedStudents.size;

            const caData = caMap.get(assignmentKey) || {
                students: new Set(),
                draftRecords: 0,
                submittedRecords: 0,
                approvedRecords: 0,
                totalRecords: 0,
                latestTime: null,
            };

            const enteredCount = caData.students.size;

            const outstandingCount = Math.max(
                expectedCount - enteredCount,
                0
            );

            const progressPercentage = expectedCount > 0
                ? Math.min(
                    100,
                    Math.round((enteredCount / expectedCount) * 100)
                )
                : 0;

            // --------------------------------------------------
            // 10. Determine subject progress status
            // --------------------------------------------------
            let progressStatus;

            if (expectedCount === 0) {
                progressStatus = 'no_students';
            } else if (enteredCount === 0) {
                progressStatus = 'not_started';
            } else if (enteredCount < expectedCount) {
                progressStatus = 'in_progress';
            } else {
                progressStatus = 'completed';
            }

            const hasCA = enteredCount > 0;

            // Maintain old field meaning:
            // filledAssignments = assignments with at least
            // one active CA entry.
            teacherData.totalAssignments++;

            if (hasCA) {
                teacherData.filledAssignments++;
            }

            if (progressStatus === 'completed') {
                teacherData.completedAssignments++;
            } else if (progressStatus === 'in_progress') {
                teacherData.partialAssignments++;
            } else if (progressStatus === 'not_started') {
                teacherData.notStartedAssignments++;
            }

            teacherData.totalStudents += expectedCount;
            teacherData.studentsEntered += enteredCount;
            teacherData.studentsOutstanding += outstandingCount;

            teacherData.draftRecords += caData.draftRecords;
            teacherData.submittedRecords += caData.submittedRecords;
            teacherData.approvedRecords += caData.approvedRecords;

            teacherData.subjects.push({
                assignmentId: assignment.id,

                teacherId: assignment.teacherId,
                teacherName: teacherData.teacherName,

                classId: assignment.classId,
                className: classData.name,
                classFullName: classFullNameOf(classData),

                subjectId: assignment.subjectId,
                subjectName: subjectData.name,

                expectedStudents: expectedCount,
                studentsEntered: enteredCount,
                studentsOutstanding: outstandingCount,

                totalRecords: caData.totalRecords,

                draftRecords: caData.draftRecords,
                submittedRecords: caData.submittedRecords,
                approvedRecords: caData.approvedRecords,

                progressPercentage,
                progressStatus,

                // Backward compatibility with previous frontend.
                hasCA,

                latestUpdatedAt: caData.latestTime,
            });
        }

        // --------------------------------------------------
        // 11. Calculate each teacher's overall progress
        // --------------------------------------------------
        const teachersData = Array.from(teacherMap.values())
            .filter((teacher) => teacher.totalAssignments > 0)
            .map((teacher) => {
                teacher.progressPercentage = teacher.totalStudents > 0
                    ? Math.min(
                        100,
                        Math.round(
                            (teacher.studentsEntered / teacher.totalStudents) * 100
                        )
                    )
                    : 0;

                teacher.subjects.sort((a, b) => {
                    return (
                        a.className.localeCompare(b.className) ||
                        a.subjectName.localeCompare(b.subjectName)
                    );
                });

                return teacher;
            })
            .sort((a, b) => a.teacherName.localeCompare(b.teacherName));

        // --------------------------------------------------
        // 12. Calculate overall school progress
        // --------------------------------------------------
        const summary = {
            totalTeachers: teachersData.length,

            totalAssignments: 0,
            filledAssignments: 0,
            completedAssignments: 0,
            partialAssignments: 0,
            notStartedAssignments: 0,

            totalStudents: 0,
            studentsEntered: 0,
            studentsOutstanding: 0,

            draftRecords: 0,
            submittedRecords: 0,
            approvedRecords: 0,

            progressPercentage: 0,
        };

        for (const teacher of teachersData) {
            summary.totalAssignments += teacher.totalAssignments;
            summary.filledAssignments += teacher.filledAssignments;
            summary.completedAssignments += teacher.completedAssignments;
            summary.partialAssignments += teacher.partialAssignments;
            summary.notStartedAssignments += teacher.notStartedAssignments;

            summary.totalStudents += teacher.totalStudents;
            summary.studentsEntered += teacher.studentsEntered;
            summary.studentsOutstanding += teacher.studentsOutstanding;

            summary.draftRecords += teacher.draftRecords;
            summary.submittedRecords += teacher.submittedRecords;
            summary.approvedRecords += teacher.approvedRecords;
        }

        summary.progressPercentage = summary.totalStudents > 0
            ? Math.min(
                100,
                Math.round(
                    (summary.studentsEntered / summary.totalStudents) * 100
                )
            )
            : 0;

        // --------------------------------------------------
        // 13. Return response
        // --------------------------------------------------
        return res.json({
            success: true,
            data: {
                term: {
                    id: term.id,
                    name: term.name,
                },

                session: {
                    id: session.id,
                    name: session.name,
                },

                summary,
                teachers: teachersData,
            },
        });
    } catch (error) {
        console.error('[getTeacherProgress]', error);

        return res.status(500).json({
            success: false,
            message: 'Internal server error',
            error: error.message,
        });
    }
};

// ==========================================================
// POST /admin/ca/bulk/approve-by-ids
// ==========================================================
exports.bulkApproveByIds = async (req, res) => {
    try {
        if (!['admin', 'superadmin'].includes(req.user.role)) {
            return res.status(403).json({
                success: false,
                message: 'Access denied.',
            });
        }

        const { ids } = req.body || {};

        if (!Array.isArray(ids) || ids.length === 0) {
            return res.status(400).json({
                success: false,
                message: 'ids array is required',
            });
        }

        const cleanIds = ids.map(Number).filter(Number.isFinite);

        if (cleanIds.length === 0) {
            return res.status(400).json({
                success: false,
                message: 'No valid ids provided',
            });
        }

        const result = await prisma.continuousAssessment.updateMany({
            where: {
                ...getTenantFilter(req),
                id: { in: cleanIds },
                isActive: true,
            },
            data: {
                status: 'approved',
                approvedBy: parseInt(req.user.id),
                approvedAt: new Date(),
            },
        });

        res.json({
            success: true,
            message: `Approved ${result.count} of ${cleanIds.length} assessments.`,
            data: {
                requested: cleanIds.length,
                modified: result.count,
            },
        });
    } catch (error) {
        console.error('[bulkApproveByIds]', error);

        res.status(500).json({
            success: false,
            message: 'Internal server error',
            error: error.message,
        });
    }
};

// ==========================================================
// POST /admin/ca/bulk/approve-by-filters
// ==========================================================
exports.bulkApproveByFilters = async (req, res) => {
    try {
        if (!['admin', 'superadmin'].includes(req.user.role)) {
            return res.status(403).json({
                success: false,
                message: 'Access denied.',
            });
        }

        const { termId, sessionId, classId, subjectId, excludedIds } =
            req.body || {};

        const filter = {
            ...getTenantFilter(req),
            status: 'submitted',
            isActive: true,
        };

        if (termId) filter.termId = parseInt(termId);
        if (sessionId) filter.sessionId = parseInt(sessionId);
        if (classId) filter.classId = parseInt(classId);
        if (subjectId) filter.subjectId = parseInt(subjectId);

        if (excludedIds?.length > 0) {
            filter.id = {
                notIn: excludedIds.map((id) => parseInt(id)),
            };
        }

        const result = await prisma.continuousAssessment.updateMany({
            where: filter,
            data: {
                status: 'approved',
                approvedBy: parseInt(req.user.id),
                approvedAt: new Date(),
            },
        });

        res.json({
            success: true,
            message: `Approved ${result.count} assessments.`,
            data: {
                modified: result.count,
            },
        });
    } catch (error) {
        console.error('[bulkApproveByFilters]', error);

        res.status(500).json({
            success: false,
            message: 'Internal server error',
            error: error.message,
        });
    }
};

// ==========================================================
// POST /admin/ca/bulk/unapprove
// ==========================================================
exports.bulkUnapprove = async (req, res) => {
    try {
        if (!['admin', 'superadmin'].includes(req.user.role)) {
            return res.status(403).json({
                success: false,
                message: 'Access denied.',
            });
        }

        const { ids, termId, sessionId, classId, subjectId } =
            req.body || {};

        const filter = {
            ...getTenantFilter(req),
            status: 'approved',
            isActive: true,
        };

        if (ids?.length > 0) {
            filter.id = {
                in: ids.map((id) => parseInt(id)),
            };
        } else {
            if (termId) filter.termId = parseInt(termId);
            if (sessionId) filter.sessionId = parseInt(sessionId);
            if (classId) filter.classId = parseInt(classId);
            if (subjectId) filter.subjectId = parseInt(subjectId);
        }

        const result = await prisma.continuousAssessment.updateMany({
            where: filter,
            data: {
                status: 'submitted',
                approvedBy: null,
                approvedAt: null,
            },
        });

        res.json({
            success: true,
            message: `Unapproved ${result.count} assessments.`,
            data: {
                modified: result.count,
            },
        });
    } catch (error) {
        console.error('[bulkUnapprove]', error);

        res.status(500).json({
            success: false,
            message: 'Internal server error',
            error: error.message,
        });
    }
};

// ==========================================================
// PUT /admin/ca/:id/approve
// ==========================================================
exports.approveCA = async (req, res) => {
    try {
        if (!['admin', 'superadmin'].includes(req.user.role)) {
            return res.status(403).json({
                success: false,
                message: 'Access denied.',
            });
        }

        const id = toInt(req.params.id);

        if (!id) {
            return res.status(400).json({
                success: false,
                message: 'Invalid assessment ID.',
            });
        }

        const filter = {
            ...getTenantFilter(req),
            id,
        };

        const assessment = await prisma.continuousAssessment.findFirst({
            where: filter,
        });

        if (!assessment) {
            return res.status(404).json({
                success: false,
                message: 'Assessment not found',
            });
        }

        const updatedAssessment = await prisma.continuousAssessment.update({
            where: { id },
            data: {
                status: 'approved',
                approvedBy: parseInt(req.user.id),
                approvedAt: new Date(),
            },
        });

        res.json({
            success: true,
            message: 'Assessment approved',
            data: updatedAssessment,
        });
    } catch (error) {
        console.error('[approveCA]', error);

        res.status(500).json({
            success: false,
            message: 'Internal server error',
            error: error.message,
        });
    }
};

// ==========================================================
// PUT /admin/ca/:id/unapprove
// ==========================================================
exports.unapproveCA = async (req, res) => {
    try {
        if (!['admin', 'superadmin'].includes(req.user.role)) {
            return res.status(403).json({
                success: false,
                message: 'Access denied.',
            });
        }

        const id = toInt(req.params.id);

        if (!id) {
            return res.status(400).json({
                success: false,
                message: 'Invalid assessment ID.',
            });
        }

        const filter = {
            ...getTenantFilter(req),
            id,
        };

        const updateResult = await prisma.continuousAssessment.updateMany({
            where: filter,
            data: {
                status: 'submitted',
                approvedBy: null,
                approvedAt: null,
            },
        });

        if (updateResult.count === 0) {
            return res.status(404).json({
                success: false,
                message: 'Failed to unapprove assessment or not found.',
            });
        }

        const updatedCA = await prisma.continuousAssessment.findFirst({
            where: filter,
        });

        res.json({
            success: true,
            message: 'Assessment unapproved successfully',
            data: updatedCA,
        });
    } catch (error) {
        console.error('[unapproveCA]', error);

        res.status(500).json({
            success: false,
            message: 'Internal server error',
            error: error.message,
        });
    }
};

// ==========================================================
// PUT /admin/ca/:id — edit scores
// ==========================================================
exports.updateCA = async (req, res) => {
    try {
        if (!['admin', 'superadmin'].includes(req.user.role)) {
            return res.status(403).json({
                success: false,
                message: 'Access denied.',
            });
        }

        const id = toInt(req.params.id);

        if (!id) {
            return res.status(400).json({
                success: false,
                message: 'Invalid ID',
            });
        }

        const tenantFilter = getTenantFilter(req);

        const existing = await prisma.continuousAssessment.findFirst({
            where: {
                ...tenantFilter,
                id,
            },
        });

        if (!existing) {
            return res.status(404).json({
                success: false,
                message: 'Assessment not found',
            });
        }

        const {
            testScore,
            noteTakingScore,
            assignmentScore,
            examScore,
            status,
            remark,
        } = req.body || {};

        const suppliedScores = [
            testScore,
            noteTakingScore,
            assignmentScore,
            examScore,
        ];

        if (
            suppliedScores.some(
                (value) =>
                    value !== undefined &&
                    (value === null ||
                        value === '' ||
                        !Number.isFinite(Number(value)))
            )
        ) {
            return res.status(400).json({
                success: false,
                message: 'All supplied scores must be valid numbers.',
            });
        }

        const outOfRange =
            (testScore !== undefined &&
                (Number(testScore) < 0 || Number(testScore) > 20)) ||
            (noteTakingScore !== undefined &&
                (Number(noteTakingScore) < 0 ||
                    Number(noteTakingScore) > 10)) ||
            (assignmentScore !== undefined &&
                (Number(assignmentScore) < 0 ||
                    Number(assignmentScore) > 10)) ||
            (examScore !== undefined &&
                (Number(examScore) < 0 || Number(examScore) > 60));

        if (outOfRange) {
            return res.status(400).json({
                success: false,
                message:
                    'Scores out of range (Test ≤20, Notes ≤10, Assignment ≤10, Exam ≤60)',
            });
        }

        const newTest =
            testScore !== undefined
                ? Number(testScore)
                : existing.testScore;

        const newNotes =
            noteTakingScore !== undefined
                ? Number(noteTakingScore)
                : existing.noteTakingScore;

        const newAssign =
            assignmentScore !== undefined
                ? Number(assignmentScore)
                : existing.assignmentScore;

        const newExam =
            examScore !== undefined
                ? Number(examScore)
                : existing.examScore;

        const totalCA = newTest + newNotes + newAssign;
        const totalScore = totalCA + newExam;

        const VALID_STATUSES = ['draft', 'submitted', 'approved'];

        const newStatus =
            status && VALID_STATUSES.includes(status)
                ? status
                : existing.status;

        const updated = await prisma.continuousAssessment.update({
            where: { id },
            data: {
                testScore: newTest,
                noteTakingScore: newNotes,
                assignmentScore: newAssign,
                examScore: newExam,
                totalCA,
                totalScore,
                grade: computeGrade(totalScore),
                remark:
                    remark !== undefined
                        ? String(remark)
                        : existing.remark,
                status: newStatus,
            },
        });

        res.json({
            success: true,
            message: 'Score updated successfully',
            data: {
                ...updated,
                _id: updated.id,
            },
        });
    } catch (error) {
        console.error('[updateCA]', error);

        res.status(500).json({
            success: false,
            message: 'Internal server error',
            error: error.message,
        });
    }
};

// ==========================================================
// TEMPORARY ROUTE TO FIX ADMIN STUDENT COUNT
// ==========================================================
exports.fixStudentCount = async (req, res) => {
    try {
        const adminId = toInt(req.params.id);

        if (!adminId) {
            return res.status(400).json({
                success: false,
                message: 'Invalid admin ID.',
            });
        }

        const admin = await prisma.admin.findUnique({
            where: { id: adminId },
        });

        if (!admin) {
            return res.status(404).json({
                message: 'Admin not found in this DB',
            });
        }

        await prisma.admin.update({
            where: { id: adminId },
            data: {
                currentStudentCount: 0,
            },
        });

        res.json({
            success: true,
            message: 'Count reset to 0',
        });
    } catch (error) {
        console.error('[fixStudentCount]', error);

        res.status(500).json({
            message: error.message,
        });
    }
};

// ==========================================================
// GET /admin/ca/all
// ==========================================================
exports.getAssessments = async (req, res) => {
    try {
        if (!['admin', 'superadmin'].includes(req.user.role)) {
            return res.status(403).json({
                success: false,
                message: 'Access denied.',
            });
        }

        const {
            termId,
            sessionId,
            classId,
            subjectId,
            teacherId,
            status,
            search,
            page,
            limit,
        } = req.query;

        const tenantFilter = getTenantFilter(req);

        const take = Math.min(Math.max(parseInt(limit) || 20, 1), 100);
        const pageNum = Math.max(parseInt(page) || 1, 1);
        const skip = (pageNum - 1) * take;

        const where = {
            ...tenantFilter,
            isActive: true,
        };

        const tId = toInt(termId);
        if (tId) where.termId = tId;

        const seId = toInt(sessionId);
        if (seId) where.sessionId = seId;

        const cId = toInt(classId);
        if (cId) where.classId = cId;

        const suId = toInt(subjectId);
        if (suId) where.subjectId = suId;

        const teId = toInt(teacherId);
        if (teId) where.teacherId = teId;

        if (
            status &&
            ['submitted', 'draft', 'approved'].includes(status)
        ) {
            where.status = status;
        }

        const q = (search || '').trim();

        if (q) {
            const ids = await resolveStudentIdsForSearch(
                q,
                tenantFilter
            );

            where.studentId = {
                in: ids,
            };
        }

        const [rows, total, statusGroups] = await prisma.$transaction([
            prisma.continuousAssessment.findMany({
                where,
                orderBy: {
                    createdAt: 'desc',
                },
                skip,
                take,
            }),

            prisma.continuousAssessment.count({
                where,
            }),

            prisma.continuousAssessment.groupBy({
                by: ['status'],
                where,
                _count: {
                    _all: true,
                },
            }),
        ]);

        res.json({
            success: true,
            data: await hydrateAssessments(rows),
            total,
            page: pageNum,
            limit: take,
            summary: {
                total,
                byStatus: statusGroups.map((g) => ({
                    status: g.status,
                    count: g._count._all,
                })),
            },
        });
    } catch (error) {
        console.error('[getAssessments]', error);

        res.status(500).json({
            success: false,
            message: 'Internal server error',
            error: error.message,
        });
    }
};

// ==========================================================
// GET /admin/ca/all-approved
// ==========================================================
exports.getAllApproved = async (req, res) => {
    try {
        if (!['admin', 'superadmin'].includes(req.user.role)) {
            return res.status(403).json({
                success: false,
                message: 'Access denied.',
            });
        }

        const {
            classId,
            subjectId,
            termId,
            sessionId,
            search,
            page,
            limit,
        } = req.query;

        const tenantFilter = getTenantFilter(req);

        const take = Math.min(Math.max(parseInt(limit) || 20, 1), 100);
        const pageNum = Math.max(parseInt(page) || 1, 1);
        const skip = (pageNum - 1) * take;

        const where = {
            ...tenantFilter,
            isActive: true,
            status: 'approved',
        };

        const cId = toInt(classId);
        if (cId) where.classId = cId;

        const suId = toInt(subjectId);
        if (suId) where.subjectId = suId;

        const tId = toInt(termId);
        if (tId) where.termId = tId;

        const seId = toInt(sessionId);
        if (seId) where.sessionId = seId;

        const q = (search || '').trim();

        if (q) {
            const ids = await resolveStudentIdsForSearch(
                q,
                tenantFilter
            );

            where.studentId = {
                in: ids,
            };
        }

        const [rows, total, termGroups] = await prisma.$transaction([
            prisma.continuousAssessment.findMany({
                where,
                orderBy: {
                    createdAt: 'desc',
                },
                skip,
                take,
            }),

            prisma.continuousAssessment.count({
                where,
            }),

            prisma.continuousAssessment.groupBy({
                by: ['termId', 'sessionId'],
                where,
                _count: {
                    _all: true,
                },
            }),
        ]);

        const tIds = [
            ...new Set(
                termGroups
                    .map((g) => g.termId)
                    .filter((v) => v != null)
            ),
        ];

        const seIds = [
            ...new Set(
                termGroups
                    .map((g) => g.sessionId)
                    .filter((v) => v != null)
            ),
        ];

        const [terms, sessions] = await Promise.all([
            tIds.length
                ? prisma.term.findMany({
                    where: {
                        ...tenantFilter,
                        id: { in: tIds },
                    },
                })
                : Promise.resolve([]),

            seIds.length
                ? prisma.session.findMany({
                    where: {
                        ...tenantFilter,
                        id: { in: seIds },
                    },
                })
                : Promise.resolve([]),
        ]);

        const tMap = new Map(terms.map((x) => [x.id, x]));
        const seMap = new Map(sessions.map((x) => [x.id, x]));

        res.json({
            success: true,
            data: await hydrateAssessments(rows),
            total,
            page: pageNum,
            limit: take,
            summary: {
                total,
                byTerm: termGroups
                    .map((g) => ({
                        termId: g.termId,
                        termName: tMap.get(g.termId)?.name || '',
                        sessionId: g.sessionId,
                        sessionName: seMap.get(g.sessionId)?.name || '',
                        count: g._count._all,
                    }))
                    .sort(
                        (a, b) =>
                            (a.sessionName || '').localeCompare(
                                b.sessionName || ''
                            ) ||
                            (a.termName || '').localeCompare(
                                b.termName || ''
                            )
                    ),
            },
        });
    } catch (error) {
        console.error('[getAllApproved]', error);

        res.status(500).json({
            success: false,
            message: 'Internal server error',
            error: error.message,
        });
    }
};

// ==========================================================
// GET /admin/ca/classes-with-approved
// ==========================================================
exports.getClassesWithApproved = async (req, res) => {
    try {
        if (!['admin', 'superadmin'].includes(req.user.role)) {
            return res.status(403).json({
                success: false,
                message: 'Access denied.',
            });
        }

        const { termId, sessionId } = req.query;
        const tenantFilter = getTenantFilter(req);

        const where = {
            ...tenantFilter,
            status: 'approved',
            isActive: true,
        };

        const tId = toInt(termId);
        if (tId) where.termId = tId;

        const seId = toInt(sessionId);
        if (seId) where.sessionId = seId;

        const groups = await prisma.continuousAssessment.groupBy({
            by: ['classId'],
            where,
            _count: {
                _all: true,
            },
        });

        const classIds = groups.map((g) => g.classId);

        const classes = classIds.length
            ? await prisma.class.findMany({
                where: {
                    ...tenantFilter,
                    id: { in: classIds },
                },
            })
            : [];

        const cMap = new Map(classes.map((c) => [c.id, c]));

        const data = groups
            .map((g) => ({
                classId: g.classId,
                className: cMap.get(g.classId)?.name || 'Unknown',
                classFullName:
                    classFullNameOf(cMap.get(g.classId)) || 'Unknown',
                approvedRecords: g._count._all,
            }))
            .sort((a, b) =>
                a.className.localeCompare(b.className)
            );

        res.json({
            success: true,
            data,
        });
    } catch (error) {
        console.error('[getClassesWithApproved]', error);

        res.status(500).json({
            success: false,
            message: 'Internal server error',
            error: error.message,
        });
    }
};

// ==========================================================
// GET /admin/ca/classes/:classId/subjects-with-approved
// ==========================================================
exports.getSubjectsWithApproved = async (req, res) => {
    try {
        if (!['admin', 'superadmin'].includes(req.user.role)) {
            return res.status(403).json({
                success: false,
                message: 'Access denied.',
            });
        }

        const cid = toInt(req.params.classId);

        if (!cid) {
            return res.status(400).json({
                success: false,
                message: 'Invalid classId',
            });
        }

        const { termId, sessionId } = req.query;
        const tenantFilter = getTenantFilter(req);

        const where = {
            ...tenantFilter,
            status: 'approved',
            isActive: true,
            classId: cid,
        };

        const tId = toInt(termId);
        if (tId) where.termId = tId;

        const seId = toInt(sessionId);
        if (seId) where.sessionId = seId;

        const groups = await prisma.continuousAssessment.groupBy({
            by: ['subjectId'],
            where,
            _count: {
                _all: true,
            },
        });

        const subjectIds = groups.map((g) => g.subjectId);

        const subjects = subjectIds.length
            ? await prisma.subject.findMany({
                where: {
                    ...tenantFilter,
                    id: { in: subjectIds },
                },
            })
            : [];

        const suMap = new Map(subjects.map((s) => [s.id, s]));

        const data = groups
            .map((g) => ({
                subjectId: g.subjectId,
                subjectName:
                    suMap.get(g.subjectId)?.name || 'Unknown',
                approvedRecords: g._count._all,
            }))
            .sort((a, b) =>
                a.subjectName.localeCompare(b.subjectName)
            );

        res.json({
            success: true,
            data,
        });
    } catch (error) {
        console.error('[getSubjectsWithApproved]', error);

        res.status(500).json({
            success: false,
            message: 'Internal server error',
            error: error.message,
        });
    }
};

// ==========================================================
// GET /admin/ca/clear-approval-status/preview
// ==========================================================
exports.previewClearApproval = async (req, res) => {
    try {
        if (!['admin', 'superadmin'].includes(req.user.role)) {
            return res.status(403).json({
                success: false,
                message: 'Access denied.',
            });
        }

        const {
            classId,
            subjectId,
            termId,
            sessionId,
        } = req.query;

        const cid = toInt(classId);

        if (!cid) {
            return res.status(400).json({
                success: false,
                message: 'classId is required',
            });
        }

        const tenantFilter = getTenantFilter(req);

        const where = {
            ...tenantFilter,
            status: 'approved',
            isActive: true,
            classId: cid,
        };

        const suId = toInt(subjectId);
        if (suId) where.subjectId = suId;

        const tId = toInt(termId);
        if (tId) where.termId = tId;

        const seId = toInt(sessionId);
        if (seId) where.sessionId = seId;

        const [cas, cls, su] = await Promise.all([
            prisma.continuousAssessment.findMany({
                where,
                select: {
                    id: true,
                    studentId: true,
                    totalScore: true,
                    grade: true,
                },
                orderBy: {
                    createdAt: 'desc',
                },
            }),

            prisma.class.findFirst({
                where: {
                    ...tenantFilter,
                    id: cid,
                },
            }),

            suId
                ? prisma.subject.findFirst({
                    where: {
                        ...tenantFilter,
                        id: suId,
                    },
                })
                : Promise.resolve(null),
        ]);

        const studentIds = [
            ...new Set(cas.map((r) => r.studentId)),
        ];

        const students = studentIds.length
            ? await prisma.student.findMany({
                where: {
                    ...tenantFilter,
                    id: { in: studentIds },
                },
            })
            : [];

        const sMap = new Map(students.map((s) => [s.id, s]));

        res.json({
            success: true,
            data: {
                classInfo: {
                    classId: cid,
                    className: cls?.name || 'Unknown',
                    classFullName:
                        classFullNameOf(cls) || 'Unknown',
                },

                subjectInfo: su
                    ? {
                        subjectId: su.id,
                        subjectName: su.name,
                        name: su.name,
                    }
                    : null,

                totalRecords: cas.length,

                students: cas.map((r) => {
                    const st = sMap.get(r.studentId);

                    return {
                        studentId: r.studentId,
                        name: st
                            ? `${st.firstName} ${st.lastName}`.trim()
                            : 'Unknown',
                        admissionNumber:
                            st?.admissionNumber || '',
                        totalScore: r.totalScore,
                        grade: r.grade,
                        assessmentId: r.id,
                    };
                }),
            },
        });
    } catch (error) {
        console.error('[previewClearApproval]', error);

        res.status(500).json({
            success: false,
            message: 'Internal server error',
            error: error.message,
        });
    }
};

// ==========================================================
// PATCH /admin/ca/clear-approval-status
// ==========================================================
exports.clearApprovalStatus = async (req, res) => {
    try {
        if (!['admin', 'superadmin'].includes(req.user.role)) {
            return res.status(403).json({
                success: false,
                message: 'Access denied.',
            });
        }

        const {
            classId,
            subjectId,
            termId,
            sessionId,
        } = req.body || {};

        const resetTo = ALLOWED_RESET_TO.includes(req.body?.resetTo)
            ? req.body.resetTo
            : 'draft';

        const cid = toInt(classId);

        if (!cid) {
            return res.status(400).json({
                success: false,
                message: 'classId is required',
            });
        }

        const tenantFilter = getTenantFilter(req);

        const where = {
            ...tenantFilter,
            status: 'approved',
            classId: cid,
        };

        const suId = toInt(subjectId);
        if (suId) where.subjectId = suId;

        const tId = toInt(termId);
        if (tId) where.termId = tId;

        const seId = toInt(sessionId);
        if (seId) where.sessionId = seId;

        const result = await prisma.continuousAssessment.updateMany({
            where,
            data: {
                status: resetTo,
                approvedBy: null,
                approvedAt: null,
            },
        });

        let subjectInfo = null;

        if (suId) {
            const su = await prisma.subject.findFirst({
                where: {
                    ...tenantFilter,
                    id: suId,
                },
            });

            if (su) {
                subjectInfo = {
                    subjectId: su.id,
                    subjectName: su.name,
                    name: su.name,
                };
            }
        }

        res.json({
            success: true,
            message: `Cleared approval for ${result.count} record(s) — reset to "${resetTo}".`,
            data: {
                recordsAffected: result.count,
                modified: result.count,
                resetTo,
                subjectInfo,
            },
        });
    } catch (error) {
        console.error('[clearApprovalStatus]', error);

        res.status(500).json({
            success: false,
            message: 'Internal server error',
            error: error.message,
        });
    }
};

// ==========================================================
// PATCH /admin/ca/clear-approval-status/by-ids
// ==========================================================
exports.clearApprovalByIds = async (req, res) => {
    try {
        if (!['admin', 'superadmin'].includes(req.user.role)) {
            return res.status(403).json({
                success: false,
                message: 'Access denied.',
            });
        }

        const {
            assessmentIds,
            resetTo: rawReset,
        } = req.body || {};

        const resetTo = ALLOWED_RESET_TO.includes(rawReset)
            ? rawReset
            : 'draft';

        if (
            !Array.isArray(assessmentIds) ||
            assessmentIds.length === 0
        ) {
            return res.status(400).json({
                success: false,
                message: 'assessmentIds array is required',
            });
        }

        const tenantFilter = getTenantFilter(req);

        const ids = [
            ...new Set(
                assessmentIds
                    .map(Number)
                    .filter(
                        (id) =>
                            Number.isSafeInteger(id) && id > 0
                    )
            ),
        ];

        if (!ids.length) {
            return res.status(400).json({
                success: false,
                message: 'No valid assessment IDs provided.',
            });
        }

        const result = await prisma.continuousAssessment.updateMany({
            where: {
                ...tenantFilter,
                id: { in: ids },
                status: 'approved',
            },
            data: {
                status: resetTo,
                approvedBy: null,
                approvedAt: null,
            },
        });

        res.json({
            success: true,
            message: `Cleared ${result.count} of ${ids.length} assessment(s) — reset to "${resetTo}".`,
            data: {
                requested: ids.length,
                found: result.count,
                modified: result.count,
                resetTo,
            },
        });
    } catch (error) {
        console.error('[clearApprovalByIds]', error);

        res.status(500).json({
            success: false,
            message: 'Internal server error',
            error: error.message,
        });
    }
};
