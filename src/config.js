require('dotenv').config();

module.exports = {
    cloudinary: {
        cloudName: process.env.CLOUDINARY_CLOUD_NAME,
        apiKey: process.env.CLOUDINARY_API_KEY,
        apiSecret: process.env.CLOUDINARY_API_SECRET,
    },
    groqApiKey: process.env.GROQ_API_KEY,
    googleVisionApiKey: process.env.GOOGLE_VISION_API_KEY,
    openRouterApiKey: process.env.OPENROUTER_API_KEY,
    ocrModel: process.env.OCR_MODEL || '@preset/vision',
    mongoUri: process.env.MONGO_URI || 'mongodb://localhost:27017/bill_db',
    // Array of bots with their tokens and folder names
    bots: [
        { name: "uoteru", token: process.env.BOT_TOKEN_1 },
        { name: "bot2", token: process.env.BOT_TOKEN_2 },
        { name: "bot3", token: process.env.BOT_TOKEN_3 },
    ],
    localStoragePath: './data/images'
};