
const prisma = require('../config/db');
const { getTenantFilter } = require('../utils/helpers');

// ============================================
// HELPER: SAFELY GET ADMIN ID
// ============================================

const getAdminId = (req) => {
    const rawId =
        req.user?.role === 'admin'
            ? req.user?.id
            : req.user?.adminId;

    const adminId = Number(rawId);

    if (!Number.isInteger(adminId) || adminId <= 0) {
        throw new Error(
            `Invalid admin ID for authenticated ${req.user?.role || 'unknown'} user.`
        );
    }

    return adminId;
};

// ============================================
// HELPER: CALCULATE GRADE
// ============================================

const calculateGrade = async (score, adminId) => {
    const gradingSystem = await prisma.gradingSystem.findFirst({
        where: {
            adminId,
            isDefault: true,
            isActive: true
        }
    }) || await prisma.gradingSystem.findFirst({
        where: {
            adminId,
            isActive: true
        }
    });

    if (!gradingSystem) {
        if (score >= 70) return { grade: 'A', remark: 'Excellent' };
        if (score >= 60) return { grade: 'B', remark: 'Very Good' };
        if (score >= 50) return { grade: 'C', remark: 'Good' };
        if (score >= 40) return { grade: 'D', remark: 'Fair' };

        return { grade: 'F', remark: 'Poor' };
    }

    const grades = gradingSystem.grades || [];

    const gradeEntry = grades.find(
        g => score >= g.minScore && score <= g.maxScore
    );

    return gradeEntry
        ? {
            grade: gradeEntry.grade,
            remark: gradeEntry.remark || ''
        }
        : {
            grade: 'F',
            remark: 'Poor'
        };
};

// ============================================
// GET - GET CA ENTRIES
// ============================================

exports.getCAs = async (req, res) => {
    try {
        const query = {
            ...getTenantFilter(req),
            isActive: true
        };

        if (req.user.role === 'teacher') {
            query.teacherId = parseInt(req.user.id);
        }

        const assessments = await prisma.continuousAssessment.findMany({
            where: query,
            orderBy: {
                createdAt: 'desc'
            }
        });

        if (assessments.length === 0) {
            return res.json({
                success: true,
                data: []
            });
        }

        const studentIds = [
            ...new Set(assessments.map(a => a.studentId))
        ];

        const classIds = [
            ...new Set(assessments.map(a => a.classId))
        ];

        const subjectIds = [
            ...new Set(assessments.map(a => a.subjectId))
        ];

        const termIds = [
            ...new Set(assessments.map(a => a.termId))
        ];

        const sessionIds = [
            ...new Set(assessments.map(a => a.sessionId))
        ];

        const teacherIds = [
            ...new Set(assessments.map(a => a.teacherId))
        ];

        const [
            students,
            classes,
            subjects,
            terms,
            sessions,
            teachers
        ] = await Promise.all([
            prisma.student.findMany({
                where: {
                    id: { in: studentIds }
                }
            }),

            prisma.class.findMany({
                where: {
                    id: { in: classIds }
                }
            }),

            prisma.subject.findMany({
                where: {
                    id: { in: subjectIds }
                }
            }),

            prisma.term.findMany({
                where: {
                    id: { in: termIds }
                }
            }),

            prisma.session.findMany({
                where: {
                    id: { in: sessionIds }
                }
            }),

            prisma.teacher.findMany({
                where: {
                    id: { in: teacherIds }
                }
            })
        ]);

        const mapById = arr =>
            new Map(arr.map(item => [item.id, item]));

        const studentMap = mapById(students);
        const classMap = mapById(classes);
        const subjectMap = mapById(subjects);
        const termMap = mapById(terms);
        const sessionMap = mapById(sessions);
        const teacherMap = mapById(teachers);

        const populatedAssessments = assessments.map(a => ({
            ...a,
            studentId: studentMap.get(a.studentId) || null,
            classId: classMap.get(a.classId) || null,
            subjectId: subjectMap.get(a.subjectId) || null,
            termId: termMap.get(a.termId) || null,
            sessionId: sessionMap.get(a.sessionId) || null,
            teacherId: teacherMap.get(a.teacherId) || null
        }));

        res.json({
            success: true,
            data: populatedAssessments
        });

    } catch (error) {
        console.error('[GET CA] Error:', error);

        res.status(500).json({
            success: false,
            message: 'Internal server error',
            error: error.message
        });
    }
};

// ============================================
// GET - TEACHER ELIGIBLE CLASSES AND SUBJECTS
// ============================================

exports.getTeacherCAEligible = async (req, res) => {
    try {
        if (req.user.role !== 'teacher') {
            return res.status(403).json({
                success: false,
                message: 'Access denied. Teacher role required.'
            });
        }

        const assignments = await prisma.teacherAssignment.findMany({
            where: {
                ...getTenantFilter(req),
                teacherId: parseInt(req.user.id),
                isActive: true
            }
        });

        if (assignments.length === 0) {
            return res.json({
                success: true,
                data: [],
                message: 'No class-subject assignments found. Contact admin.'
            });
        }

        const classIds = [
            ...new Set(assignments.map(a => a.classId))
        ];

        const subjectIds = [
            ...new Set(assignments.map(a => a.subjectId))
        ];

        const [classes, subjects] = await Promise.all([
            prisma.class.findMany({
                where: {
                    id: { in: classIds }
                }
            }),

            prisma.subject.findMany({
                where: {
                    id: { in: subjectIds }
                }
            })
        ]);

        const classMap = new Map(classes.map(c => [c.id, c]));
        const subjectMap = new Map(subjects.map(s => [s.id, s]));

        const groupedByClass = {};

        for (const assignment of assignments) {
            const classData = classMap.get(assignment.classId);

            if (!classData) continue;

            if (!groupedByClass[assignment.classId]) {
                groupedByClass[assignment.classId] = {
                    classId: assignment.classId,
                    className: classData.name,
                    classLevel: classData.level,
                    classSection: classData.section,
                    classSession: classData.session,
                    subjects: []
                };
            }

            const subjectData = subjectMap.get(assignment.subjectId);

            groupedByClass[assignment.classId].subjects.push({
                subjectId: assignment.subjectId,
                subjectName: subjectData?.name || 'Unknown',
                subjectCode: subjectData?.code || 'N/A',
                assignmentId: assignment.id
            });
        }

        const result = Object.values(groupedByClass);

        res.json({
            success: true,
            data: result,
            message: `Found ${result.length} class(es) with ${assignments.length} subject assignment(s)`
        });

    } catch (error) {
        console.error('[TEACHER CA ELIGIBLE] Error:', error);

        res.status(500).json({
            success: false,
            message: 'Internal server error',
            error: error.message
        });
    }
};


// ============================================
// GET - TEACHER CA ENTRY PROGRESS
//
// Shows:
// - Total assigned class-subject combinations
// - Subjects with at least one saved CA record
// - Completed subjects
// - Subjects in progress
// - Subjects not started
// - Students entered per subject
// - Students remaining per subject
// - Overall completion percentage
//
// IMPORTANT:
// Draft, submitted and approved CA records count
// as entered records.
//
// Even a saved zero-score CA record counts as
// entered. Submission eligibility is handled
// separately by submitForApproval.
// ============================================

exports.getTeacherCAProgress = async (req, res) => {
    try {
        if (req.user.role !== 'teacher') {
            return res.status(403).json({
                success: false,
                message: 'Access denied. Teacher role required.'
            });
        }

        const teacherId = Number(req.user.id);
        const tenantFilter = getTenantFilter(req);

        if (!Number.isInteger(teacherId) || teacherId <= 0) {
            return res.status(400).json({
                success: false,
                message: 'Invalid teacher ID.'
            });
        }

        // ------------------------------------
        // 1. VALIDATE TERM AND SESSION
        // ------------------------------------

        const requestedTermId = req.query.termId
            ? Number(req.query.termId)
            : null;

        const requestedSessionId = req.query.sessionId
            ? Number(req.query.sessionId)
            : null;

        if (
            (req.query.termId &&
                (!Number.isInteger(requestedTermId) || requestedTermId <= 0)) ||
            (req.query.sessionId &&
                (!Number.isInteger(requestedSessionId) || requestedSessionId <= 0))
        ) {
            return res.status(400).json({
                success: false,
                message: 'Invalid term or session ID.'
            });
        }

        // ------------------------------------
        // 2. GET ACTIVE TERM
        // ------------------------------------

        let term = requestedTermId
            ? await prisma.term.findFirst({
                where: {
                    ...tenantFilter,
                    id: requestedTermId
                }
            })
            : await prisma.term.findFirst({
                where: {
                    ...tenantFilter,
                    status: 'active',
                    isActive: true
                }
            });

        if (!term && !requestedTermId) {
            term = await prisma.term.findFirst({
                where: {
                    ...tenantFilter,
                    isActive: true
                },
                orderBy: {
                    startDate: 'desc'
                }
            });
        }

        if (!term) {
            return res.status(404).json({
                success: false,
                message: 'No active term found. Please select a valid term.'
            });
        }

        // ------------------------------------
        // 3. GET SESSION
        // ------------------------------------

        let session = requestedSessionId
            ? await prisma.session.findFirst({
                where: {
                    ...tenantFilter,
                    id: requestedSessionId
                }
            })
            : (
                term.sessionId
                    ? await prisma.session.findFirst({
                        where: {
                            ...tenantFilter,
                            id: term.sessionId
                        }
                    })
                    : null
            );

        if (!session && !requestedSessionId) {
            session = await prisma.session.findFirst({
                where: {
                    ...tenantFilter,
                    isActive: true
                },
                orderBy: {
                    name: 'desc'
                }
            });
        }

        if (!session) {
            return res.status(404).json({
                success: false,
                message: 'No active session found. Please select a valid session.'
            });
        }

        // ------------------------------------
        // 4. GET TEACHER ASSIGNMENTS
        // ------------------------------------

        const assignments = await prisma.teacherAssignment.findMany({
            where: {
                ...tenantFilter,
                teacherId,
                isActive: true
            },
            select: {
                id: true,
                classId: true,
                subjectId: true
            }
        });

        // ------------------------------------
        // 5. REMOVE DUPLICATE ASSIGNMENTS
        // ------------------------------------

        const assignmentMap = new Map();

        assignments.forEach(assignment => {
            const key = `${assignment.classId}_${assignment.subjectId}`;

            if (!assignmentMap.has(key)) {
                assignmentMap.set(key, {
                    assignmentId: assignment.id,
                    classId: assignment.classId,
                    subjectId: assignment.subjectId
                });
            }
        });

        const uniqueAssignments = Array.from(
            assignmentMap.values()
        );

        // ------------------------------------
        // 6. HANDLE NO ASSIGNMENTS
        // ------------------------------------

        if (uniqueAssignments.length === 0) {
            const emptySummary = {
                assignedSubjects: 0,
                totalAssignedSubjects: 0,

                enteredSubjects: 0,
                subjectsStarted: 0,

                completedSubjects: 0,
                subjectsCompleted: 0,

                inProgressSubjects: 0,

                notStartedSubjects: 0,
                subjectsNotStarted: 0,

                totalStudents: 0,
                studentsEntered: 0,
                studentsRemaining: 0,

                overallPercentage: 0,
                progressPercentage: 0
            };

            return res.json({
                success: true,
                message: 'No class-subject assignments found.',

                data: {
                    termInfo: {
                        id: term.id,
                        name: term.name,
                        status: term.status
                    },

                    sessionInfo: {
                        id: session.id,
                        name: session.name
                    },

                    overall: emptySummary,
                    summary: emptySummary,

                    classes: []
                }
            });
        }

        const classIds = [
            ...new Set(uniqueAssignments.map(a => a.classId))
        ];

        const subjectIds = [
            ...new Set(uniqueAssignments.map(a => a.subjectId))
        ];

        // ------------------------------------
        // 7. GET CLASSES AND SUBJECTS
        // ------------------------------------

        const [classes, subjects] = await Promise.all([
            prisma.class.findMany({
                where: {
                    ...tenantFilter,
                    id: { in: classIds }
                }
            }),

            prisma.subject.findMany({
                where: {
                    ...tenantFilter,
                    id: { in: subjectIds }
                }
            })
        ]);

        const classMap = new Map(
            classes.map(item => [item.id, item])
        );

        const subjectMap = new Map(
            subjects.map(item => [item.id, item])
        );

        // ------------------------------------
        // 8. GET STUDENTS IN ASSIGNED CLASSES
        // ------------------------------------

        const students = await prisma.student.findMany({
            where: {
                ...tenantFilter,
                classId: { in: classIds },
                isDeleted: { not: true }
            },
            select: {
                id: true,
                classId: true
            }
        });

        const studentsByClass = new Map();

        students.forEach(student => {
            if (!studentsByClass.has(student.classId)) {
                studentsByClass.set(student.classId, []);
            }

            studentsByClass.get(student.classId).push(student.id);
        });

        // ------------------------------------
        // 9. GET SAVED CA RECORDS
        //
        // Do not filter by status.
        //
        // Draft, submitted and approved records
        // all count as saved CA entries.
        //
        // A saved record with zero scores also
        // counts as entered.
        // ------------------------------------

        const existingCA = await prisma.continuousAssessment.findMany({
            where: {
                ...tenantFilter,
                teacherId,
                classId: { in: classIds },
                subjectId: { in: subjectIds },
                termId: term.id,
                sessionId: session.id,
                isActive: true
            },
            select: {
                studentId: true,
                classId: true,
                subjectId: true,
                status: true
            }
        });

        // ------------------------------------
        // 10. GROUP SAVED CA RECORDS
        // ------------------------------------

        const caProgressMap = new Map();

        existingCA.forEach(ca => {
            const key = `${ca.classId}_${ca.subjectId}`;

            if (!caProgressMap.has(key)) {
                caProgressMap.set(key, new Set());
            }

            caProgressMap.get(key).add(ca.studentId);
        });

        // ------------------------------------
        // 11. BUILD PROGRESS COUNTS
        // ------------------------------------

        const progressByClass = new Map();

        let assignedSubjects = 0;
        let enteredSubjects = 0;
        let completedSubjects = 0;
        let inProgressSubjects = 0;
        let notStartedSubjects = 0;

        let totalStudents = 0;
        let studentsEntered = 0;
        let studentsRemaining = 0;

        uniqueAssignments.forEach(assignment => {
            const classData = classMap.get(assignment.classId);
            const subjectData = subjectMap.get(assignment.subjectId);

            if (!classData || !subjectData) {
                return;
            }

            const key = `${assignment.classId}_${assignment.subjectId}`;

            const classStudentIds =
                studentsByClass.get(assignment.classId) || [];

            const enteredStudentSet =
                caProgressMap.get(key) || new Set();

            const classTotalStudents = classStudentIds.length;

            // Count only currently enrolled students.
            const enteredStudentIds = classStudentIds.filter(
                studentId => enteredStudentSet.has(studentId)
            );

            const enteredStudents = enteredStudentIds.length;

            const remainingStudents = Math.max(
                classTotalStudents - enteredStudents,
                0
            );

            const percentage = classTotalStudents > 0
                ? Math.round(
                    (enteredStudents / classTotalStudents) * 100
                )
                : 0;

            // --------------------------------
            // DETERMINE SUBJECT STATUS
            // --------------------------------

            let status = 'not_started';

            if (enteredStudents > 0 && remainingStudents > 0) {
                status = 'in_progress';
            }

            if (
                classTotalStudents > 0 &&
                enteredStudents === classTotalStudents
            ) {
                status = 'completed';
            }

            // --------------------------------
            // UPDATE SUMMARY COUNTS
            // --------------------------------

            assignedSubjects++;

            if (enteredStudents > 0) {
                enteredSubjects++;
            }

            if (status === 'completed') {
                completedSubjects++;
            } else if (status === 'in_progress') {
                inProgressSubjects++;
            } else {
                notStartedSubjects++;
            }

            totalStudents += classTotalStudents;
            studentsEntered += enteredStudents;
            studentsRemaining += remainingStudents;

            // --------------------------------
            // SUBJECT PROGRESS DETAILS
            // --------------------------------

            const subjectProgress = {
                assignmentId: assignment.assignmentId,

                classId: assignment.classId,
                className: classData.name,
                classLevel: classData.level,
                classSection: classData.section,

                subjectId: assignment.subjectId,
                subjectName: subjectData.name,
                subjectCode: subjectData.code || 'N/A',

                totalStudents: classTotalStudents,
                enteredStudents,
                remainingStudents,

                percentage,
                status
            };

            if (!progressByClass.has(assignment.classId)) {
                progressByClass.set(assignment.classId, {
                    classId: assignment.classId,
                    className: classData.name,
                    classLevel: classData.level,
                    classSection: classData.section,
                    totalStudents: classTotalStudents,
                    subjects: []
                });
            }

            progressByClass.get(assignment.classId).subjects.push(
                subjectProgress
            );
        });

        // ------------------------------------
        // 12. CALCULATE OVERALL PERCENTAGE
        // ------------------------------------

        const overallPercentage = totalStudents > 0
            ? Math.round(
                (studentsEntered / totalStudents) * 100
            )
            : 0;

        // ------------------------------------
        // 13. SUMMARY
        //
        // Return both the original field names
        // and the frontend-compatible names.
        // ------------------------------------

        const summary = {
            assignedSubjects,
            totalAssignedSubjects: assignedSubjects,

            enteredSubjects,
            subjectsStarted: enteredSubjects,

            completedSubjects,
            subjectsCompleted: completedSubjects,

            inProgressSubjects,

            notStartedSubjects,
            subjectsNotStarted: notStartedSubjects,

            totalStudents,
            studentsEntered,
            studentsRemaining,

            overallPercentage,
            progressPercentage: overallPercentage
        };

        // ------------------------------------
        // 14. RETURN RESPONSE
        // ------------------------------------

        return res.json({
            success: true,
            message: 'Teacher CA entry progress retrieved successfully.',

            data: {
                termInfo: {
                    id: term.id,
                    name: term.name,
                    status: term.status
                },

                sessionInfo: {
                    id: session.id,
                    name: session.name
                },

                // Both structures are supplied to
                // support existing frontend readers.
                overall: summary,
                summary,

                classes: Array.from(progressByClass.values())
            }
        });

    } catch (error) {
        console.error('[TEACHER CA PROGRESS] Error:', {
            message: error.message,
            code: error.code,
            stack: error.stack,
            teacherId: req.user?.id,
            adminId: req.user?.adminId,
            termId: req.query?.termId,
            sessionId: req.query?.sessionId
        });

        return res.status(500).json({
            success: false,
            message: 'Internal server error while retrieving CA progress.',
            error: error.message
        });
    }
};


// ============================================
// GET - STUDENTS IN A CLASS FOR CA UPLOAD
// ============================================

exports.getTeacherCAStudents = async (req, res) => {
    try {
        if (req.user.role !== 'teacher') {
            return res.status(403).json({
                success: false,
                message: 'Access denied. Teacher role required.'
            });
        }

        const classId = parseInt(req.params.classId);
        const subjectId = parseInt(req.params.subjectId);

        const { termId, sessionId } = req.query;
        const tenantFilter = getTenantFilter(req);

        const assignment = await prisma.teacherAssignment.findFirst({
            where: {
                ...tenantFilter,
                teacherId: parseInt(req.user.id),
                classId,
                subjectId,
                isActive: true
            }
        });

        if (!assignment) {
            return res.status(403).json({
                success: false,
                message: 'Access denied. You are not assigned to this class and subject.'
            });
        }

        const students = await prisma.student.findMany({
            where: {
                ...tenantFilter,
                classId,
                isDeleted: { not: true }
            },
            select: {
                id: true,
                firstName: true,
                lastName: true,
                admissionNumber: true,
                gender: true
            },
            orderBy: [
                { lastName: 'asc' },
                { firstName: 'asc' }
            ]
        });

        if (students.length === 0) {
            return res.json({
                success: true,
                data: [],
                classInfo: null,
                subjectInfo: null,
                message: 'No students found in this class.'
            });
        }

        const classInfo = await prisma.class.findUnique({
            where: { id: classId }
        });

        const subjectInfo = await prisma.subject.findUnique({
            where: { id: subjectId }
        });

        let term = termId
            ? await prisma.term.findFirst({
                where: {
                    ...tenantFilter,
                    id: parseInt(termId)
                }
            })
            : await prisma.term.findFirst({
                where: {
                    ...tenantFilter,
                    status: 'active',
                    isActive: true
                }
            });

        if (!term) {
            term = await prisma.term.findFirst({
                where: {
                    ...tenantFilter,
                    isActive: true
                },
                orderBy: {
                    startDate: 'desc'
                }
            });
        }

        let session = sessionId
            ? await prisma.session.findFirst({
                where: {
                    ...tenantFilter,
                    id: parseInt(sessionId)
                }
            })
            : (
                term?.sessionId
                    ? await prisma.session.findFirst({
                        where: {
                            ...tenantFilter,
                            id: term.sessionId
                        }
                    })
                    : null
            );

        if (!session) {
            session = await prisma.session.findFirst({
                where: {
                    ...tenantFilter,
                    isActive: true
                },
                orderBy: {
                    name: 'desc'
                }
            });
        }

        const studentIds = students.map(s => s.id);

        const existingCA = await prisma.continuousAssessment.findMany({
            where: {
                ...tenantFilter,
                studentId: { in: studentIds },
                classId,
                subjectId,
                termId: term?.id || 0,
                sessionId: session?.id || 0
            }
        });

        const caMap = {};

        existingCA.forEach(ca => {
            caMap[ca.studentId] = ca;
        });

        const studentsWithCA = students.map(student => {
            const existing = caMap[student.id];

            return {
                studentId: student.id,
                firstName: student.firstName,
                lastName: student.lastName,
                admissionNumber: student.admissionNumber,
                gender: student.gender,

                existingCA: existing
                    ? {
                        id: existing.id,
                        testScore: existing.testScore,
                        noteTakingScore: existing.noteTakingScore,
                        assignmentScore: existing.assignmentScore,
                        totalCA: existing.totalCA,
                        examScore: existing.examScore,
                        totalScore: existing.totalScore,
                        grade: existing.grade,
                        remark: existing.remark,
                        status: existing.status
                    }
                    : null
            };
        });

        res.json({
            success: true,
            data: studentsWithCA,
            classInfo,
            subjectInfo,

            termInfo: term
                ? {
                    id: term.id,
                    name: term.name,
                    status: term.status
                }
                : null,

            sessionInfo: session
                ? {
                    id: session.id,
                    name: session.name
                }
                : null,

            stats: {
                totalStudents: students.length,
                withExistingCA: existingCA.length,
                withoutCA: students.length - existingCA.length
            }
        });

    } catch (error) {
        console.error('[TEACHER CA STUDENTS] Error:', error);

        res.status(500).json({
            success: false,
            message: 'Internal server error',
            error: error.message
        });
    }
};

// ============================================
// POST - UPLOAD CA FOR SINGLE STUDENT
// ============================================

exports.uploadCA = async (req, res) => {
    try {
        if (req.user.role !== 'teacher') {
            return res.status(403).json({
                success: false,
                message: 'Access denied. Teacher role required.'
            });
        }

        const {
            studentId,
            classId,
            subjectId,
            termId,
            sessionId,
            testScore,
            noteTakingScore,
            assignmentScore,
            examScore
        } = req.body;

        if (!studentId || !classId || !subjectId || !termId || !sessionId) {
            return res.status(400).json({
                success: false,
                message: 'Student, Class, Subject, Term, and Session are required.'
            });
        }

        const tenantFilter = getTenantFilter(req);
        const adminId = getAdminId(req);

        const assignment = await prisma.teacherAssignment.findFirst({
            where: {
                ...tenantFilter,
                teacherId: parseInt(req.user.id),
                classId: parseInt(classId),
                subjectId: parseInt(subjectId),
                isActive: true
            }
        });

        if (!assignment) {
            return res.status(403).json({
                success: false,
                message: 'Access denied. You are not assigned to this class and subject combination.'
            });
        }

        const student = await prisma.student.findFirst({
            where: {
                ...tenantFilter,
                id: parseInt(studentId),
                classId: parseInt(classId)
            }
        });

        if (!student) {
            return res.status(404).json({
                success: false,
                message: 'Student not found or not enrolled in this class.'
            });
        }

        const validateScore = (score, max) => {
            if (score === undefined || score === null) return 0;

            return Math.min(
                Math.max(Number(score) || 0, 0),
                max
            );
        };

        const vTest = validateScore(testScore, 20);
        const vNote = validateScore(noteTakingScore, 10);
        const vAssign = validateScore(assignmentScore, 10);
        const vExam = validateScore(examScore, 60);

        const totalCA = vTest + vNote + vAssign;
        const totalScore = totalCA + vExam;

        const { grade, remark } = await calculateGrade(
            totalScore,
            adminId
        );

        const existingCA = await prisma.continuousAssessment.findFirst({
            where: {
                ...tenantFilter,
                studentId: parseInt(studentId),
                subjectId: parseInt(subjectId),
                termId: parseInt(termId),
                sessionId: parseInt(sessionId)
            }
        });

        if (existingCA && existingCA.status === 'approved') {
            return res.status(400).json({
                success: false,
                message: 'Cannot modify approved assessment. Contact admin.'
            });
        }

        let assessment;

        if (existingCA) {
            assessment = await prisma.continuousAssessment.update({
                where: {
                    id: existingCA.id
                },
                data: {
                    testScore: vTest,
                    noteTakingScore: vNote,
                    assignmentScore: vAssign,
                    totalCA,
                    examScore: vExam,
                    totalScore,
                    grade,
                    remark,
                    teacherId: parseInt(req.user.id),
                    classId: parseInt(classId),
                    status: 'draft'
                }
            });
        } else {
            assessment = await prisma.continuousAssessment.create({
                data: {
                    ...tenantFilter,
                    studentId: parseInt(studentId),
                    classId: parseInt(classId),
                    subjectId: parseInt(subjectId),
                    termId: parseInt(termId),
                    sessionId: parseInt(sessionId),
                    teacherId: parseInt(req.user.id),
                    testScore: vTest,
                    noteTakingScore: vNote,
                    assignmentScore: vAssign,
                    totalCA,
                    examScore: vExam,
                    totalScore,
                    grade,
                    remark,
                    status: 'draft'
                }
            });
        }

        const [
            stu,
            cls,
            sub,
            ter,
            ses
        ] = await Promise.all([
            prisma.student.findUnique({
                where: { id: assessment.studentId }
            }),

            prisma.class.findUnique({
                where: { id: assessment.classId }
            }),

            prisma.subject.findUnique({
                where: { id: assessment.subjectId }
            }),

            prisma.term.findUnique({
                where: { id: assessment.termId }
            }),

            prisma.session.findUnique({
                where: { id: assessment.sessionId }
            })
        ]);

        const populatedAssessment = {
            ...assessment,
            studentId: stu,
            classId: cls,
            subjectId: sub,
            termId: ter,
            sessionId: ses
        };

        res.status(200).json({
            success: true,
            message: 'CA uploaded successfully',
            data: populatedAssessment
        });

    } catch (error) {
        console.error('[TEACHER CA UPLOAD] Error:', error);

        if (error.code === 'P2002') {
            return res.status(400).json({
                success: false,
                message: 'CA already exists for this student and subject.'
            });
        }

        res.status(500).json({
            success: false,
            message: 'Internal server error',
            error: error.message,
            code: error.code || null
        });
    }
};

// ============================================
// POST - BULK UPLOAD CA FOR MULTIPLE STUDENTS
// ============================================

exports.bulkUploadCA = async (req, res) => {
    try {
        if (req.user.role !== 'teacher') {
            return res.status(403).json({
                success: false,
                message: 'Access denied. Teacher role required.'
            });
        }

        const {
            classId,
            subjectId,
            termId,
            sessionId,
            assessments
        } = req.body;

        if (
            !classId ||
            !subjectId ||
            !termId ||
            !sessionId ||
            !Array.isArray(assessments) ||
            assessments.length === 0
        ) {
            return res.status(400).json({
                success: false,
                message: 'Class, Subject, Term, Session and at least one assessment are required.'
            });
        }

        const parsedClassId = Number(classId);
        const parsedSubjectId = Number(subjectId);
        const parsedTermId = Number(termId);
        const parsedSessionId = Number(sessionId);

        if (
            !Number.isInteger(parsedClassId) ||
            !Number.isInteger(parsedSubjectId) ||
            !Number.isInteger(parsedTermId) ||
            !Number.isInteger(parsedSessionId)
        ) {
            return res.status(400).json({
                success: false,
                message: 'Invalid class, subject, term or session ID.'
            });
        }

        const tenantFilter = getTenantFilter(req);
        const adminId = getAdminId(req);

        console.log('[TEACHER CA BULK UPLOAD] Started:', {
            teacherId: req.user.id,
            adminId,
            classId: parsedClassId,
            subjectId: parsedSubjectId,
            termId: parsedTermId,
            sessionId: parsedSessionId,
            assessmentsCount: assessments.length
        });

        const assignment = await prisma.teacherAssignment.findFirst({
            where: {
                ...tenantFilter,
                teacherId: parseInt(req.user.id),
                classId: parsedClassId,
                subjectId: parsedSubjectId,
                isActive: true
            }
        });

        if (!assignment) {
            return res.status(403).json({
                success: false,
                message: 'Access denied. You are not assigned to this class and subject combination.'
            });
        }

        const validateScore = (score, max) => {
            if (score === undefined || score === null) return 0;

            return Math.min(
                Math.max(Number(score) || 0, 0),
                max
            );
        };

        let created = 0;
        let updated = 0;
        let failed = 0;

        const errors = [];

        for (let i = 0; i < assessments.length; i++) {
            const ass = assessments[i];

            try {
                if (!ass || !ass.studentId) {
                    errors.push({
                        index: i,
                        message: 'Missing studentId'
                    });

                    failed++;
                    continue;
                }

                const parsedStudentId = Number(ass.studentId);

                if (
                    !Number.isInteger(parsedStudentId) ||
                    parsedStudentId <= 0
                ) {
                    errors.push({
                        index: i,
                        studentId: ass.studentId,
                        message: 'Invalid studentId'
                    });

                    failed++;
                    continue;
                }

                const vTest = validateScore(ass.testScore, 20);
                const vNote = validateScore(ass.noteTakingScore, 10);
                const vAssign = validateScore(ass.assignmentScore, 10);
                const vExam = validateScore(ass.examScore, 60);

                const totalCA = vTest + vNote + vAssign;
                const totalScore = totalCA + vExam;

                const { grade, remark } = await calculateGrade(
                    totalScore,
                    adminId
                );

                const existingCA = await prisma.continuousAssessment.findFirst({
                    where: {
                        ...tenantFilter,
                        studentId: parsedStudentId,
                        classId: parsedClassId,
                        subjectId: parsedSubjectId,
                        termId: parsedTermId,
                        sessionId: parsedSessionId
                    }
                });

                if (existingCA && existingCA.status === 'approved') {
                    errors.push({
                        index: i,
                        studentId: parsedStudentId,
                        message: 'Cannot modify approved assessment.'
                    });

                    failed++;
                    continue;
                }

                if (existingCA) {
                    await prisma.continuousAssessment.update({
                        where: {
                            id: existingCA.id
                        },
                        data: {
                            testScore: vTest,
                            noteTakingScore: vNote,
                            assignmentScore: vAssign,
                            totalCA,
                            examScore: vExam,
                            totalScore,
                            grade,
                            remark,
                            status: 'draft'
                        }
                    });

                    updated++;

                } else {
                    await prisma.continuousAssessment.create({
                        data: {
                            ...tenantFilter,
                            studentId: parsedStudentId,
                            classId: parsedClassId,
                            subjectId: parsedSubjectId,
                            termId: parsedTermId,
                            sessionId: parsedSessionId,
                            teacherId: parseInt(req.user.id),
                            testScore: vTest,
                            noteTakingScore: vNote,
                            assignmentScore: vAssign,
                            totalCA,
                            examScore: vExam,
                            totalScore,
                            grade,
                            remark,
                            status: 'draft'
                        }
                    });

                    created++;
                }

            } catch (err) {
                console.error('[TEACHER CA BULK UPLOAD] Student failed:', {
                    index: i,
                    studentId: ass?.studentId,
                    message: err.message,
                    code: err.code
                });

                errors.push({
                    index: i,
                    studentId: ass?.studentId || null,
                    message: err.message,
                    code: err.code || null
                });

                failed++;
            }
        }

        const summary = {
            created,
            updated,
            failed,
            total: assessments.length
        };

        console.log('[TEACHER CA BULK UPLOAD] Completed:', summary);

        return res.status(200).json({
            success: failed === 0,
            message: `Bulk upload completed. Created: ${created}, Updated: ${updated}, Failed: ${failed}.`,
            data: {
                summary,
                errors
            }
        });

    } catch (error) {
        console.error('[TEACHER CA BULK UPLOAD] ERROR:', {
            message: error.message,
            code: error.code,
            stack: error.stack,

            user: {
                id: req.user?.id,
                role: req.user?.role,
                adminId: req.user?.adminId
            },

            body: {
                classId: req.body?.classId,
                subjectId: req.body?.subjectId,
                termId: req.body?.termId,
                sessionId: req.body?.sessionId,

                assessmentsCount: Array.isArray(req.body?.assessments)
                    ? req.body.assessments.length
                    : null
            }
        });

        return res.status(500).json({
            success: false,
            message: 'Internal server error during bulk CA upload.',
            error: error.message,
            code: error.code || null
        });
    }
};

// ============================================
// PUT - SUBMIT CA FOR APPROVAL
//
// Zero total-score assessments are skipped.
// ============================================

exports.submitForApproval = async (req, res) => {
    try {
        if (req.user.role !== 'teacher') {
            return res.status(403).json({
                success: false,
                message: 'Access denied. Teacher role required.'
            });
        }

        const classId = parseInt(req.params.classId);
        const subjectId = parseInt(req.params.subjectId);

        const { termId, sessionId } = req.body;
        const tenantFilter = getTenantFilter(req);

        const assignment = await prisma.teacherAssignment.findFirst({
            where: {
                ...tenantFilter,
                teacherId: parseInt(req.user.id),
                classId,
                subjectId,
                isActive: true
            }
        });

        if (!assignment) {
            return res.status(403).json({
                success: false,
                message: 'Access denied. You are not assigned to this class and subject.'
            });
        }

        const draftAssessments = await prisma.continuousAssessment.findMany({
            where: {
                ...tenantFilter,
                teacherId: parseInt(req.user.id),
                classId,
                subjectId,
                termId: parseInt(termId),
                sessionId: parseInt(sessionId),
                status: 'draft',
                isActive: true
            },
            select: {
                id: true,
                totalScore: true
            }
        });

        const eligibleIds = draftAssessments
            .filter(ca => Number(ca.totalScore) > 0)
            .map(ca => ca.id);

        const skippedZeroScore = draftAssessments.filter(
            ca => Number(ca.totalScore) === 0
        ).length;

        let submitted = 0;

        if (eligibleIds.length > 0) {
            const result = await prisma.continuousAssessment.updateMany({
                where: {
                    ...tenantFilter,
                    id: { in: eligibleIds },
                    teacherId: parseInt(req.user.id),
                    status: 'draft',
                    isActive: true
                },
                data: {
                    status: 'submitted'
                }
            });

            submitted = result.count;
        }

        return res.json({
            success: true,
            message: `${submitted} assessment(s) submitted for approval. ${skippedZeroScore} zero-score assessment(s) skipped.`,
            data: {
                submitted,
                skippedZeroScore,
                totalDrafts: draftAssessments.length
            }
        });

    } catch (error) {
        console.error('[TEACHER CA SUBMIT] Error:', error);

        return res.status(500).json({
            success: false,
            message: 'Internal server error',
            error: error.message
        });
    }
};

// ============================================
// DELETE - DELETE DRAFT/SUBMITTED CA ENTRY
// ============================================

exports.deleteDraftCA = async (req, res) => {
    try {
        if (req.user.role !== 'teacher') {
            return res.status(403).json({
                success: false,
                message: 'Access denied. Teacher role required.'
            });
        }

        const id = parseInt(req.params.id);

        if (isNaN(id)) {
            return res.status(400).json({
                success: false,
                message: 'Invalid ID format.'
            });
        }

        const tenantFilter = getTenantFilter(req);

        const existingCA = await prisma.continuousAssessment.findFirst({
            where: {
                ...tenantFilter,
                id,
                isActive: true
            }
        });

        if (!existingCA) {
            return res.status(404).json({
                success: false,
                message: 'CA entry not found.'
            });
        }

        if (existingCA.status === 'approved') {
            return res.status(400).json({
                success: false,
                message: 'Cannot delete an approved assessment. Contact admin.'
            });
        }

        const assignment = await prisma.teacherAssignment.findFirst({
            where: {
                ...tenantFilter,
                teacherId: parseInt(req.user.id),
                classId: existingCA.classId,
                subjectId: existingCA.subjectId,
                isActive: true
            }
        });

        if (!assignment) {
            return res.status(403).json({
                success: false,
                message: 'Access denied. You are not assigned to this class and subject.'
            });
        }

        try {
            await prisma.continuousAssessment.delete({
                where: {
                    id: existingCA.id
                }
            });

        } catch (err) {
            if (err.code === 'P2025') {
                return res.status(404).json({
                    success: false,
                    message: 'CA entry not found.'
                });
            }

            throw err;
        }

        res.json({
            success: true,
            message: 'CA entry deleted successfully',
            data: {
                id: existingCA.id,
                studentId: existingCA.studentId
            }
        });

    } catch (error) {
        console.error('[TEACHER CA DELETE] Error:', error);

        res.status(500).json({
            success: false,
            message: 'Internal server error',
            error: error.message
        });
    }
};
