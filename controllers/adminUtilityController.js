const prisma = require('../config/db');
const { Prisma } = require('@prisma/client');
const { getTenantFilter } = require('../utils/helpers');
const OpenAI = require('openai'); // We can reuse the openai package!

exports.addQuestionSetToTest = async (req, res) => {
    try {
        if (!['admin', 'superadmin'].includes(req.user.role)) return res.status(403).json({ success: false, message: 'Access denied.' });
        
        const { testId, questionSetId } = req.body;
        const tenantFilter = getTenantFilter(req);
        
        const test = await prisma.test.findFirst({ where: { ...tenantFilter, id: parseInt(testId) } });
        const questionSet = await prisma.questionSet.findFirst({ where: { ...tenantFilter, id: parseInt(questionSetId) } });
        
        if (!test || !questionSet) return res.status(404).json({ success: false, message: 'Test or QuestionSet not found' });

        if (test.classId !== questionSet.classId || test.subjectId !== questionSet.subjectId) {
            return res.status(400).json({ success: false, message: 'QuestionSet is not compatible with this Test.' });
        }

        await prisma.test.update({
            where: { id: test.id },
            data: { questions: questionSet.questions }
        });
        
        res.json({ success: true, message: 'Added questions successfully' });
    } catch (error) {
        res.status(500).json({ success: false, message: 'Internal server error', error: error.message });
    }
};

exports.fixAllTests = async (req, res) => {
    try {
        if (!['admin', 'superadmin'].includes(req.user.role)) return res.status(403).json({ success: false, message: 'Access denied.' });
        
        const tenantFilter = getTenantFilter(req);
        
        const testsWithoutQuestions = await prisma.test.findMany({ 
            where: { 
                ...tenantFilter,
                OR: [
                    { questions: { equals: [] } },
                    { questions: { equals: Prisma.JsonNull } },
                    { questions: { equals: Prisma.DbNull } }
                ] 
            }
        });
        
        let fixedCount = 0;
        for (const test of testsWithoutQuestions) {
            const availableQuestions = await prisma.question.findMany({ 
                where: { 
                    ...tenantFilter, 
                    classId: test.classId, 
                    subjectId: test.subjectId 
                },
                take: 10 
            });
            
            if (availableQuestions.length > 0) {
                const questionsJson = availableQuestions.map(q => ({ 
                    questionText: q.questionText, 
                    options: q.options, 
                    correctAnswer: q.correctAnswer, 
                    difficulty: q.difficulty, 
                    explanation: q.explanation 
                }));
                
                await prisma.test.update({
                    where: { id: test.id },
                    data: { questions: questionsJson }
                });
                fixedCount++;
            }
        }
        res.json({ success: true, message: `Fixed ${fixedCount} tests` });
    } catch (error) {
        res.status(500).json({ success: false, message: 'Internal server error', error: error.message });
    }
};

exports.fixTestDates = async (req, res) => {
    try {
        if (!['admin', 'superadmin'].includes(req.user.role)) return res.status(403).json({ success: false, message: 'Access denied.' });
        
        const now = new Date();
        const tenantFilter = getTenantFilter(req);
        
        const result = await prisma.test.updateMany({
            where: { 
                ...tenantFilter, 
                isActive: true, 
                startDate: { gt: now } 
            },
            data: { 
                startDate: now 
            }
        });
        
        res.json({ success: true, message: `Updated ${result.count} tests to start today.` });
    } catch (error) {
        res.status(500).json({ success: false, message: 'Internal server error', error: error.message });
    }
};

exports.extendAllTests = async (req, res) => {
    try {
        if (!['admin', 'superadmin'].includes(req.user.role)) return res.status(403).json({ success: false, message: 'Access denied.' });
        
        const { daysToExtend = 7 } = req.body;
        const now = new Date();
        const tenantFilter = getTenantFilter(req);
        
        const expiredTests = await prisma.test.findMany({ 
            where: { 
                ...tenantFilter, 
                endDate: { lt: now } 
            } 
        });

        const updatePromises = expiredTests.map(test => {
            const newEndDate = new Date(test.endDate);
            newEndDate.setDate(newEndDate.getDate() + daysToExtend);
            
            return prisma.test.update({
                where: { id: test.id },
                data: { endDate: newEndDate }
            });
        });

        await prisma.$transaction(updatePromises);
        
        res.json({ success: true, message: `Extended ${expiredTests.length} tests by ${daysToExtend} days` });
    } catch (error) {
        res.status(500).json({ success: false, message: 'Internal server error', error: error.message });
    }
};


// ===================================================================
// BULK OBJECTIVE QUESTION CONVERTER - GROQ AI
// ===================================================================
// FEATURES:
// 1. Maximum 50 questions per conversion.
// 2. Supports A-D and A-E objective questions.
// 3. Supports numbered and parenthesized question formats.
// 4. Mathematics questions use KaTeX-compatible LaTeX.
// 5. Automatically identifies or solves correct answers.
// 6. Removes theory and incomplete objective questions.
// 7. Validates options and correct answer indexes.
// 8. Generates difficulty and explanations.
// 9. Preserves Unicode, phonetics, symbols and currency.
// 10. Returns clean, validated JSON.
// ===================================================================

// POST /admin/convert-questions
exports.convertQuestions = async (req, res) => {
    try {
        // ==========================================================
        // 1. AUTHORIZATION
        // ==========================================================
        if (!['admin', 'superadmin', 'teacher'].includes(req.user.role)) {
            return res.status(403).json({
                success: false,
                message: 'Access denied.'
            });
        }

        const { rawText, subject, subjectName } = req.body;

        if (!rawText || typeof rawText !== 'string' || !rawText.trim()) {
            return res.status(400).json({
                success: false,
                message: 'Raw text is required.'
            });
        }

        // ==========================================================
        // 2. CONFIGURATION
        // ==========================================================
        const MAX_QUESTIONS = 50;
        const CHUNK_SIZE = 10;

        const selectedSubject = String(
            subjectName || subject || ''
        ).trim();

        const isMathematics = /^(mathematics|maths|math)$/i.test(
            selectedSubject
        );

        // ==========================================================
        // 3. LOAD GROQ
        // ==========================================================
        const OpenAI = require('openai');

        const groq = new OpenAI({
            apiKey: process.env.GROQ_API_KEY1,
            baseURL: 'https://api.groq.com/openai/v1'
        });

        // ==========================================================
        // 4. PRE-PROCESS INPUT
        // ==========================================================
        const normalizedText = rawText
            .replace(/\r\n/g, '\n')
            .replace(/\[cite:\s*[\d,\s]+\]/gi, '')
            .replace(/^\s*-{3,}\s*$/gm, '')
            .replace(/^(\s*)\*+\s*((?:\(\d+\)|\d+[.)]))\s*\*+\s*/gm, '$1$2 ')
            .replace(/[ \t]+/g, ' ')
            .trim();

        // ==========================================================
        // 5. IDENTIFY QUESTION BLOCKS
        // Supports:
        // 1. Question
        // 1) Question
        // (1) Question
        // **1.** Question
        // **(1)** Question
        // ==========================================================
        const questionPattern =
            /^\s*(?:\*\*)?\s*(?:\(\d+\)|\d+[.)])\s*(?:\*\*)?\s+/gm;

        const questionMatches = [
            ...normalizedText.matchAll(questionPattern)
        ];

        if (questionMatches.length === 0) {
            return res.status(400).json({
                success: false,
                message:
                    'No numbered questions were detected. Please use formats such as 1., 1), or (1).'
            });
        }

        // ==========================================================
        // 6. ENFORCE MAXIMUM 50 QUESTIONS
        // ==========================================================
        if (questionMatches.length > MAX_QUESTIONS) {
            return res.status(400).json({
                success: false,
                message: `Maximum of ${MAX_QUESTIONS} questions allowed per conversion.`,
                detectedQuestions: questionMatches.length,
                maximumAllowed: MAX_QUESTIONS
            });
        }

        const questionBlocks = questionMatches.map((match, index) => {
            const start = match.index;

            const end = index + 1 < questionMatches.length
                ? questionMatches[index + 1].index
                : normalizedText.length;

            return normalizedText
                .slice(start, end)
                .trim();
        });

        // ==========================================================
        // 7. SPLIT INTO SMALLER AI REQUESTS
        // ==========================================================
        const chunks = [];

        for (let i = 0; i < questionBlocks.length; i += CHUNK_SIZE) {
            chunks.push(
                questionBlocks.slice(i, i + CHUNK_SIZE).join('\n\n')
            );
        }

        // ==========================================================
        // 8. SYSTEM PROMPT
        // ==========================================================
        const SYSTEM_PROMPT = `
You are an expert examination question setter, examiner,
subject specialist and multiple-choice question converter.

YOUR TASK:
Convert the supplied questions into a clean JSON array of
STANDARD MULTIPLE-CHOICE OBJECTIVE QUESTIONS.

STRICT RULES:

1. OBJECTIVE QUESTIONS ONLY
- Accept questions with exactly four or five options.
- The options must correspond to A, B, C, D or A, B, C, D, E.
- Reject theory questions, essay questions and questions without
  complete objective options.
- Never invent missing options.
- Never return a question with fewer than four options.
- Never return more than five options.

2. QUESTION FORMATS
Recognize:
1. Question
1) Question
(1) Question
(A) Option
A. Option
A) Option
A: Option

Options may appear on separate lines or on the same line.

3. CORRECT ANSWERS
- Identify an explicitly marked correct answer when provided.
- Recognize answer indicators such as:
  Answer: B
  Correct option: C
  Ans. A
  Check marks and other clear answer markings.
- If no answer is supplied, independently solve the question
  and select the most accurate answer.
- Do not select an answer randomly.
- For Mathematics, calculate and verify the answer.
- correctAnswer MUST be a zero-based integer.
  A = 0, B = 1, C = 2, D = 3, E = 4.
- Ensure the selected answer matches the actual options.

4. MATHEMATICAL CONTENT
${isMathematics ? `
THIS IS A MATHEMATICS QUESTION SET.

- Convert mathematical expressions into valid KaTeX-compatible LaTeX.
- Use $...$ for inline mathematical expressions.
- Use $$...$$ for standalone mathematical expressions when necessary.
- Use \\frac{a}{b} for fractions.
- Use \\sqrt{x} for square roots.
- Use x^{2} for powers.
- Use \\times for multiplication.
- Use \\div for division.
- Use \\pi for pi.
- Use \\sum for summation.
- Use \\int for integration.
- Use \\leq and \\geq for inequalities.
- Use \\neq for not equal.
- Use \\pm for plus or minus.
- Use \\sin, \\cos and \\tan for trigonometric functions.
- Use \\log and \\ln for logarithms.
- Use \\left and \\right where appropriate.
- Format matrices, simultaneous equations, sets and other
  mathematical expressions using valid LaTeX.
- Preserve the original mathematical meaning.
- Do not wrap ordinary English sentences entirely in LaTeX.
- Mathematical expressions in both questionText and options
  must be KaTeX-compatible.
- Explanations should show the necessary mathematical working
  using KaTeX-compatible notation.
- Verify calculations before selecting the correct answer.
` : `
- Preserve mathematical notation if it occurs in the questions.
- Do not unnecessarily convert ordinary text into LaTeX.
- Preserve mathematical meaning and all symbols.
`}

5. PRESERVATION
- Preserve the original meaning of every question.
- Preserve phonetic notation such as /str/ and /skr/.
- Preserve currency symbols such as ₦.
- Preserve scientific symbols and Unicode characters.
- Do not translate the questions.
- Remove question numbering from questionText.
- Remove option labels such as A., B., (A), etc.
- Remove citation markers such as [cite: 19].
- Do not include answer labels inside options.

6. DIFFICULTY
Assign one of:
easy
medium
hard

7. EXPLANATION
- Provide a short, accurate explanation.
- Maximum 2-3 sentences.
- For Mathematics, show the essential calculation.
- Do not provide misleading explanations.

8. OUTPUT FORMAT

Return ONLY a valid JSON array.

Each object MUST have exactly these properties:

{
  "questionText": "Question text",
  "options": [
    "Option A",
    "Option B",
    "Option C",
    "Option D"
  ],
  "correctAnswer": 0,
  "difficulty": "medium",
  "explanation": "Explanation"
}

The options array must contain exactly four or five strings.

Do not return theory questions.
Do not return incomplete questions.
Do not return markdown fences.
Do not return commentary.
Do not return any text outside the JSON array.

If a question cannot be reliably converted into an objective
question with a defensible correct answer, exclude it.
`;

        // ==========================================================
        // 9. HELPER: CLEAN OPTION LABELS
        // ==========================================================
        const cleanOption = (option) => {
            return String(option || '')
                .trim()
                .replace(/^\s*(?:\([A-E]\)|[A-E][.)])\s*/i, '')
                .trim();
        };

        // ==========================================================
        // 10. HELPER: NORMALIZE CORRECT ANSWER
        // ==========================================================
        const normalizeAnswer = (answer, optionCount) => {
            if (Number.isInteger(answer)) {
                return answer >= 0 && answer < optionCount
                    ? answer
                    : null;
            }

            if (typeof answer === 'string') {
                const value = answer.trim().toUpperCase();

                const letterMatch = value.match(
                    /^(?:OPTION\s*)?([A-E])(?:\b|$)/
                );

                if (letterMatch) {
                    const index =
                        letterMatch[1].charCodeAt(0) - 65;

                    return index < optionCount ? index : null;
                }

                if (/^\d+$/.test(value)) {
                    const index = Number(value);

                    return index >= 0 && index < optionCount
                        ? index
                        : null;
                }
            }

            return null;
        };

        // ==========================================================
        // 11. PROCESS CHUNKS
        // ==========================================================
        const chunkResults = await Promise.all(
            chunks.map(async (chunk, index) => {
                try {
                    const response = await groq.chat.completions.create({
                        model: 'openai/gpt-oss-120b',

                        messages: [
                            {
                                role: 'system',
                                content: SYSTEM_PROMPT
                            },
                            {
                                role: 'user',
                                content:
                                    `Convert these examination questions.

Only return complete objective questions with four or five
options and a verified correct answer.

Mathematics formatting must be KaTeX-compatible.

SOURCE QUESTIONS:

${chunk}`
                            }
                        ],

                        temperature: 0.1,
                        max_tokens: 7000
                    });

                    let aiText =
                        response.choices?.[0]?.message?.content || '';

                    aiText = aiText
                        .replace(/```json/gi, '')
                        .replace(/```/g, '')
                        .trim();

                    // Extract JSON array if extra text is returned.
                    const firstBracket = aiText.indexOf('[');
                    const lastBracket = aiText.lastIndexOf(']');

                    if (firstBracket === -1 || lastBracket === -1) {
                        throw new Error('AI did not return a JSON array.');
                    }

                    aiText = aiText.substring(
                        firstBracket,
                        lastBracket + 1
                    );

                    const parsed = JSON.parse(aiText);

                    let questions = Array.isArray(parsed)
                        ? parsed
                        : Array.isArray(parsed.questions)
                            ? parsed.questions
                            : Array.isArray(parsed.data)
                                ? parsed.data
                                : [];

                    // ==================================================
                    // 12. VALIDATE EVERY OBJECTIVE QUESTION
                    // ==================================================
                    const validQuestions = [];

                    for (const question of questions) {
                        if (
                            !question ||
                            typeof question.questionText !== 'string' ||
                            !Array.isArray(question.options)
                        ) {
                            continue;
                        }

                        const questionText =
                            question.questionText.trim();

                        const options = question.options
                            .map(cleanOption)
                            .filter(Boolean);

                        // Only four or five options allowed.
                        if (
                            options.length !== 4 &&
                            options.length !== 5
                        ) {
                            continue;
                        }

                        // Prevent duplicated options.
                        const uniqueOptions = new Set(
                            options.map(option =>
                                option.toLowerCase()
                            )
                        );

                        if (uniqueOptions.size !== options.length) {
                            continue;
                        }

                        if (!questionText) {
                            continue;
                        }

                        // Correct answer must be valid.
                        const correctAnswer = normalizeAnswer(
                            question.correctAnswer,
                            options.length
                        );

                        if (correctAnswer === null) {
                            continue;
                        }

                        const difficulty = [
                            'easy',
                            'medium',
                            'hard'
                        ].includes(
                            String(question.difficulty).toLowerCase()
                        )
                            ? String(question.difficulty).toLowerCase()
                            : 'medium';

                        const explanation =
                            typeof question.explanation === 'string'
                                ? question.explanation.trim()
                                : '';

                        validQuestions.push({
                            questionText,
                            options,
                            correctAnswer,
                            difficulty,
                            explanation
                        });
                    }

                    console.log(
                        `[Question Converter] Chunk ${index + 1}:`,
                        {
                            received: questions.length,
                            accepted: validQuestions.length,
                            rejected:
                                questions.length - validQuestions.length
                        }
                    );

                    return validQuestions;

                } catch (chunkError) {
                    console.error(
                        `[Question Converter] Chunk ${index + 1} failed:`,
                        chunkError.message
                    );

                    return [];
                }
            })
        );

        // ==========================================================
        // 13. COMBINE RESULTS
        // ==========================================================
        const allQuestions = chunkResults.flat();

        if (allQuestions.length === 0) {
            return res.status(422).json({
                success: false,
                message:
                    'No valid objective questions were converted. Ensure that your questions have four or five options (A-D or A-E) and can be answered correctly.',
                detectedQuestions: questionBlocks.length,
                convertedQuestions: 0
            });
        }

        // ==========================================================
        // 14. FINAL RESPONSE
        // ==========================================================
        console.log('[Question Converter] Conversion completed:', {
            subject: selectedSubject || 'Not specified',
            mathematicsMode: isMathematics,
            detected: questionBlocks.length,
            converted: allQuestions.length,
            rejected: questionBlocks.length - allQuestions.length
        });

        return res.status(200).json({
            success: true,

            message: 'Objective questions converted successfully.',

            subject: selectedSubject || 'Not specified',

            mathematicsMode: isMathematics,

            detectedQuestions: questionBlocks.length,

            convertedQuestions: allQuestions.length,

            rejectedQuestions:
                questionBlocks.length - allQuestions.length,

            maximumAllowed: MAX_QUESTIONS,

            data: allQuestions
        });

    } catch (error) {
        console.error('Groq Convert Error:', error);

        return res.status(500).json({
            success: false,
            message: 'Failed to convert questions.',
            error: error.message
        });
    }
};
