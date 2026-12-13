
const prisma = require('../config/db');
const { getTenantFilter } = require('../utils/helpers');

// ============================================================
// TEACHER CA PUSH CONTROLLER
// Datforte International Schools Limited
//
// TEST RESULTS + EXAM RESULTS
// MULTIPLE TEACHER ASSIGNMENTS
// ONLINE DATABASE SYNCHRONISATION
// DUPLICATE PROTECTION
// EXISTING CA RECORD UPDATES
// APPROVED RESULT PROTECTION
// INDIVIDUAL STUDENT ERROR REPORTING
//
// POST /api/teacher-ca/push-test-results
//
// pushType:
//   test = push test score /20
//          ONLY testScore is modified.
//          Note, Assignment and Exam are preserved.
//
//   exam = add exam increment /20
//          cumulative examination maximum /60
//          Existing Exam logic preserved.
//
// ============================================================


// ============================================================
// 1. GENERAL HELPERS
// ============================================================

const parsePositiveInt = (value) => {
    const parsed = Number(value);

    if (!Number.isInteger(parsed) || parsed <= 0) {
        return null;
    }

    return parsed;
};


const getAdminId = (req) => {
    const role = String(req.user?.role || '')
        .trim()
        .toLowerCase();

    if (role === 'admin' || role === 'superadmin') {
        return parsePositiveInt(req.user.id);
    }

    return parsePositiveInt(req.user?.adminId);
};


const getTenantWhere = (req, adminId) => ({
    ...getTenantFilter(req),
    adminId
});


const isTeacher = (req) => {
    return String(req.user?.role || '')
        .trim()
        .toLowerCase() === 'teacher';
};


const isOverwriteEnabled = (value) => {
    return (
        value === true ||
        value === 1 ||
        String(value).trim().toLowerCase() === 'true'
    );
};


// ============================================================
// 2. SCORE VALIDATION
// ============================================================

const validateScore = (value, maximum, fieldName) => {

    if (
        value === undefined ||
        value === null ||
        value === ''
    ) {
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

    if (number > maximum) {
        return {
            valid: false,
            message: `${fieldName} cannot exceed ${maximum}.`
        };
    }

    return {
        valid: true,
        value: Math.round(number)
    };
};


// ============================================================
// 3. GRADE CALCULATION
// ============================================================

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
            return {
                grade: 'A',
                remark: 'Excellent'
            };
        }

        if (score >= 60) {
            return {
                grade: 'B',
                remark: 'Very Good'
            };
        }

        if (score >= 50) {
            return {
                grade: 'C',
                remark: 'Good'
            };
        }

        if (score >= 40) {
            return {
                grade: 'D',
                remark: 'Fair'
            };
        }

        return {
            grade: 'F',
            remark: 'Poor'
        };
    }

    const grades = Array.isArray(gradingSystem.grades)
        ? gradingSystem.grades
        : [];

    const gradeEntry = grades.find((item) => (
        score >= Number(item.minScore) &&
        score <= Number(item.maxScore)
    ));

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
// 4. VERIFY TEACHER ASSIGNMENT
// ============================================================

const verifyTeacherAssignment = async ({
    req,
    adminId,
    teacherId,
    classId,
    subjectId
}) => {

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

    return Boolean(assignment);
};


// ============================================================
// 5. VERIFY ACADEMIC INFORMATION
// ============================================================

const verifyAcademicInformation = async ({
    req,
    adminId,
    classId,
    subjectId,
    termId,
    sessionId
}) => {

    const tenantWhere = getTenantWhere(req, adminId);

    const [schoolClass, subject, session, term] =
        await Promise.all([

            prisma.class.findFirst({
                where: {
                    ...tenantWhere,
                    id: classId,
                    isActive: true
                }
            }),

            prisma.subject.findFirst({
                where: {
                    ...tenantWhere,
                    id: subjectId
                }
            }),

            prisma.session.findFirst({
                where: {
                    ...tenantWhere,
                    id: sessionId
                }
            }),

            prisma.term.findFirst({
                where: {
                    ...tenantWhere,
                    id: termId,
                    sessionId
                }
            })
        ]);

    if (!schoolClass) {
        return {
            valid: false,
            status: 404,
            message: 'Class not found or inactive.'
        };
    }

    if (!subject) {
        return {
            valid: false,
            status: 404,
            message: 'Subject not found.'
        };
    }

    if (!session) {
        return {
            valid: false,
            status: 404,
            message: 'Academic session not found.'
        };
    }

    if (!term) {
        return {
            valid: false,
            status: 404,
            message: 'Term not found in the selected academic session.'
        };
    }

    return {
        valid: true
    };
};


// ============================================================
// 6. GET EXISTING CA RECORD
// ============================================================

const getExistingCARecord = async ({
    tx,
    adminId,
    studentId,
    classId,
    subjectId,
    termId,
    sessionId
}) => {

    return tx.continuousAssessment.findFirst({
        where: {
            adminId,
            studentId,
            classId,
            subjectId,
            termId,
            sessionId,
            isActive: true
        },
        orderBy: {
            id: 'desc'
        }
    });
};


// ============================================================
// 7. PREPARE CA SCORE DATA
// ============================================================

const prepareCAData = async ({
    previous,
    teacherId,
    adminId,
    testId,
    testScore,
    noteTakingScore,
    assignmentScore,
    examScore
}) => {

    // NULL MEANS PRESERVE EXISTING DATABASE SCORE.

    const newTestScore =
        testScore === null
            ? Number(previous?.testScore || 0)
            : testScore;

    const newNoteScore =
        noteTakingScore === null
            ? Number(previous?.noteTakingScore || 0)
            : noteTakingScore;

    const newAssignmentScore =
        assignmentScore === null
            ? Number(previous?.assignmentScore || 0)
            : assignmentScore;

    const newExamScore =
        examScore === null
            ? Number(previous?.examScore || 0)
            : examScore;

    const totalCA =
        newTestScore +
        newNoteScore +
        newAssignmentScore;

    const totalScore = totalCA + newExamScore;

    const grading = await calculateGrade(
        totalScore,
        adminId
    );

    return {
        testScore: newTestScore,
        noteTakingScore: newNoteScore,
        assignmentScore: newAssignmentScore,
        totalCA,
        examScore: newExamScore,
        totalScore,
        grade: grading.grade,
        remark: grading.remark,
        teacherId,

        ...(testId
            ? { sourceTestId: testId }
            : {})
    };
};


// ============================================================
// 8. SAVE CA RECORD
// ============================================================

const saveCARecord = async ({
    adminId,
    studentId,
    classId,
    subjectId,
    termId,
    sessionId,
    data
}) => {

    return prisma.$transaction(async (tx) => {

        const existing = await getExistingCARecord({
            tx,
            adminId,
            studentId,
            classId,
            subjectId,
            termId,
            sessionId
        });

        if (existing?.status === 'approved') {
            return 'skipped';
        }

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
    });
};


// ============================================================
// 9. PROCESS TEST RESULT
// ============================================================

const processTestResult = async ({
    assessment,
    teacherId,
    adminId,
    classId,
    subjectId,
    termId,
    sessionId,
    testId,
    overwriteTestScore
}) => {

    // Only validate the Test score.
    // Note, Assignment and Exam are NOT part of a Test push.

    const testScoreResult = validateScore(
        assessment.testScore,
        20,
        'testScore'
    );

    if (!testScoreResult.valid) {
        throw new Error(testScoreResult.message);
    }

    if (testScoreResult.value === null) {
        throw new Error(
            'testScore is required for a test push.'
        );
    }

    return prisma.$transaction(async (tx) => {

        const existing = await getExistingCARecord({
            tx,
            adminId,
            studentId: assessment.studentId,
            classId,
            subjectId,
            termId,
            sessionId
        });

        // NEVER MODIFY APPROVED RESULTS.

        if (existing?.status === 'approved') {
            return 'skipped';
        }

        // ----------------------------------------------------
        // UPDATE ONLY TEST SCORE
        // ----------------------------------------------------

        const previousTestScore =
            Number(existing?.testScore || 0);

        const newTestScore = overwriteTestScore
            ? testScoreResult.value
            : Math.min(
                previousTestScore + testScoreResult.value,
                20
            );

        // ----------------------------------------------------
        // PRESERVE NOTE, ASSIGNMENT AND EXAM
        //
        // Passing NULL tells prepareCAData() to use the
        // existing database values instead of incoming
        // frontend values.
        // ----------------------------------------------------

        const data = await prepareCAData({
            previous: existing,
            teacherId,
            adminId,
            testId,

            testScore: newTestScore,

            noteTakingScore: null,
            assignmentScore: null,
            examScore: null
        });

        // ----------------------------------------------------
        // UPDATE EXISTING RECORD
        // ----------------------------------------------------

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

            return updateResult.count > 0
                ? 'updated'
                : 'skipped';
        }

        // ----------------------------------------------------
        // CREATE NEW RECORD
        // ----------------------------------------------------

        await tx.continuousAssessment.create({
            data: {
                adminId,
                studentId: assessment.studentId,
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
    });
};


// ============================================================
// 10. PROCESS EXAM RESULT
// EXISTING WORKING LOGIC PRESERVED
// ============================================================

const processExamResult = async ({
    assessment,
    teacherId,
    adminId,
    classId,
    subjectId,
    termId,
    sessionId,
    testId
}) => {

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

    return prisma.$transaction(async (tx) => {

        const existing = await getExistingCARecord({
            tx,
            adminId,
            studentId: assessment.studentId,
            classId,
            subjectId,
            termId,
            sessionId
        });

        if (existing?.status === 'approved') {
            return 'skipped';
        }

        const previousExamScore =
            Number(existing?.examScore || 0);

        const newExamScore = Math.min(
            previousExamScore + examIncrementResult.value,
            60
        );

        const data = await prepareCAData({
            previous: existing,
            teacherId,
            adminId,
            testId,
            testScore: null,
            noteTakingScore: null,
            assignmentScore: null,
            examScore: newExamScore
        });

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

            return updateResult.count > 0
                ? 'updated'
                : 'skipped';
        }

        await tx.continuousAssessment.create({
            data: {
                adminId,
                studentId: assessment.studentId,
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
    });
};


// ============================================================
// 11. MAIN CONTROLLER
// ============================================================

exports.pushTestResults = async (req, res) => {

    try {

        // ----------------------------------------------------
        // AUTHORIZATION
        // ----------------------------------------------------

        if (!isTeacher(req)) {
            return res.status(403).json({
                success: false,
                message: 'Access denied. Teacher role required.'
            });
        }

        const teacherId = parsePositiveInt(req.user?.id);
        const adminId = getAdminId(req);

        if (!teacherId || !adminId) {
            return res.status(401).json({
                success: false,
                message: 'Invalid teacher account or school information.'
            });
        }

        // ----------------------------------------------------
        // REQUEST DATA
        // ----------------------------------------------------

        const {
            classId: rawClassId,
            subjectId: rawSubjectId,
            termId: rawTermId,
            sessionId: rawSessionId,
            assessments,
            pushType: rawPushType,
            overwriteTestScore: rawOverwriteTestScore,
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

        const overwriteTestScore =
            isOverwriteEnabled(rawOverwriteTestScore);

        if (
            !classId ||
            !subjectId ||
            !termId ||
            !sessionId
        ) {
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

        if (
            !Array.isArray(assessments) ||
            assessments.length === 0
        ) {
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
        // VERIFY TEACHER ASSIGNMENT
        // ----------------------------------------------------

        const hasAssignment =
            await verifyTeacherAssignment({
                req,
                adminId,
                teacherId,
                classId,
                subjectId
            });

        if (!hasAssignment) {
            return res.status(403).json({
                success: false,
                message: 'You are not assigned to teach this subject in this class.'
            });
        }

        // ----------------------------------------------------
        // VERIFY CLASS, SUBJECT, TERM AND SESSION
        // ----------------------------------------------------

        const academicCheck =
            await verifyAcademicInformation({
                req,
                adminId,
                classId,
                subjectId,
                termId,
                sessionId
            });

        if (!academicCheck.valid) {
            return res.status(academicCheck.status).json({
                success: false,
                message: academicCheck.message
            });
        }

        const tenantWhere = getTenantWhere(req, adminId);

        // ----------------------------------------------------
        // VERIFY OPTIONAL TEST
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
        // LOAD ALL ACTIVE STUDENTS IN THE CLASS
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
            students.map((student) => Number(student.id))
        );

        // ----------------------------------------------------
        // VALIDATE ASSESSMENTS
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
        // PROCESS STUDENT RESULTS
        // ----------------------------------------------------

        let created = 0;
        let updated = 0;
        let skipped = 0;
        let failed = 0;

        const errors = [];
        const skippedStudentIds = [];
        const processedStudentIds = [];

        for (const assessment of assessments) {

            const studentId = parsePositiveInt(
                assessment.studentId
            );

            try {

                let result;

                if (pushType === 'test') {

                    result = await processTestResult({
                        assessment: {
                            ...assessment,
                            studentId
                        },
                        teacherId,
                        adminId,
                        classId,
                        subjectId,
                        termId,
                        sessionId,
                        testId,
                        overwriteTestScore
                    });

                } else {

                    result = await processExamResult({
                        assessment: {
                            ...assessment,
                            studentId
                        },
                        teacherId,
                        adminId,
                        classId,
                        subjectId,
                        termId,
                        sessionId,
                        testId
                    });
                }

                if (result === 'created') {
                    created++;
                    processedStudentIds.push(studentId);
                } else if (result === 'updated') {
                    updated++;
                    processedStudentIds.push(studentId);
                } else {
                    skipped++;
                    skippedStudentIds.push(studentId);
                }

            } catch (error) {

                failed++;

                errors.push({
                    studentId,
                    message: error.code === 'P2002'
                        ? 'A CA record already exists for this student. Check for duplicate records.'
                        : error.message || 'Unable to save this student result.'
                });
            }
        }

        // ----------------------------------------------------
        // FINAL SUMMARY
        // ----------------------------------------------------

        const successful = created + updated;

        const pushLabel = pushType === 'exam'
            ? 'Exam'
            : 'Test';

        const success = failed === 0;

        return res.status(200).json({

            success,

            message: failed > 0
                ? `${pushLabel} push completed with ${failed} student error(s).`
                : `${pushLabel} results processed successfully.`,

            data: {

                summary: {

                    totalClassStudents: students.length,

                    totalSubmitted: assessments.length,

                    created,

                    updated,

                    successful,

                    skipped,

                    failed,

                    errors: errors.length
                },

                processedStudentIds,

                skippedStudentIds,

                ...(errors.length > 0
                    ? { errors }
                    : {})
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
