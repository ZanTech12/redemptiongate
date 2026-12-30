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
// POST /admin/convert-questions
//
// FEATURES:
// 1. Maximum 50 objective questions per conversion.
// 2. Supports A-D and A-E options.
// 3. Supports different option formats:
//    A. Option
//    A) Option
//    (A) Option
//    A: Option
//    **A.** Option
// 4. Supports options on the same line or separate lines.
// 5. Ignores examination headings and metadata.
// 6. Extracts and uses supplied answer keys.
// 7. Solves questions with missing answer keys.
// 8. Mathematics-specific KaTeX-compatible LaTeX.
// 9. Preserves Unicode, phonetics and scientific symbols.
// 10. Rejects theory and incomplete objective questions.
// 11. Validates all returned questions and answers.
// 12. Processes questions in batches of 10.
// 13. Returns clean JSON compatible with existing question data.
// ===================================================================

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

        if (
            !rawText ||
            typeof rawText !== 'string' ||
            !rawText.trim()
        ) {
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

        const isMathematics =
            /^(mathematics|maths|math)$/i.test(selectedSubject);

        // ==========================================================
        // 3. INITIALIZE GROQ
        // ==========================================================
        const OpenAI = require('openai');

        const groq = new OpenAI({
            apiKey: process.env.GROQ_API_KEY1,
            baseURL: 'https://api.groq.com/openai/v1'
        });

        // ==========================================================
        // 4. NORMALIZE INPUT
        // ==========================================================
        let normalizedText = rawText
            .replace(/\r\n/g, '\n')
            .replace(/\r/g, '\n')
            .replace(/\[cite:\s*[\d,\s]+\]/gi, '')
            .replace(/^\s*-{3,}\s*$/gm, '')
            .trim();

        // ==========================================================
        // 5. EXTRACT ANSWER KEY
        // ==========================================================
        // Supports:
        // ANSWER KEY
        // ANSWERS:
        // CORRECT ANSWERS
        //
        // Entries:
        // 1. B
        // 2) C
        // (3) A
        // 4: D
        // 5 - E

        const answerKey = {};

        const answerKeyHeading = normalizedText.match(
            /^\s*(?:ANSWER\s*KEY|ANSWERS|CORRECT\s*ANSWERS|ANSWER\s*SHEET)\s*:?\s*$/im
        );

        if (answerKeyHeading) {
            const answerKeyStart = answerKeyHeading.index;

            const answerKeyText = normalizedText.slice(
                answerKeyStart + answerKeyHeading[0].length
            );

            const answerPattern =
                /^\s*(?:\((\d+)\)|(\d+)\s*[.):\-])\s*([A-E])\s*$/gim;

            let match;

            while ((match = answerPattern.exec(answerKeyText)) !== null) {
                const number = Number(match[1] || match[2]);

                const answer = match[3].toUpperCase();

                if (number > 0) {
                    answerKey[number] = answer;
                }
            }

            // Remove answer key and everything following it.
            normalizedText = normalizedText
                .slice(0, answerKeyStart)
                .trim();
        }

        // ==========================================================
        // 6. IDENTIFY NUMBERED QUESTIONS
        // ==========================================================
        // Supports:
        // 1. Question
        // 1) Question
        // (1) Question
        // **1.** Question
        // **(1)** Question

        const questionPattern =
            /^\s*(?:\*\*)?\s*(?:\((\d+)\)|(\d+)\s*[.)])\s*(?:\*\*)?\s*(?=\S)/gm;

        const questionMatches = [
            ...normalizedText.matchAll(questionPattern)
        ];

        if (questionMatches.length === 0) {
            return res.status(422).json({
                success: false,
                message:
                    'No numbered questions detected. Use formats such as 1., 1), or (1).'
            });
        }

        // ==========================================================
        // 7. EXTRACT QUESTION BLOCKS
        // ==========================================================
        const detectedBlocks = questionMatches.map((match, index) => {
            const start = match.index;

            const end = index + 1 < questionMatches.length
                ? questionMatches[index + 1].index
                : normalizedText.length;

            return {
                number: Number(match[1] || match[2]),
                text: normalizedText.slice(start, end).trim()
            };
        });

        // ==========================================================
        // 8. DETECT DIFFERENT OBJECTIVE OPTION FORMATS
        // ==========================================================
        const getOptionLetters = (text) => {
            const pattern =
                /(?:^|\s)(?:\*\*)?(?:\(([A-E])\)|([A-E])\s*[.):])(?:\*\*)?(?=\s|$)/gim;

            return [...text.matchAll(pattern)].map(match =>
                (match[1] || match[2]).toUpperCase()
            );
        };

        const isValidObjectiveStructure = (block) => {
            const letters = getOptionLetters(block.text);

            // Four or five options only.
            if (letters.length !== 4 && letters.length !== 5) {
                return false;
            }

            const expected = ['A', 'B', 'C', 'D', 'E'];

            return letters.every(
                (letter, index) => letter === expected[index]
            );
        };

        // Keep only questions with complete objective options.
        const objectiveBlocks = detectedBlocks.filter(
            isValidObjectiveStructure
        );

        if (objectiveBlocks.length === 0) {
            return res.status(422).json({
                success: false,
                message:
                    'No complete objective questions with options A-D or A-E were detected.',
                detectedNumberedQuestions: detectedBlocks.length,
                convertedQuestions: 0
            });
        }

        // ==========================================================
        // 9. ENFORCE MAXIMUM 50 OBJECTIVE QUESTIONS
        // ==========================================================
        if (objectiveBlocks.length > MAX_QUESTIONS) {
            return res.status(400).json({
                success: false,
                message:
                    `Maximum of ${MAX_QUESTIONS} objective questions allowed per conversion.`,
                detectedQuestions: objectiveBlocks.length,
                maximumAllowed: MAX_QUESTIONS
            });
        }

        // ==========================================================
        // 10. SPLIT INTO CHUNKS OF 10
        // ==========================================================
        const chunks = [];

        for (
            let i = 0;
            i < objectiveBlocks.length;
            i += CHUNK_SIZE
        ) {
            chunks.push(
                objectiveBlocks.slice(i, i + CHUNK_SIZE)
            );
        }

        // ==========================================================
        // 11. MATHEMATICS / GENERAL SUBJECT PROMPT
        // ==========================================================
        const mathematicsInstructions = `
MATHEMATICS AND KATEX REQUIREMENTS:

This is a Mathematics examination.

- Convert mathematical expressions into valid KaTeX-compatible LaTeX.
- Use $...$ for inline mathematical expressions.
- Use $$...$$ for standalone mathematical expressions where necessary.
- Use \\frac{a}{b} for fractions.
- Use \\sqrt{x} for square roots.
- Use x^{2} for powers.
- Use \\times for multiplication.
- Use \\div for division.
- Use \\pi for pi.
- Use \\sum for summation.
- Use \\int for integration.
- Use \\leq and \\geq for inequalities.
- Use \\neq for inequality.
- Use \\pm for plus or minus.
- Use \\sin, \\cos and \\tan for trigonometric expressions.
- Use \\log and \\ln for logarithms.
- Use \\left and \\right where necessary.
- Format matrices, simultaneous equations, fractions, indices,
  sets and algebraic expressions correctly.
- Mathematical expressions in questionText, options and explanation
  must be KaTeX-compatible.
- Preserve the original mathematical meaning.
- Never change a mathematical expression in a way that changes
  the question or its answer.
- Independently calculate and verify every correct answer.
- Show essential mathematical working in explanations.
- Do not put ordinary English sentences entirely inside LaTeX.
`;

        const SYSTEM_PROMPT = `
You are an expert examination question setter, examiner,
subject specialist and objective question converter.

Your task is to convert examination papers into a clean,
accurate JSON array of multiple-choice objective questions.

STRICT REQUIREMENTS:

==================================================
1. OBJECTIVE QUESTIONS ONLY
==================================================

Accept only questions with exactly four or five options.

Valid formats:
A. Option
A) Option
(A) Option
A: Option
**A.** Option
**(A)** Option

Options can appear on separate lines or on the same line.

Options must be in A, B, C, D order, with E optional.

Reject:
- Theory questions.
- Essay questions.
- Questions without complete options.
- Questions with fewer than four options.
- Questions with more than five options.
- Questions with missing or ambiguous options.

Never invent missing options.

==================================================
2. IGNORE EXAMINATION METADATA
==================================================

Ignore all non-question information, including:

- Examination titles.
- Subject headings.
- School names.
- Class information.
- Examination dates.
- Time limits.
- Total-question declarations.
- Examination instructions.
- General directions.
- Teacher names.
- Candidate information.
- Page numbers.
- Decorative headings.
- Unrelated notes.

Only convert actual objective questions.

==================================================
3. ANSWER KEY HANDLING
==================================================

A supplied answer key is the preferred source of correct answers.

Use the answer key supplied with each chunk.

Match answers using the original question numbers.

Example:

Question 1 -> B -> correctAnswer: 1
Question 2 -> C -> correctAnswer: 2
Question 3 -> A -> correctAnswer: 0

Remember:
A = 0
B = 1
C = 2
D = 3
E = 4

If an answer key entry is missing, solve the question
independently using your subject knowledge.

Never invent an answer without a reasonable basis.

If an answer key conflicts with an obviously incorrect option,
carefully verify the question and select the mathematically
or factually correct option.

Do not include answer-key entries as questions.

==================================================
4. MATHEMATICAL CONTENT
==================================================

${isMathematics ? mathematicsInstructions : `
Preserve all mathematical expressions and symbols.

Where mathematical notation is present, use valid
KaTeX-compatible LaTeX without changing the meaning.
`}

==================================================
5. PRESERVE ORIGINAL CONTENT
==================================================

Preserve the original meaning of every question.

Preserve:
- Unicode characters.
- Scientific notation.
- Phonetic notation such as /str/ and /skr/.
- Currency symbols such as ₦.
- Mathematical symbols.
- Chemical formulas.
- Superscripts and subscripts.
- Units of measurement.
- Proper names and technical terminology.

Do not translate questions.

Remove question numbers from questionText.

Remove option labels from the options array.

==================================================
6. CORRECT ANSWER
==================================================

Every returned question MUST have a valid correct answer.

correctAnswer must be an integer.

It must be between 0 and options.length - 1.

Verify that the selected answer actually matches the option.

==================================================
7. DIFFICULTY
==================================================

Use only:
easy
medium
hard

==================================================
8. EXPLANATION
==================================================

Provide accurate explanations.

Maximum 2-3 concise sentences.

For Mathematics, show the essential calculation.

For other subjects, explain why the answer is correct.

==================================================
9. OUTPUT FORMAT
==================================================

Return ONLY a valid JSON array.

Every object MUST have exactly these five properties:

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

Never return Markdown fences.

Never return commentary.

Never return headings.

Never return theory questions.

Never return incomplete objective questions.

If a question cannot be reliably answered, exclude it.

The entire response must be valid JSON.
`;

        // ==========================================================
        // 12. HELPER: CLEAN OPTION LABELS
        // ==========================================================
        const cleanOption = (option) => {
            return String(option || '')
                .trim()
                .replace(
                    /^\s*(?:\*\*)?\s*(?:\([A-E]\)|[A-E]\s*[.):])\s*(?:\*\*)?\s*/i,
                    ''
                )
                .trim();
        };

        // ==========================================================
        // 13. HELPER: NORMALIZE ANSWER INDEX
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
        // 14. PROCESS CHUNKS IN PARALLEL
        // ==========================================================
        const chunkResults = await Promise.all(
            chunks.map(async (chunk, index) => {
                try {
                    // Extract only answer-key entries for this chunk.
                    const chunkAnswerKey = {};

                    for (const block of chunk) {
                        if (answerKey[block.number]) {
                            chunkAnswerKey[block.number] =
                                answerKey[block.number];
                        }
                    }

                    const sourceText = chunk
                        .map(block => block.text)
                        .join('\n\n');

                    const response =
                        await groq.chat.completions.create({
                            model: 'openai/gpt-oss-120b',

                            messages: [
                                {
                                    role: 'system',
                                    content: SYSTEM_PROMPT
                                },
                                {
                                    role: 'user',
                                    content: `
Convert the following examination questions into the
specified objective JSON format.

SUBJECT:
${selectedSubject || 'General'}

MATHEMATICS MODE:
${isMathematics ? 'ENABLED' : 'DISABLED'}

SUPPLIED ANSWER KEY:
${JSON.stringify(chunkAnswerKey, null, 2)}

IMPORTANT:
- Only return complete objective questions.
- Use the supplied answer key where available.
- Solve questions without supplied answers.
- Preserve the original question meaning.
- Keep four or five options per question.
- Use KaTeX-compatible LaTeX for mathematical expressions.
- Do not include examination metadata.
- Do not include answer-key entries as questions.

SOURCE QUESTIONS:

${sourceText}

Return only the JSON array.
`
                                }
                            ],

                            temperature: 0.1,
                            max_tokens: 7000
                        });

                    // ==================================================
                    // 15. EXTRACT AI RESPONSE
                    // ==================================================
                    let aiText =
                        response.choices?.[0]?.message?.content || '';

                    aiText = aiText
                        .replace(/```json/gi, '')
                        .replace(/```/g, '')
                        .trim();

                    const firstBracket = aiText.indexOf('[');
                    const lastBracket = aiText.lastIndexOf(']');

                    if (
                        firstBracket === -1 ||
                        lastBracket === -1 ||
                        lastBracket < firstBracket
                    ) {
                        throw new Error(
                            'AI did not return a valid JSON array.'
                        );
                    }

                    aiText = aiText.substring(
                        firstBracket,
                        lastBracket + 1
                    );

                    const parsed = JSON.parse(aiText);

                    const questions = Array.isArray(parsed)
                        ? parsed
                        : Array.isArray(parsed.questions)
                            ? parsed.questions
                            : Array.isArray(parsed.data)
                                ? parsed.data
                                : [];

                    // ==================================================
                    // 16. VALIDATE RETURNED QUESTIONS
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

                        if (!questionText) {
                            continue;
                        }

                        // Clean all option labels.
                        const options = question.options
                            .map(cleanOption)
                            .filter(Boolean);

                        // Exactly four or five options.
                        if (
                            options.length !== 4 &&
                            options.length !== 5
                        ) {
                            continue;
                        }

                        // Reject duplicate options.
                        const uniqueOptions = new Set(
                            options.map(option =>
                                option.toLowerCase()
                            )
                        );

                        if (uniqueOptions.size !== options.length) {
                            continue;
                        }

                        // Validate correct answer.
                        const correctAnswer = normalizeAnswer(
                            question.correctAnswer,
                            options.length
                        );

                        if (correctAnswer === null) {
                            continue;
                        }

                        // Validate difficulty.
                        const suppliedDifficulty = String(
                            question.difficulty || ''
                        ).toLowerCase();

                        const difficulty = [
                            'easy',
                            'medium',
                            'hard'
                        ].includes(suppliedDifficulty)
                            ? suppliedDifficulty
                            : 'medium';

                        // Validate explanation.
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
                        `[Question Converter] Chunk ${index + 1}`,
                        {
                            sourceQuestions: chunk.length,
                            aiReturned: questions.length,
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
        // 17. COMBINE ALL CHUNKS
        // ==========================================================
        const allQuestions = chunkResults.flat();

        if (allQuestions.length === 0) {
            return res.status(422).json({
                success: false,
                message:
                    'No valid objective questions could be converted. Check that your questions have complete A-D or A-E options.',
                detectedQuestions: objectiveBlocks.length,
                convertedQuestions: 0,
                rejectedQuestions: objectiveBlocks.length
            });
        }

        // ==========================================================
        // 18. FINAL RESPONSE
        // ==========================================================
        console.log('[Question Converter] Completed:', {
            subject: selectedSubject || 'Not specified',
            mathematicsMode: isMathematics,
            detectedNumberedQuestions: detectedBlocks.length,
            objectiveQuestions: objectiveBlocks.length,
            convertedQuestions: allQuestions.length,
            rejectedQuestions:
                objectiveBlocks.length - allQuestions.length,
            suppliedAnswerKeyEntries: Object.keys(answerKey).length
        });

        return res.status(200).json({
            success: true,

            message:
                'Objective questions converted successfully.',

            subject: selectedSubject || 'Not specified',

            mathematicsMode: isMathematics,

            detectedNumberedQuestions: detectedBlocks.length,

            detectedObjectiveQuestions: objectiveBlocks.length,

            convertedQuestions: allQuestions.length,

            rejectedQuestions:
                objectiveBlocks.length - allQuestions.length,

            answerKeyEntriesFound: Object.keys(answerKey).length,

            maximumAllowed: MAX_QUESTIONS,

            data: allQuestions
        });

    } catch (error) {
        console.error(
            'Groq Convert Error:',
            error
        );

        return res.status(500).json({
            success: false,
            message: 'Failed to convert questions.',
            error: error.message
        });
    }
};
