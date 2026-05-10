const Joi = require('joi');
require('dotenv').config();

const schema = Joi.object({
  MONGO_URI: Joi.string().required(),
  CLOUDINARY_CLOUD_NAME: Joi.string().required(),
  CLOUDINARY_API_KEY: Joi.string().required(),
  CLOUDINARY_API_SECRET: Joi.string().required(),
  GROQ_API_KEY: Joi.string().required(),
  OPENROUTER_API_KEY: Joi.string().required(),
  OCR_MODEL: Joi.string().default('google/gemini-flash-1.5'),
  PORT: Joi.number().default(3000)
}).unknown(true);

const { error, value } = schema.validate(process.env);

if (error) {
  throw new Error(`Config validation error: ${error.message}`);
}

// Automatically collect all keys starting with BOT_TOKEN
const botTokens = Object.keys(process.env)
  .filter(key => key.startsWith('BOT_TOKEN'))
  .map(key => process.env[key].trim())
  .filter(t => t);

if (botTokens.length === 0) {
  throw new Error('Config validation error: No BOT_TOKEN keys found in .env');
}

module.exports = {
  mongoUri: value.MONGO_URI,
  cloudinary: {
    cloudName: value.CLOUDINARY_CLOUD_NAME,
    apiKey: value.CLOUDINARY_API_KEY,
    apiSecret: value.CLOUDINARY_API_SECRET
  },
  groqApiKey: value.GROQ_API_KEY,
  openRouterApiKey: value.OPENROUTER_API_KEY,
  ocrModel: value.OCR_MODEL,
  botTokens: botTokens,
  port: value.PORT
};