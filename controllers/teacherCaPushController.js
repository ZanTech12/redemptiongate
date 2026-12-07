
const prisma = require('../config/db');
const { getTenantFilter } = require('../utils/helpers');

// ============================================================
// HELPERS
// ============================================================

const parsePositiveInt = (value) => {
    const parsed = Number(value);

    if (!Number.isInteger(parsed) || parsed <= 0) {
        return null;
    }

    return parsed;
};

const getAdminId = (req) => {
    const role = String(req.user?.role || '').trim().toLowerCase();

    if (role === 'admin' || role === 'superadmin') {
        return parsePositiveInt(req.user.id);
    }

    return parsePositiveInt(req.user.adminId);
};

const getTenantWhere = (req, adminId) => {
    return {
        ...getTenantFilter(req),
        adminId
    };
};

const validateScore = (value, maximum, fieldName) => {
    if (value === undefined || value === null || value === '') {
        return {
            valid: true,
            value: null
        };
    }

    const number = Number(value);

    if (!Number.isFinite(number) || number < 0) {
        return {
            valid: false,
            message: `${fieldName} must be a valid non-negative number.`
        };
    }

    return {
        valid: true,
        value: Math.min(Math.round(number), maximum)
    };
};

const calculateGrade = async (score, adminId) => {
    const gradingSystem =
        await prisma.gradingSystem.findFirst({
            where: {
                adminId,
                isDefault: true,
                isActive: true
            }
        }) ||
        await prisma.gradingSystem.findFirst({
            where: {
                adminId,
                isActive: true
            }
        });

    if (!gradingSystem) {
        if (score >= 70) {
            return { grade: 'A', remark: 'Excellent' };
        }

        if (score >= 60) {
            return { grade: 'B', remark: 'Very Good' };
        }

        if (score >= 50) {
            return { grade: 'C', remark: 'Good' };
        }

        if (score >= 40) {
            return { grade: 'D', remark: 'Fair' };
        }

        return { grade: 'F', remark: 'Poor' };
    }

    const grades = Array.isArray(gradingSystem.grades)
        ? gradingSystem.grades
        : [];

    const gradeEntry = grades.find((item) => {
        return (
            score >= Number(item.minScore) &&
            score <= Number(item.maxScore)
        );
    });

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

// ============================================================
// PUSH TEST OR EXAM RESULTS INTO CONTINUOUS ASSESSMENT
//
// POST /api/teacher-ca/push-test-results
//
// pushType:
//   test = push test /20
//   exam = add exam increment /20, cumulative maximum /60
//
// ============================================================

exports.pushTestResults = async (req, res) => {
    try {
        // ----------------------------------------------------
        // 1. AUTHORIZATION
        // ----------------------------------------------------

        const role = String(req.user?.role || '')
            .trim()
            .toLowerCase();

        // This endpoint is specifically for teachers.
        // Do not weaken the global isAdmin middleware.
        if (role !== 'teacher') {
            return res.status(403).json({
                success: false,
                message: 'Access denied. Teacher role required.'
            });
        }

        const teacherId = parsePositiveInt(req.user.id);
        const adminId = getAdminId(req);

        if (!teacherId || !adminId) {
            return res.status(401).json({
                success: false,
                message: 'Invalid teacher account or school information.'
            });
        }

        // ----------------------------------------------------
        // 2. REQUEST DATA
        // ----------------------------------------------------

        const {
            classId: rawClassId,
            subjectId: rawSubjectId,
            termId: rawTermId,
            sessionId: rawSessionId,
            assessments,
            pushType: rawPushType,
            overwriteTestScore = false,
            testId: rawTestId
        } = req.body || {};

        const classId = parsePositiveInt(rawClassId);
        const subjectId = parsePositiveInt(rawSubjectId);
        const termId = parsePositiveInt(rawTermId);
        const sessionId = parsePositiveInt(rawSessionId);

        const testId = rawTestId
            ? parsePositiveInt(rawTestId)
            : null;

        const pushType = String(rawPushType || 'test')
            .trim()
            .toLowerCase();

        if (!classId || !subjectId || !termId || !sessionId) {
            return res.status(400).json({
                success: false,
                message: 'Class, subject, term and session are required.'
            });
        }

        if (!['test', 'exam'].includes(pushType)) {
            return res.status(400).json({
                success: false,
                message: 'pushType must be either test or exam.'
            });
        }

        if (rawTestId && !testId) {
            return res.status(400).json({
                success: false,
                message: 'Invalid testId.'
            });
        }

        if (!Array.isArray(assessments) || assessments.length === 0) {
            return res.status(400).json({
                success: false,
                message: 'At least one student assessment is required.'
            });
        }

        if (assessments.length > 500) {
            return res.status(400).json({
                success: false,
                message: 'A maximum of 500 student assessments can be pushed at once.'
            });
        }

        // ----------------------------------------------------
        // 3. VERIFY TEACHER ASSIGNMENT
        // ----------------------------------------------------

        const tenantWhere = getTenantWhere(req, adminId);

        const assignment = await prisma.teacherAssignment.findFirst({
            where: {
                ...tenantWhere,
                teacherId,
                classId,
                subjectId,
                isActive: true
            }
        });

        if (!assignment) {
            return res.status(403).json({
                success: false,
                message: 'You are not assigned to teach this subject in this class.'
            });
        }

        // ----------------------------------------------------
        // 4. VERIFY CLASS
        // ----------------------------------------------------

        const schoolClass = await prisma.class.findFirst({
            where: {
                ...tenantWhere,
                id: classId,
                isActive: true
            }
        });

        if (!schoolClass) {
            return res.status(404).json({
                success: false,
                message: 'Class not found or inactive.'
            });
        }

        // ----------------------------------------------------
        // 5. VERIFY SUBJECT
        // ----------------------------------------------------

        const subject = await prisma.subject.findFirst({
            where: {
                ...tenantWhere,
                id: subjectId
            }
        });

        if (!subject) {
            return res.status(404).json({
                success: false,
                message: 'Subject not found.'
            });
        }

        // ----------------------------------------------------
        // 6. VERIFY SESSION
        // ----------------------------------------------------

        const session = await prisma.session.findFirst({
            where: {
                ...tenantWhere,
                id: sessionId
            }
        });

        if (!session) {
            return res.status(404).json({
                success: false,
                message: 'Academic session not found.'
            });
        }

        // ----------------------------------------------------
        // 7. VERIFY TERM BELONGS TO SESSION
        // ----------------------------------------------------

        const term = await prisma.term.findFirst({
            where: {
                ...tenantWhere,
                id: termId,
                sessionId
            }
        });

        if (!term) {
            return res.status(404).json({
                success: false,
                message: 'Term not found in the selected academic session.'
            });
        }

        // ----------------------------------------------------
        // 8. VERIFY OPTIONAL TEST
        // ----------------------------------------------------

        if (testId) {
            const test = await prisma.test.findFirst({
                where: {
                    ...tenantWhere,
                    id: testId,
                    classId,
                    subjectId
                }
            });

            if (!test) {
                return res.status(404).json({
                    success: false,
                    message: 'The selected test does not belong to this class and subject.'
                });
            }
        }

        // ----------------------------------------------------
        // 9. LOAD STUDENTS IN THE CLASS
        // ----------------------------------------------------

        const students = await prisma.student.findMany({
            where: {
                ...tenantWhere,
                classId,
                isDeleted: false
            },
            select: {
                id: true
            }
        });

        if (students.length === 0) {
            return res.status(404).json({
                success: false,
                message: 'No active students were found in this class.'
            });
        }

        const studentIds = new Set(
            students.map((student) => student.id)
        );

        // ----------------------------------------------------
        // 10. CHECK DUPLICATE STUDENTS IN REQUEST
        // ----------------------------------------------------

        const submittedStudentIds = new Set();

        for (const assessment of assessments) {
            const studentId = parsePositiveInt(
                assessment?.studentId
            );

            if (!studentId) {
                return res.status(400).json({
                    success: false,
                    message: 'Every assessment must contain a valid studentId.'
                });
            }

            if (submittedStudentIds.has(studentId)) {
                return res.status(400).json({
                    success: false,
                    message: `Student ${studentId} appears more than once in the request.`
                });
            }

            submittedStudentIds.add(studentId);

            if (!studentIds.has(studentId)) {
                return res.status(400).json({
                    success: false,
                    message: `Student ${studentId} does not belong to the selected class.`
                });
            }
        }

        // ----------------------------------------------------
        // 11. PREPARE RESULT COUNTERS
        // ----------------------------------------------------

        let created = 0;
        let updated = 0;
        let skipped = 0;

        const errors = [];

        // ----------------------------------------------------
        // 12. PROCESS EACH STUDENT
        // ----------------------------------------------------

        for (const assessment of assessments) {
            const studentId = parsePositiveInt(
                assessment.studentId
            );

            try {
                // ============================================
                // TEST PUSH
                // ============================================

                if (pushType === 'test') {
                    const testScoreResult = validateScore(
                        assessment.testScore,
                        20,
                        'testScore'
                    );

                    const noteScoreResult = validateScore(
                        assessment.noteTakingScore,
                        10,
                        'noteTakingScore'
                    );

                    const assignmentScoreResult = validateScore(
                        assessment.assignmentScore,
                        10,
                        'assignmentScore'
                    );

                    const examScoreResult = validateScore(
                        assessment.examScore,
                        60,
                        'examScore'
                    );

                    const results = [
                        testScoreResult,
                        noteScoreResult,
                        assignmentScoreResult,
                        examScoreResult
                    ];

                    const invalidResult = results.find(
                        (result) => !result.valid
                    );

                    if (invalidResult) {
                        throw new Error(invalidResult.message);
                    }

                    if (testScoreResult.value === null) {
                        throw new Error('testScore is required for a test push.');
                    }

                    const result = await prisma.$transaction(
                        async (tx) => {
                            const existing =
                                await tx.continuousAssessment.findFirst({
                                    where: {
                                        adminId,
                                        studentId,
                                        classId,
                                        subjectId,
                                        termId,
                                        sessionId,
                                        isActive: true
                                    }
                                });

                            if (existing?.status === 'approved') {
                                return 'skipped';
                            }

                            const previousTestScore =
                                existing?.testScore || 0;

                            const previousNoteScore =
                                existing?.noteTakingScore || 0;

                            const previousAssignmentScore =
                                existing?.assignmentScore || 0;

                            const previousExamScore =
                                existing?.examScore || 0;

                            const newTestScore = overwriteTestScore
                                ? testScoreResult.value
                                : Math.min(
                                    previousTestScore + testScoreResult.value,
                                    20
                                );

                            const newNoteScore =
                                noteScoreResult.value === null
                                    ? previousNoteScore
                                    : noteScoreResult.value;

                            const newAssignmentScore =
                                assignmentScoreResult.value === null
                                    ? previousAssignmentScore
                                    : assignmentScoreResult.value;

                            const newExamScore =
                                examScoreResult.value === null
                                    ? previousExamScore
                                    : examScoreResult.value;

                            const totalCA =
                                newTestScore +
                                newNoteScore +
                                newAssignmentScore;

                            const totalScore =
                                totalCA + newExamScore;

                            const grading = await calculateGrade(
                                totalScore,
                                adminId
                            );

                            const data = {
                                testScore: newTestScore,
                                noteTakingScore: newNoteScore,
                                assignmentScore: newAssignmentScore,
                                totalCA,
                                examScore: newExamScore,
                                totalScore,
                                grade: grading.grade,
                                remark: grading.remark,
                                teacherId,
                                sourceTestId: testId
                            };

                            if (existing) {
                                const updateResult =
                                    await tx.continuousAssessment.updateMany({
                                        where: {
                                            id: existing.id,
                                            adminId,
                                            status: {
                                                not: 'approved'
                                            },
                                            isActive: true
                                        },
                                        data
                                    });

                                if (updateResult.count === 0) {
                                    return 'skipped';
                                }

                                return 'updated';
                            }

                            await tx.continuousAssessment.create({
                                data: {
                                    adminId,
                                    studentId,
                                    classId,
                                    subjectId,
                                    termId,
                                    sessionId,
                                    ...data,
                                    status: 'draft',
                                    isActive: true
                                }
                            });

                            return 'created';
                        }
                    );

                    if (result === 'created') created++;
                    else if (result === 'updated') updated++;
                    else skipped++;

                    continue;
                }

                // ============================================
                // EXAM PUSH
                // ============================================

                if (pushType === 'exam') {
                    const examIncrementResult = validateScore(
                        assessment.examScoreIncrement ??
                            assessment.examScore,
                        20,
                        'examScoreIncrement'
                    );

                    if (!examIncrementResult.valid) {
                        throw new Error(examIncrementResult.message);
                    }

                    if (examIncrementResult.value === null) {
                        throw new Error(
                            'examScoreIncrement is required for an exam push.'
                        );
                    }

                    const result = await prisma.$transaction(
                        async (tx) => {
                            const existing =
                                await tx.continuousAssessment.findFirst({
                                    where: {
                                        adminId,
                                        studentId,
                                        classId,
                                        subjectId,
                                        termId,
                                        sessionId,
                                        isActive: true
                                    }
                                });

                            if (existing?.status === 'approved') {
                                return 'skipped';
                            }

                            const previousTestScore =
                                existing?.testScore || 0;

                            const previousNoteScore =
                                existing?.noteTakingScore || 0;

                            const previousAssignmentScore =
                                existing?.assignmentScore || 0;

                            const previousExamScore =
                                existing?.examScore || 0;

                            const newExamScore = Math.min(
                                previousExamScore +
                                    examIncrementResult.value,
                                60
                            );

                            const totalCA =
                                previousTestScore +
                                previousNoteScore +
                                previousAssignmentScore;

                            const totalScore =
                                totalCA + newExamScore;

                            const grading = await calculateGrade(
                                totalScore,
                                adminId
                            );

                            const data = {
                                testScore: previousTestScore,
                                noteTakingScore: previousNoteScore,
                                assignmentScore: previousAssignmentScore,
                                totalCA,
                                examScore: newExamScore,
                                totalScore,
                                grade: grading.grade,
                                remark: grading.remark,
                                teacherId,
                                ...(testId ? { sourceTestId: testId } : {})
                            };

                            if (existing) {
                                const updateResult =
                                    await tx.continuousAssessment.updateMany({
                                        where: {
                                            id: existing.id,
                                            adminId,
                                            status: {
                                                not: 'approved'
                                            },
                                            isActive: true
                                        },
                                        data
                                    });

                                if (updateResult.count === 0) {
                                    return 'skipped';
                                }

                                return 'updated';
                            }

                            await tx.continuousAssessment.create({
                                data: {
                                    adminId,
                                    studentId,
                                    classId,
                                    subjectId,
                                    termId,
                                    sessionId,
                                    ...data,
                                    sourceTestId: testId,
                                    status: 'draft',
                                    isActive: true
                                }
                            });

                            return 'created';
                        }
                    );

                    if (result === 'created') created++;
                    else if (result === 'updated') updated++;
                    else skipped++;
                }
            } catch (error) {
                // A unique constraint can occur if another request
                // creates the same student's CA record concurrently.
                if (error.code === 'P2002') {
                    skipped++;

                    errors.push({
                        studentId,
                        message: 'A CA record already exists for this student.'
                    });

                    continue;
                }

                errors.push({
                    studentId,
                    message: error.message || 'Unable to push this student result.'
                });
            }
        }

        // ----------------------------------------------------
        // 13. RESPONSE
        // ----------------------------------------------------

        const pushLabel = pushType === 'exam'
            ? 'Exam'
            : 'Test';

        return res.status(200).json({
            success: true,
            message: `${pushLabel} results pushed successfully.`,
            data: {
                summary: {
                    created,
                    updated,
                    skipped,
                    errors: errors.length
                },
                ...(errors.length > 0 ? { errors } : {})
            }
        });
    } catch (error) {
        console.error(
            '[TEACHER CA PUSH ERROR]',
            error
        );

        return res.status(500).json({
            success: false,
            message: 'An error occurred while pushing results.',
            error: process.env.NODE_ENV === 'development'
                ? error.message
                : undefined
        });
    }
};
