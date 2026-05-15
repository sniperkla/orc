const Joi = require('joi');
require('dotenv').config();

function hasNonEmptyEnvValue(value) {
  return typeof value === 'string' ? value.trim().length > 0 : Boolean(value);
}

const GROQ_TEXT_MODEL_NAMES = new Set([
  'openai/gpt-oss-20b',
  'openai/gpt-oss-120b'
]);

function looksLikeOpenRouterModel(model) {
  const normalized = String(model || '').trim();
  if (!normalized) return false;
  if (GROQ_TEXT_MODEL_NAMES.has(normalized)) return false;
  return normalized.includes('/') || normalized.startsWith('@preset/');
}

const schema = Joi.object({
  MONGO_URI: Joi.string().required(),
  CLOUDINARY_CLOUD_NAME: Joi.string().required(),
  CLOUDINARY_API_KEY: Joi.string().required(),
  CLOUDINARY_API_SECRET: Joi.string().required(),
  GROQ_API_KEY: Joi.string().allow('').optional(),
  TEXT_AI_API_KEY: Joi.string().allow('').optional(),
  TEXT_AI_BASE_URL: Joi.string().uri().allow('').optional(),
  TEXT_AI_MODEL: Joi.string().default('openai/gpt-oss-120b'),
  TEXT_AI_THINKING_BUDGET: Joi.number().integer().min(0).default(0),
  OPENROUTER_API_KEY: Joi.string().required(),
  OCR_MODEL: Joi.string().default('google/gemini-flash-1.5'),
  SEARCH_EXPLANATION_CONFIDENCE_THRESHOLD: Joi.number().min(0).max(1).default(0.85),
  MEDIA_GROUP_SETTLE_MS: Joi.number().integer().min(300).max(10000).default(1200),
  PORT: Joi.number().default(3000)
}).unknown(true);

const { error, value } = schema.validate(process.env);

if (error) {
  throw new Error(`Config validation error: ${error.message}`);
}

function isPlaceholderToken(token) {
  return /^(your_|changeme|replace_|example|placeholder|<)/i.test(String(token || '').trim());
}

const botTokenKeys = Object.keys(process.env)
  .filter(key => key.startsWith('BOT_TOKEN'))
  .sort((left, right) => left.localeCompare(right, undefined, { numeric: true }));

const seenBotTokens = new Set();
const duplicateBotTokenKeys = [];
const ignoredBotTokenKeys = [];
const botTokens = [];

for (const key of botTokenKeys) {
  const token = String(process.env[key] || '').trim();
  if (!token || isPlaceholderToken(token)) {
    ignoredBotTokenKeys.push(key);
    continue;
  }

  if (seenBotTokens.has(token)) {
    duplicateBotTokenKeys.push(key);
    continue;
  }

  seenBotTokens.add(token);
  botTokens.push(token);
}

if (botTokens.length === 0) {
  throw new Error('Config validation error: No valid BOT_TOKEN keys found in .env');
}

const hasExplicitTextAiBaseUrl = hasNonEmptyEnvValue(process.env.TEXT_AI_BASE_URL);
const hasExplicitTextAiApiKey = hasNonEmptyEnvValue(process.env.TEXT_AI_API_KEY);
const useOpenRouterForTextAi = !hasExplicitTextAiBaseUrl && looksLikeOpenRouterModel(value.TEXT_AI_MODEL);

const resolvedTextAiBaseUrl = hasExplicitTextAiBaseUrl
  ? String(process.env.TEXT_AI_BASE_URL).trim()
  : (useOpenRouterForTextAi
    ? 'https://openrouter.ai/api/v1/chat/completions'
    : 'https://api.groq.com/openai/v1/chat/completions');

const resolvedTextAiApiKey = hasExplicitTextAiApiKey
  ? String(process.env.TEXT_AI_API_KEY).trim()
  : (useOpenRouterForTextAi ? value.OPENROUTER_API_KEY : value.GROQ_API_KEY) || null;

module.exports = {
  mongoUri: value.MONGO_URI,
  cloudinary: {
    cloudName: value.CLOUDINARY_CLOUD_NAME,
    apiKey: value.CLOUDINARY_API_KEY,
    apiSecret: value.CLOUDINARY_API_SECRET
  },
  groqApiKey: value.GROQ_API_KEY,
  textAi: {
    apiKey: resolvedTextAiApiKey,
    baseUrl: resolvedTextAiBaseUrl,
    model: value.TEXT_AI_MODEL,
    thinkingBudget: value.TEXT_AI_THINKING_BUDGET
  },
  openRouterApiKey: value.OPENROUTER_API_KEY,
  ocrModel: value.OCR_MODEL,
  searchExplanationConfidenceThreshold: value.SEARCH_EXPLANATION_CONFIDENCE_THRESHOLD,
  mediaGroupSettleMs: value.MEDIA_GROUP_SETTLE_MS,
  botTokens: botTokens,
  ignoredBotTokenKeys,
  duplicateBotTokenKeys,
  port: value.PORT
};