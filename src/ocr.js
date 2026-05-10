const axios = require('axios');
const axiosRetry = require('axios-retry').default || require('axios-retry');
const fs = require('fs');
const path = require('path');
const config = require('./config');
const logger = require('./logger');
const { getKnownTags } = require('./utils/tag-cache');

const OCR_TIMEOUT_MS = 30000;
const MAX_SAMPLE_REFERENCES = 6;
const SAMPLE_TAG_CONFIDENCE_THRESHOLD = 0.55;
const GENERIC_BANK_TAGS = new Set(['SCB', 'KBANK', 'KRUNGTHAI', 'BBL', 'TTB', 'UOB']);

// Configure Retry
axiosRetry(axios, { 
    retries: 3, 
    retryDelay: axiosRetry.exponentialDelay,
    retryCondition: (error) => axiosRetry.isNetworkOrIdempotentRequestError(error) || error.code === 'ECONNABORTED'
});

// Helper functions removed.

// Removed hardcoded date math functions; we now trust the LLM.

function normalizeOcrPayload(payload) {
    if (!payload || typeof payload !== 'object') return payload;

    const normalized = { ...payload };
    const originalDate = normalized.date;
    const normalizedUncertainFields = Array.isArray(normalized.uncertain_fields)
        ? [...new Set(normalized.uncertain_fields
            .map((field) => String(field || '').trim().toLowerCase())
            .filter(Boolean))]
        : [];
    const normalizedSuggestions = normalized.suggestions && typeof normalized.suggestions === 'object'
        ? normalized.suggestions
        : {};
    const confidenceScore = typeof normalized.confidence_score === 'number'
        ? normalized.confidence_score
        : null;
    normalized.is_receipt_like = normalized.is_receipt_like !== false;
    normalized.rejection_reason = typeof normalized.rejection_reason === 'string'
        ? normalized.rejection_reason.trim()
        : '';

    normalized.uncertain_fields = normalizedUncertainFields;
    normalized.suggestions = normalizedSuggestions;
    normalized.confidence_score = confidenceScore;
    // We trust the LLM to provide the correct date natively.

    const suggestionFields = Object.entries(normalizedSuggestions)
        .filter(([, values]) => Array.isArray(values) && values.length > 0)
        .map(([fieldName]) => String(fieldName || '').trim().toLowerCase());
    const mergedUncertainFields = [...new Set([
        ...normalizedUncertainFields,
        ...suggestionFields
    ])];

    if (!normalized.date && !mergedUncertainFields.includes('date')) {
        mergedUncertainFields.push('date');
    }

    const reviewTargetFields = new Set(['date', 'calendar_year', 'year', 'raw_date_text', 'price', 'total', 'totalprice', 'amount']);
    const targetedUncertainFields = mergedUncertainFields.filter((field) => reviewTargetFields.has(field));

    normalized.uncertain_fields = targetedUncertainFields;
    normalized.needs_review = Boolean(
        normalized.needs_review
        || targetedUncertainFields.length > 0
        || (confidenceScore !== null && confidenceScore < 0.72)
    );

    if (normalized.needs_review && !normalized.confirmation_message) {
        if (targetedUncertainFields.includes('date') || targetedUncertainFields.includes('calendar_year') || targetedUncertainFields.includes('year') || targetedUncertainFields.includes('raw_date_text')) {
            normalized.confirmation_message = 'กรุณาตรวจสอบวันที่และปีของบิลนี้ก่อนยืนยัน';
        } else if (targetedUncertainFields.includes('price') || targetedUncertainFields.includes('total') || targetedUncertainFields.includes('totalprice') || targetedUncertainFields.includes('amount')) {
            normalized.confirmation_message = 'กรุณาตรวจสอบยอดเงินก่อนยืนยัน';
        } else {
            normalized.confirmation_message = 'กรุณาตรวจสอบข้อมูลที่ AI อ่านได้ก่อนยืนยัน';
        }
    }

    return normalized;
}

async function getSampleReferences() {
    const sampleDir = path.join(process.cwd(), 'samplebills');
    if (!fs.existsSync(sampleDir)) return [];

    const files = await fs.promises.readdir(sampleDir);
    const fileStats = await Promise.all(files.map(async (fileName) => {
        const fullPath = path.join(sampleDir, fileName);
        const stat = await fs.promises.stat(fullPath);
        return {
            fileName,
            fullPath,
            mtimeMs: stat.mtimeMs,
            tag: path.parse(fileName).name.split('_')[0].toUpperCase()
        };
    }));

    const latestByTag = new Map();
    for (const entry of fileStats.sort((a, b) => b.mtimeMs - a.mtimeMs)) {
        if (!entry.tag) continue;
        if (!latestByTag.has(entry.tag)) {
            latestByTag.set(entry.tag, entry);
        }
        if (latestByTag.size >= MAX_SAMPLE_REFERENCES) break;
    }

    const references = [];
    for (const entry of latestByTag.values()) {
        try {
            const buffer = await fs.promises.readFile(entry.fullPath);
            const extension = path.extname(entry.fileName).toLowerCase();
            const mimeType = extension === '.png' ? 'image/png' : 'image/jpeg';
            references.push({
                tag: entry.tag,
                mimeType,
                base64: buffer.toString('base64')
            });
        } catch (error) {
            logger.warn('[OCR] Failed to read sample reference %s: %s', entry.fileName, error.message);
        }
    }

    return references;
}

async function resolveTagFromSamples(buffer, sampleReferences, initialPayload = null) {
    if (!config.openRouterApiKey || !Array.isArray(sampleReferences) || sampleReferences.length === 0) {
        return null;
    }

    try {
        const base64Image = buffer.toString('base64');
        const url = 'https://openrouter.ai/api/v1/chat/completions';
        const candidateTags = sampleReferences.map((sample) => sample.tag).filter(Boolean);
        const userContent = [
            {
                type: 'text',
                text: `Match target bill to one of these sample labels: ${candidateTags.join(', ')}. Prefer trained label over generic bank name.`
            }
        ];

        sampleReferences.forEach((sample, index) => {
            userContent.push(
                { type: 'text', text: `[${sample.tag}]` },
                { type: 'image_url', image_url: { url: `data:${sample.mimeType};base64,${sample.base64}` } }
            );
        });

        userContent.push(
            { type: 'text', text: `OCR hint: ${JSON.stringify({ tag: initialPayload?.tag || null, shop: initialPayload?.shop || null })}` },
            { type: 'text', text: 'Target:' },
            { type: 'image_url', image_url: { url: `data:image/jpeg;base64,${base64Image}` } }
        );

        const payload = {
            model: config.ocrModel,
            messages: [
                {
                    role: 'system',
                    content: `Sample-based receipt tag classifier. JSON only.
Choose from sample labels only. Focus on layout, structure, typography, stamps, signatures. Ignore amounts/dates/names. No match→tag:null, confidence<0.5.
{"tag":"str|null","confidence":num,"reasoning":"short str"}`
                },
                { role: 'user', content: userContent }
            ],
            response_format: { type: 'json_object' }
        };

        const response = await axios.post(url, payload, {
            timeout: OCR_TIMEOUT_MS,
            headers: {
                'Authorization': `Bearer ${config.openRouterApiKey}`,
                'Content-Type': 'application/json'
            }
        });

        const content = response.data.choices[0].message.content;
        const parsed = JSON.parse(content);
        const tag = typeof parsed?.tag === 'string' ? parsed.tag.trim().toUpperCase() : null;
        const confidence = typeof parsed?.confidence === 'number' ? parsed.confidence : 0;

        if (!tag || !candidateTags.includes(tag) || confidence < SAMPLE_TAG_CONFIDENCE_THRESHOLD) {
            return null;
        }

        return {
            tag,
            confidence,
            reasoning: typeof parsed?.reasoning === 'string' ? parsed.reasoning.trim() : ''
        };
    } catch (error) {
        logger.warn('[OCR] Sample tag resolver failed: %s', error.message);
        return null;
    }
}

function shouldRunSampleTagResolver(sampleReferences, initialPayload = null) {
    if (!Array.isArray(sampleReferences) || sampleReferences.length === 0) return false;

    const customSampleTags = sampleReferences
        .map((sample) => sample.tag)
        .filter((tag) => tag && !GENERIC_BANK_TAGS.has(tag));
    if (customSampleTags.length === 0) return false;

    const currentTag = typeof initialPayload?.tag === 'string' ? initialPayload.tag.trim().toUpperCase() : '';
    if (!currentTag) return true;

    if (GENERIC_BANK_TAGS.has(currentTag)) return true;
    if (customSampleTags.includes(currentTag)) return false;

    return Boolean(initialPayload?.needs_review);
}

/**
 * Extracts bill information into a structured JSON format using specialized 
 * rules for handwritten and slip-type documents.
 */
async function extractBillInfo(buffer, userCaption = '') {
    if (!config.openRouterApiKey) return null;

    const knownTags = await getKnownTags();
    const sampleReferences = await getSampleReferences();
    const tagHint = knownTags.length > 0 ? `Known Categories/Layouts: ${knownTags.join(', ')}.` : "";

    try {
        const base64Image = buffer.toString('base64');
        const url = 'https://openrouter.ai/api/v1/chat/completions';
        
        const systemPrompt = `Extract receipt data→JSON. Tags: ${tagHint || 'none'}.
Rules: Read Thai handwritten/printed bills/slips. Not a receipt→is_receipt_like=false.
Date: Return Gregorian AD in DD/MM/YYYY HH:mm. BE year(e.g.2568)→subtract 543. 2-digit year: Thai "69"→2569→2026. Output used directly, no post-processing.
Uncertain date/price→needs_review=true + uncertain_fields.
Tags: Use exact Known Tag if match. Prefer Thai names. No known fit→suggest Thai category.
{"shop":"str","items":"str","tag":"str","price":num,"date":"DD/MM/YYYY HH:mm","raw_date_text":"str","calendar_type":"AD|BE|TWO_DIGIT_AD|TWO_DIGIT_BE|unknown","confidence_score":num,"is_receipt_like":bool,"rejection_reason":"str","needs_review":bool,"uncertain_fields":["date","calendar_year","price"],"confirmation_message":"str","bill_type":"handwritten_bill|printed_bill|payment_slip|other","reasoning":"short str","suggestions":{}}`;

        const userContent = [
            { 
                type: 'text', 
                text: 'Analyze this receipt and return the JSON.'
            }
        ];

        if (userCaption) {
            userContent.push({
                type: 'text',
                text: `CRITICAL HINT FROM USER: The user provided the following caption along with the image: "${userCaption}". If this implies a specific category (tag), shop name, or price, you MUST prioritize it and use it to fill in the missing data.`
            });
        }

        userContent.push(
            {
                type: 'text',
                text: 'Receipt image:'
            },
            {
                type: 'image_url',
                image_url: { url: `data:image/jpeg;base64,${base64Image}` },
            }
        );

        const payload = {
            model: config.ocrModel,
            messages: [
                {
                    role: 'system',
                    content: systemPrompt
                },
                {
                    role: 'user',
                    content: userContent,
                },
            ],
            response_format: { type: "json_object" }
        };

        const response = await axios.post(url, payload, {
            timeout: OCR_TIMEOUT_MS,
            headers: { 
                'Authorization': `Bearer ${config.openRouterApiKey}`, 
                'Content-Type': 'application/json' 
            },
        });

        const content = response.data.choices[0].message.content;
        const normalized = normalizeOcrPayload(JSON.parse(content));
        const sampleTagMatch = shouldRunSampleTagResolver(sampleReferences, normalized)
            ? await resolveTagFromSamples(buffer, sampleReferences, normalized)
            : null;
        if (sampleTagMatch?.tag) {
            normalized.tag = sampleTagMatch.tag;
            normalized.reasoning = `${normalized.reasoning || ''} Sample-tag override: ${sampleTagMatch.tag} (${Math.round(sampleTagMatch.confidence * 100)}%). ${sampleTagMatch.reasoning || ''}`.trim();
        }

        return normalized;
    } catch (error) {
        logger.error('[OCR] AI Extraction failed: %s', error.message);
        return null;
    }
}

module.exports = { extractBillInfo };
