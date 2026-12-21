
const crypto = require("crypto");

const whatsappBotAuth = (req, res, next) => {
    try {
        const expectedSecret = process.env.ABACK_BOT_API_SECRET;
        const suppliedSecret = req.headers["x-bot-secret"];

        if (!expectedSecret || !suppliedSecret) {
            return res.status(401).json({
                success: false,
                message: "Unauthorized request."
            });
        }

        const expectedBuffer = Buffer.from(expectedSecret);
        const suppliedBuffer = Buffer.from(String(suppliedSecret));

        if (
            expectedBuffer.length !== suppliedBuffer.length ||
            !crypto.timingSafeEqual(expectedBuffer, suppliedBuffer)
        ) {
            return res.status(401).json({
                success: false,
                message: "Unauthorized request."
            });
        }

        next();
    } catch (error) {
        console.error("WhatsApp bot authentication error:", error);

        return res.status(401).json({
            success: false,
            message: "Unauthorized request."
        });
    }
};

module.exports = whatsappBotAuth;
