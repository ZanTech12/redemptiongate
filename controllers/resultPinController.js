
const prisma = require('../config/db');
const crypto = require('crypto');

// ============================================
// ADMIN: Generate PINs for a Class/Term/Session OR Individual Student
// ============================================
exports.generatePins = async (req, res) => {
    try {
        const { classId, termId, sessionId, studentId } = req.body;
        const { id: adminId } = req.user;

        if ((!classId && !studentId) || !termId || !sessionId) {
            return res.status(400).json({
                success: false,
                message: 'Class (or Student), Term, and Session are required'
            });
        }

        let targetStudentIds = [];

        if (studentId) {
            // Generate for single student
            targetStudentIds = [parseInt(studentId)];

            await prisma.resultPin.deleteMany({
                where: {
                    adminId,
                    studentId: parseInt(studentId),
                    termId: parseInt(termId),
                    sessionId: parseInt(sessionId),
                    isUsed: false
                }
            });

        } else if (classId) {
            // Query Student table directly
            const studentsInClass = await prisma.student.findMany({
                where: {
                    classId: parseInt(classId),
                    isDeleted: false
                },
                select: {
                    id: true
                }
            });

            targetStudentIds = studentsInClass.map(s => s.id);

            if (targetStudentIds.length === 0) {
                return res.status(404).json({
                    success: false,
                    message: 'No students found in this class'
                });
            }

            await prisma.resultPin.deleteMany({
                where: {
                    adminId,
                    termId: parseInt(termId),
                    sessionId: parseInt(sessionId),
                    isUsed: false
                }
            });
        }

        const pinsToCreate = [];

        for (const id of targetStudentIds) {
            const pin = crypto.randomBytes(4).toString('hex').toUpperCase();

            pinsToCreate.push({
                adminId,
                studentId: id,
                termId: parseInt(termId),
                sessionId: parseInt(sessionId),
                pin
            });
        }

        const createdPins = await prisma.resultPin.createMany({
            data: pinsToCreate,
            skipDuplicates: true
        });

        res.status(201).json({
            success: true,
            message: `${createdPins.count} PIN(s) generated successfully`,
            count: createdPins.count
        });

    } catch (error) {
        console.error('Error generating PINs:', error);

        res.status(500).json({
            success: false,
            message: error.message
        });
    }
};


// ============================================
// ADMIN: Fetch generated PINs
// ============================================
exports.getPins = async (req, res) => {
    try {
        const { termId, sessionId, classId, studentId } = req.query;
        const { id: adminId } = req.user;

        let studentIds = [];

        if (studentId) {
            studentIds = [parseInt(studentId)];

        } else if (classId) {
            const studentsInClass = await prisma.student.findMany({
                where: {
                    classId: parseInt(classId),
                    isDeleted: false
                },
                select: {
                    id: true
                }
            });

            studentIds = studentsInClass.map(s => s.id);

            if (studentIds.length === 0) {
                return res.json({
                    success: true,
                    data: []
                });
            }
        }

        const pins = await prisma.resultPin.findMany({
            where: {
                adminId,
                termId: termId ? parseInt(termId) : undefined,
                sessionId: sessionId ? parseInt(sessionId) : undefined,
                ...(studentIds.length > 0
                    ? { studentId: { in: studentIds } }
                    : {})
            },
            include: {
                student: {
                    select: {
                        id: true,
                        firstName: true,
                        lastName: true,
                        admissionNumber: true
                    }
                }
            },
            orderBy: {
                createdAt: 'desc'
            }
        });

        res.json({
            success: true,
            data: pins
        });

    } catch (error) {
        console.error('Error fetching PINs:', error);

        res.status(500).json({
            success: false,
            message: error.message
        });
    }
};


// ============================================
// PUBLIC: Check Result using PIN
// MAXIMUM 5 SUCCESSFUL VIEWS PER PIN
// ============================================
exports.checkResultPublic = async (req, res) => {
    try {
        const { admissionNumber, pin, schoolCode } = req.body;

        if (!admissionNumber || !pin || !schoolCode) {
            return res.status(400).json({
                success: false,
                message: 'Admission Number, PIN, and School Code are required'
            });
        }

        // ============================================
        // 1. FIND SCHOOL
        // ============================================

        const school = await prisma.admin.findFirst({
            where: {
                schoolCode: String(schoolCode).trim(),
                isActive: true
            }
        });

        if (!school) {
            return res.status(404).json({
                success: false,
                message: 'School not found or inactive'
            });
        }

        // ============================================
        // 2. FIND STUDENT
        // ============================================

        const student = await prisma.student.findFirst({
            where: {
                admissionNumber: String(admissionNumber).trim(),
                adminId: school.id,
                isDeleted: false
            }
        });

        if (!student) {
            return res.status(404).json({
                success: false,
                message: 'Student not found'
            });
        }

        // ============================================
        // 3. VALIDATE RESULT PIN
        // ============================================

        const validPin = await prisma.resultPin.findFirst({
            where: {
                pin: String(pin).trim(),
                adminId: school.id,
                studentId: student.id
            }
        });

        if (!validPin) {
            return res.status(400).json({
                success: false,
                message: 'Invalid PIN for this student'
            });
        }

        // ============================================
        // 4. CHECK ADMINISTRATIVE RESULT BLOCK
        // ============================================

        if (student.resultAccessBlocked === true) {
            return res.status(403).json({
                success: false,
                blocked: true,
                code: 'STUDENT_RESULT_BLOCKED',
                message:
                    student.resultBlockReason ||
                    'Your result access has been blocked by the school administration. Please contact the school.'
            });
        }

        // ============================================
        // 5. CHECK OUTSTANDING SCHOOL FEES
        // ============================================

        if (
            student.owingFees === true &&
            student.feesAccessGranted !== true
        ) {
            return res.status(403).json({
                success: false,
                blocked: true,
                code: 'FEES_OUTSTANDING',
                message:
                    'Your result access is currently blocked because you have outstanding school fees. Please contact the school administration to settle your outstanding fees or request authorization to view your result.'
            });
        }

        // ============================================
        // 6. CHECK FIVE SUCCESSFUL VIEWS LIMIT
        // ============================================

        if (validPin.usageCount >= 5 || validPin.isUsed === true) {
            return res.status(400).json({
                success: false,
                message:
                    'This PIN has expired. You have reached the maximum limit of 5 views. Kindly contact the school administration for another PIN.'
            });
        }

        // ============================================
        // 7. FETCH CLASS NAME
        // ============================================

        let className = "N/A";

        if (student.classId) {
            const classData = await prisma.class.findUnique({
                where: {
                    id: student.classId
                }
            });

            if (classData) {
                className = `${classData.name} ${classData.section || ''}`.trim();
            }
        }

        // ============================================
        // 8. FETCH TERM AND SESSION
        // ============================================

        const [term, session] = await Promise.all([
            prisma.term.findUnique({
                where: {
                    id: validPin.termId
                }
            }),

            prisma.session.findUnique({
                where: {
                    id: validPin.sessionId
                }
            })
        ]);

        // ============================================
        // 9. FETCH STUDENT RESULTS
        // ============================================

        const results = await prisma.continuousAssessment.findMany({
            where: {
                studentId: student.id,
                termId: validPin.termId,
                sessionId: validPin.sessionId,
                status: 'approved'
            }
        });

        if (results.length > 0) {
            const subjectIds = [
                ...new Set(results.map(r => r.subjectId))
            ];

            const subjects = await prisma.subject.findMany({
                where: {
                    id: {
                        in: subjectIds
                    }
                }
            });

            const subjectMap = new Map(
                subjects.map(s => [s.id, s])
            );

            results.forEach(r => {
                r.subject = subjectMap.get(r.subjectId) || null;
            });
        }

        // ============================================
        // 10. FETCH CLASS TEACHER COMMENT
        // ============================================

        const classTeacherComment = await prisma.classTeacherComment.findFirst({
            where: {
                studentId: student.id,
                term: term?.name || "",
                session: session?.name || ""
            }
        });

        // ============================================
        // 11. FETCH PRINCIPAL COMMENT
        // ============================================

        const principalComment = await prisma.principalComment.findFirst({
            where: {
                studentId: student.id,
                termId: validPin.termId,
                sessionId: validPin.sessionId
            }
        });

        // ============================================
        // 12. FETCH ATTENDANCE DATA
        // ============================================

        let timesPresent = 0;
        let timesOpen = 0;

        const attendanceRecord = await prisma.attendance.findFirst({
            where: {
                adminId: school.id,
                studentId: student.id,
                term: term?.name,
                session: session?.name
            }
        });

        if (attendanceRecord) {
            timesPresent = attendanceRecord.timesPresent || 0;
        }

        const schoolOpenDaysRecord = await prisma.schoolOpenDays.findFirst({
            where: {
                adminId: school.id,
                termId: validPin.termId,
                sessionId: validPin.sessionId
            }
        });

        if (schoolOpenDaysRecord) {
            timesOpen = schoolOpenDaysRecord.timesOpen || 0;
        }

        // ============================================
        // 13. INCREMENT PIN USAGE ATOMICALLY
        // Only after all access checks and result
        // retrieval operations have succeeded.
        // ============================================

        const updatedPin = await prisma.resultPin.updateMany({
            where: {
                id: validPin.id,
                isUsed: false,
                usageCount: {
                    lt: 5
                }
            },
            data: {
                usageCount: {
                    increment: 1
                }
            }
        });

        // Another simultaneous request may have used
        // the final available view.
        if (updatedPin.count === 0) {
            return res.status(400).json({
                success: false,
                message:
                    'This PIN has expired. You have reached the maximum limit of 5 views. Kindly contact the school administration for another PIN.'
            });
        }

        // Get the latest PIN usage count
        const finalPin = await prisma.resultPin.findUnique({
            where: {
                id: validPin.id
            },
            select: {
                usageCount: true,
                usedAt: true
            }
        });

        const newCount = finalPin.usageCount;
        const trialsLeft = Math.max(0, 5 - newCount);

        // Mark the PIN as exhausted after the fifth view
        if (newCount >= 5) {
            await prisma.resultPin.update({
                where: {
                    id: validPin.id
                },
                data: {
                    isUsed: true,
                    usedAt: finalPin.usedAt || new Date()
                }
            });
        }

        // ============================================
        // 14. RETURN FULL REPORT CARD
        // ============================================

        return res.json({
            success: true,

            data: {
                student: {
                    id: student.id,
                    firstName: student.firstName,
                    lastName: student.lastName,
                    admissionNumber: student.admissionNumber,
                    gender: student.gender || "N/A",
                    className,
                    profileImage: student.profileImage
                },

                term,
                session,
                results,
                classTeacherComment,
                principalComment,

                attendance: {
                    timesPresent,
                    timesOpen
                },

                // Current PIN usage information
                usageCount: newCount,
                trialsLeft
            }
        });

    } catch (error) {
        console.error('Error checking result:', error);

        return res.status(500).json({
            success: false,
            message: error.message
        });
    }
};


// ============================================
// AFOOBOT: Retrieve Student Result PIN(s)
// ACTIVE TERM ONLY
// ============================================
exports.getStudentResultPinsForWhatsApp = async (req, res) => {
    try {
        const { schoolCode, admissionNumber, firstName } = req.body;

        if (!schoolCode || !admissionNumber || !firstName) {
            return res.status(400).json({
                success: false,
                message: "School Code, Admission Number and First Name are required."
            });
        }

        // ============================================
        // 1. VERIFY THE SCHOOL
        // ============================================

        const school = await prisma.admin.findFirst({
            where: {
                schoolCode: schoolCode.trim(),
                isActive: true
            },
            select: {
                id: true,
                schoolName: true
            }
        });

        if (!school) {
            return res.status(404).json({
                success: false,
                message: "School not found or inactive."
            });
        }

        // ============================================
        // 2. VERIFY THE STUDENT
        // ============================================

        const student = await prisma.student.findFirst({
            where: {
                admissionNumber: admissionNumber.trim(),
                firstName: {
                    equals: firstName.trim(),
                    mode: "insensitive"
                },
                adminId: school.id,
                isDeleted: false
            },
            select: {
                id: true,
                firstName: true,
                lastName: true,
                admissionNumber: true
            }
        });

        if (!student) {
            return res.status(404).json({
                success: false,
                message: "Student details could not be verified. Please check the admission number and first name."
            });
        }

        // ============================================
        // 3. RETRIEVE THE SCHOOL'S ACTIVE TERM ONLY
        // ============================================

        const activeTerm = await prisma.term.findFirst({
            where: {
                adminId: school.id,
                status: "active",
                isActive: true
            },
            select: {
                id: true,
                name: true,
                sessionId: true
            }
        });

        if (!activeTerm) {
            return res.status(404).json({
                success: false,
                message: "There is currently no active academic term for this school."
            });
        }

        // ============================================
        // 4. RETRIEVE AVAILABLE PINS FOR ACTIVE TERM
        // ============================================

        const assignedPins = await prisma.resultPin.findMany({
            where: {
                adminId: school.id,
                studentId: student.id,
                termId: activeTerm.id,
                sessionId: activeTerm.sessionId,
                isUsed: false,
                usageCount: {
                    lt: 5
                }
            },
            orderBy: {
                createdAt: "desc"
            },
            select: {
                id: true,
                pin: true,
                usageCount: true,
                createdAt: true
            }
        });

        if (assignedPins.length === 0) {
            return res.status(404).json({
                success: false,
                message: `No available result PIN was found for this student in ${activeTerm.name}. Please contact the school administrator.`
            });
        }

        // ============================================
        // 5. RETRIEVE THE ACTIVE TERM'S SESSION
        // ============================================

        const session = await prisma.session.findUnique({
            where: {
                id: activeTerm.sessionId
            },
            select: {
                id: true,
                name: true
            }
        });

        // ============================================
        // 6. ATTACH TERM AND SESSION DETAILS
        // ============================================

        const pinsWithDetails = assignedPins.map(item => ({
            pin: item.pin,

            term: {
                id: activeTerm.id,
                name: activeTerm.name
            },

            session,

            usageCount: item.usageCount,

            trialsLeft: Math.max(0, 5 - item.usageCount),

            generatedAt: item.createdAt
        }));

        // ============================================
        // 7. RETURN STUDENT PIN INFORMATION
        // ============================================

        return res.status(200).json({
            success: true,

            message: "Student result PIN retrieved successfully for the active term.",

            data: {
                schoolName: school.schoolName,

                student: {
                    firstName: student.firstName,
                    lastName: student.lastName,
                    admissionNumber: student.admissionNumber
                },

                activeTerm: {
                    id: activeTerm.id,
                    name: activeTerm.name,
                    session
                },

                pins: pinsWithDetails
            }
        });

    } catch (error) {
        console.error("WhatsApp result PIN enquiry error:", error);

        return res.status(500).json({
            success: false,
            message: "Unable to retrieve the result PIN at this time."
        });
    }
};
