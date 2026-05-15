const axios = require('axios');
const axiosRetry = require('axios-retry').default || require('axios-retry');
const fs = require('fs');
const path = require('path');
const sharp = require('sharp');
const config = require('./config');
const logger = require('./logger');
const { getKnownTags } = require('./utils/tag-cache');

const OCR_TIMEOUT_MS = 30000;
const MAX_SAMPLE_REFERENCES = 6;
const SAMPLE_TAG_CONFIDENCE_THRESHOLD = 0.55;
const GENERIC_BANK_TAGS = new Set(['SCB', 'KBANK', 'KRUNGTHAI', 'BBL', 'TTB', 'UOB']);

const OCR_OUTPUT_MAX_TOKENS = 420;
const CLASSIFY_OUTPUT_MAX_TOKENS = 160;
const REASONING_BUDGET_TAG = 0;

function getOcrReasoningBudget(buffers, userCaption = '') {
    const imageCount = Array.isArray(buffers) ? buffers.length : 1;
    const hasCaptionHint = Boolean(String(userCaption || '').trim());

    if (imageCount > 1) return 768;
    if (hasCaptionHint) return 384;
    return 256;
}

function getClassifyReasoningBudget(buffers) {
    const imageCount = Array.isArray(buffers) ? buffers.length : 0;
    if (imageCount >= 6) return 256;
    if (imageCount >= 3) return 192;
    return 128;
}

const OCR_SYSTEM_PROMPT = `You are a Thai receipt OCR assistant. Return exactly one JSON object.

Rules:
- Extract: shop, items, tag, price, date, raw_date_text, calendar_type, confidence_score, is_receipt_like, rejection_reason, document_completeness, missing_pages_suspected, needs_review, uncertain_fields, confirmation_message, bill_type, reasoning, suggestions.
- Date format must be DD/MM/YYYY HH:mm in Gregorian AD. If time is missing, use 00:00.
- Always copy the visible date text into raw_date_text before any conversion.
- Convert Thai Buddhist Era years to AD by subtracting 543.
- For 2-digit years: 43-99 means BE shorthand, 00-42 means AD shorthand.
- If date is missing or unclear, set date=null, needs_review=true, and include "date" in uncertain_fields.
- Use only the printed grand total. Never sum line items yourself.
- For multi-page documents, return ONE JSON for the whole document and use only the final total from the LAST page.
- If price is unclear, set needs_review=true and include "price" in uncertain_fields.
- If the page looks incomplete, mark document_completeness as missing_previous_page, missing_next_page, or incomplete_or_unclear; set missing_pages_suspected=true; include "document" in uncertain_fields.
- Items must be the top 3-5 item/service names exactly as printed, joined by ", ".
- Match tag to a known category when it clearly fits; otherwise suggest a descriptive Thai category.
- Return JSON only.`;

const CLASSIFY_SYSTEM_PROMPT = `You group uploaded images into receipt/document sets.

Rules:
- Prefer merging consecutive pages unless clearly different transactions.
- If exactly 2 images, default to one merged group unless obviously different.
- Bank slips / PromptPay slips are standalone.
- Merge when a page looks like a continuation, has no final total, or only has a subtotal/page total.
- Split only when one document clearly ends with a final grand total and the next image is a different transaction.
- Return JSON only: {"groups":[[...],[...]],"reasoning":"..."}`;

/**
 * Compress a buffer for OCR: resize to max 1536px, JPEG quality 85.
 * Gemini Flash Lite reads Thai text and handwriting more accurately at higher resolution.
 */
async function compressForOcr(buffer) {
    try {
        return await sharp(buffer)
            .resize(1536, 1536, { fit: 'inside', withoutEnlargement: true })
            .jpeg({ quality: 85 })
            .toBuffer();
    } catch {
        return buffer; // fallback to original if sharp fails
    }
}

/**
 * Compress a buffer for classification: resize to max 1024px, JPEG quality 70.
 * Gemini Flash Lite benefits from slightly higher resolution for layout detection.
 */
async function compressForClassify(buffer) {
    try {
        return await sharp(buffer)
            .resize(1024, 1024, { fit: 'inside', withoutEnlargement: true })
            .jpeg({ quality: 70 })
            .toBuffer();
    } catch {
        return buffer;
    }
}

// Configure Retry
axiosRetry(axios, { 
    retries: 3, 
    retryDelay: axiosRetry.exponentialDelay,
    retryCondition: (error) => axiosRetry.isNetworkOrIdempotentRequestError(error) || error.code === 'ECONNABORTED'
});

// Helper functions removed.

// Removed hardcoded date math functions; we now trust the LLM.

/**
 * Attempt to parse a raw date string (as written on a handwritten bill) into
 * a normalised DD/MM/YYYY HH:mm Gregorian string.
 * Returns null if the input cannot be confidently parsed.
 */
function parsRawDateText(rawText) {
    if (!rawText || typeof rawText !== 'string') return null;
    const s = rawText.trim();

    // Thai month name lookup (short + long)
    const THAI_MONTH_MAP = {
        'มกราคม':1,'มกรา':1,'ม.ค.':1,'มค':1,
        'กุมภาพันธ์':2,'กุมภา':2,'ก.พ.':2,'กพ':2,
        'มีนาคม':3,'มีนา':3,'มี.ค.':3,'มีค':3,
        'เมษายน':4,'เมษา':4,'เม.ย.':4,'เมย':4,
        'พฤษภาคม':5,'พฤษภา':5,'พ.ค.':5,'พค':5,
        'มิถุนายน':6,'มิถุนา':6,'มิ.ย.':6,'มิย':6,
        'กรกฎาคม':7,'กรกฎา':7,'ก.ค.':7,'กค':7,
        'สิงหาคม':8,'สิงหา':8,'ส.ค.':8,'สค':8,
        'กันยายน':9,'กันยา':9,'ก.ย.':9,'กย':9,
        'ตุลาคม':10,'ตุลา':10,'ต.ค.':10,'ตค':10,
        'พฤศจิกายน':11,'พฤศจิกา':11,'พ.ย.':11,'พย':11,
        'ธันวาคม':12,'ธันวา':12,'ธ.ค.':12,'ธค':12
    };

    function beToAD(y) {
        const BE_OFFSET = 543;                               // BE epoch offset (fixed)
        const now        = new Date();
        const ceCentury  = Math.floor(now.getFullYear() / 100) * 100; // e.g. 2000
        const beCentury  = Math.floor((now.getFullYear() + BE_OFFSET) / 100) * 100; // e.g. 2500
        const ceThresh   = BE_OFFSET % 100;                  // 43 — 2-digit BE/CE split

        const n = Number(y);
        if (isNaN(n)) return null;
        if (n >= beCentury - 100) return n - BE_OFFSET;     // BE 4-digit  e.g. 2569 → 2026
        if (n >= 100)             return n;                  // CE 4-digit  e.g. 2026 → 2026
        // 2-digit ambiguity: digits >= ceThresh belong to current BE century,
        // digits <  ceThresh belong to current CE century.
        // e.g. 69 >= 43 → BE 2569 → CE 2026 ;  26 < 43 → CE 2026
        return n >= ceThresh
            ? beCentury + n - BE_OFFSET
            : ceCentury + n;
    }

    function pad(n) { return String(n).padStart(2, '0'); }

    function toResult(d, m, y, time = '') {
        const adY = beToAD(y);
        if (!adY || adY < 1900 || adY > 2200) return null;
        if (m < 1 || m > 12) return null;
        const maxDay = new Date(adY, m, 0).getDate();
        if (d < 1 || d > maxDay) return null;
        return `${pad(d)}/${pad(m)}/${adY}${time ? ' ' + time : ' 00:00'}`;
    }

    // "D/M/YYYY" or "D-M-YYYY" or "D.M.YYYY"
    let m = s.match(/^(\d{1,2})[\/\-\.](\d{1,2})[\/\-\.](\d{2,4})/);
    if (m) {
        const time = s.match(/(\d{1,2}:\d{2})$/);
        return toResult(+m[1], +m[2], m[3], time?.[1]);
    }

    // "YYYY/M/D" or "YYYY-M-D"
    m = s.match(/^(\d{4})[\/\-](\d{1,2})[\/\-](\d{1,2})/);
    if (m) {
        const time = s.match(/(\d{1,2}:\d{2})$/);
        return toResult(+m[3], +m[2], m[1], time?.[1]);
    }

    // "D MonthName YYYY" or "D MonthName YY"
    for (const [name, mon] of Object.entries(THAI_MONTH_MAP)) {
        const re = new RegExp(`(\\d{1,2})\\s*${name.replace('.','\\.')}\\s*(\\d{2,4})`);
        m = s.match(re);
        if (m) return toResult(+m[1], mon, m[2]);
    }

    return null;
}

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
    const documentCompleteness = typeof normalized.document_completeness === 'string'
        ? normalized.document_completeness.trim().toLowerCase()
        : 'complete';
    const missingPagesSuspected = normalized.missing_pages_suspected === true;
    normalized.is_receipt_like = normalized.is_receipt_like !== false;
    normalized.rejection_reason = typeof normalized.rejection_reason === 'string'
        ? normalized.rejection_reason.trim()
        : '';
    normalized.document_completeness = documentCompleteness || 'complete';
    normalized.missing_pages_suspected = missingPagesSuspected;

    normalized.uncertain_fields = normalizedUncertainFields;
    normalized.suggestions = normalizedSuggestions;
    normalized.confidence_score = confidenceScore;

    // Safety net: if AI date is missing or looks like a BE year was not converted,
    // try to parse raw_date_text deterministically.
    const aiDate = typeof normalized.date === 'string' ? normalized.date.trim() : '';
    const rawDateText = typeof normalized.raw_date_text === 'string' ? normalized.raw_date_text.trim() : '';
    const dateYearMatch = aiDate.match(/\d{4}/);
    const aiYear = dateYearMatch ? Number(dateYearMatch[0]) : null;
    const isLikelyBEYear = aiYear !== null && aiYear >= 2400;

    if (!aiDate || isLikelyBEYear) {
        const parsed = parsRawDateText(rawDateText) || parsRawDateText(aiDate);
        if (parsed) {
            normalized.date = parsed;
            if (!normalizedUncertainFields.includes('date')) {
                normalizedUncertainFields.push('date'); // flag for user review since we corrected it
            }
        }
    }

    const suggestionFields = Object.entries(normalizedSuggestions)
        .filter(([, values]) => Array.isArray(values) && values.length > 0)
        .map(([fieldName]) => String(fieldName || '').trim().toLowerCase());
    const mergedUncertainFields = [...new Set([
        ...normalizedUncertainFields,
        ...suggestionFields
    ])];

    const hasDocumentConcern = missingPagesSuspected || ['missing_previous_page', 'missing_next_page', 'incomplete_or_unclear'].includes(normalized.document_completeness);
    if (hasDocumentConcern && !mergedUncertainFields.includes('document')) {
        mergedUncertainFields.push('document');
    }

    if (!normalized.date && !mergedUncertainFields.includes('date')) {
        mergedUncertainFields.push('date');
    }

    const reviewTargetFields = new Set(['date', 'calendar_year', 'year', 'raw_date_text', 'price', 'total', 'totalprice', 'amount', 'document', 'document_completeness', 'missing_pages', 'page_continuity', 'continuation']);
    const targetedUncertainFields = mergedUncertainFields.filter((field) => reviewTargetFields.has(field));

    normalized.uncertain_fields = targetedUncertainFields;
    normalized.needs_review = Boolean(
        normalized.needs_review
        || targetedUncertainFields.length > 0
        || (confidenceScore !== null && confidenceScore < 0.72)
    );

    if (normalized.needs_review && !normalized.confirmation_message) {
        if (targetedUncertainFields.includes('document') || targetedUncertainFields.includes('document_completeness') || targetedUncertainFields.includes('missing_pages') || targetedUncertainFields.includes('page_continuity') || targetedUncertainFields.includes('continuation')) {
            if (normalized.document_completeness === 'missing_previous_page') {
                normalized.confirmation_message = 'บิลนี้ดูเหมือนเป็นหน้าต่อจากหน้าก่อนหน้า กรุณาส่งบิลใหม่ให้ครบทุกหน้าก่อนบันทึก';
            } else if (normalized.document_completeness === 'missing_next_page') {
                normalized.confirmation_message = 'บิลนี้ดูเหมือนยังไม่ครบหน้าสุดท้าย กรุณาส่งบิลใหม่ให้ครบทุกหน้าก่อนบันทึก';
            } else {
                normalized.confirmation_message = 'บิลนี้อาจถูกส่งมาไม่ครบทุกหน้า กรุณาตรวจสอบก่อนบันทึก';
            }
        } else if (targetedUncertainFields.includes('date') || targetedUncertainFields.includes('calendar_year') || targetedUncertainFields.includes('year') || targetedUncertainFields.includes('raw_date_text')) {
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
            const originalBuffer = await fs.promises.readFile(entry.fullPath);
            const buffer = await compressForClassify(originalBuffer);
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
                { type: 'image_url', image_url: { url: `data:${sample.mimeType};base64,${sample.base64}`, detail: 'low' } }
            );
        });

        userContent.push(
            { type: 'text', text: `OCR hint: ${JSON.stringify({ tag: initialPayload?.tag || null, shop: initialPayload?.shop || null })}` },
            { type: 'text', text: 'Target:' },
            { type: 'image_url', image_url: { url: `data:image/jpeg;base64,${base64Image}`, detail: 'low' } }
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
            response_format: { type: 'json_object' },
            ...(REASONING_BUDGET_TAG > 0 ? { thinking: { type: 'enabled', budget_tokens: REASONING_BUDGET_TAG } } : {})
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
async function extractBillInfo(bufferOrBuffers, userCaption = '') {
    if (!config.openRouterApiKey) return null;

    const knownTags = await getKnownTags();
    const sampleReferences = await getSampleReferences();
    const tagHint = knownTags.length > 0 ? `Known Categories/Layouts: ${knownTags.join(', ')}.` : "";
    const isMultiPage = Array.isArray(bufferOrBuffers) && bufferOrBuffers.length > 1;

    try {
        const rawBuffers = Array.isArray(bufferOrBuffers) ? bufferOrBuffers : [bufferOrBuffers];
        // Compress all images in parallel before sending to API
        const buffers = await Promise.all(rawBuffers.map(compressForOcr));
        const url = 'https://openrouter.ai/api/v1/chat/completions';
        const reasoningBudget = getOcrReasoningBudget(rawBuffers, userCaption);
        const knownCategoryText = knownTags.length > 0 ? `Known tags: ${knownTags.join(', ')}` : 'Known tags: none';

        const userContent = [];

        if (buffers.length > 1) {
            userContent.push({ type: 'text', text: `Multi-page document with ${buffers.length} consecutive pages. Return ONE JSON for the whole document. Use only the final grand total from the LAST page.` });
        } else {
            userContent.push({ type: 'text', text: 'Extract receipt data and return the JSON.' });
        }

        userContent.push({ type: 'text', text: knownCategoryText });

        if (userCaption) {
            userContent.push({
                type: 'text',
                text: `User caption hint: ${userCaption}`
            });
        }

        for (const buffer of buffers) {
            const base64Image = buffer.toString('base64');
            userContent.push({
                type: 'image_url',
                image_url: { url: `data:image/jpeg;base64,${base64Image}` },
            });
        }

        const payload = {
            model: config.ocrModel,
            messages: [
                {
                    role: 'system',
                    content: OCR_SYSTEM_PROMPT
                },
                {
                    role: 'user',
                    content: userContent,
                },
            ],
            response_format: { type: "json_object" },
            max_tokens: OCR_OUTPUT_MAX_TOKENS + reasoningBudget,
            thinking: { type: 'enabled', budget_tokens: reasoningBudget }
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
        const sampleResolverBuffer = rawBuffers[0] || buffers[0] || null;
        const sampleTagMatch = sampleResolverBuffer && shouldRunSampleTagResolver(sampleReferences, normalized)
            ? await resolveTagFromSamples(sampleResolverBuffer, sampleReferences, normalized)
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

function normalizeClassifiedGroups(groups, totalImages) {
    if (!Array.isArray(groups) || totalImages <= 0) {
        return Array.from({ length: totalImages }, (_, index) => [index]);
    }

    const seen = new Set();
    const normalizedGroups = [];

    for (const group of groups) {
        if (!Array.isArray(group) || group.length === 0) continue;

        const normalizedIndices = [...new Set(group
            .map((value) => Number(value))
            .filter((value) => Number.isInteger(value) && value >= 0 && value < totalImages && !seen.has(value))
        )].sort((left, right) => left - right);

        if (normalizedIndices.length === 0) continue;

        let currentSegment = [normalizedIndices[0]];
        seen.add(normalizedIndices[0]);

        for (let index = 1; index < normalizedIndices.length; index++) {
            const value = normalizedIndices[index];
            seen.add(value);

            if (value === currentSegment[currentSegment.length - 1] + 1) {
                currentSegment.push(value);
            } else {
                normalizedGroups.push(currentSegment);
                currentSegment = [value];
            }
        }

        normalizedGroups.push(currentSegment);
    }

    for (let index = 0; index < totalImages; index++) {
        if (!seen.has(index)) {
            normalizedGroups.push([index]);
        }
    }

    return normalizedGroups.sort((left, right) => left[0] - right[0]);
}

/**
 * Classifies if a group of images is a single long receipt or multiple separate receipts.
 */
async function classifyMediaGroup(buffers) {
    if (!config.openRouterApiKey || buffers.length < 2) return { groups: buffers.map((_, i) => [i]) };

    try {
        const url = 'https://openrouter.ai/api/v1/chat/completions';
        const reasoningBudget = getClassifyReasoningBudget(buffers);

        // Compress images for classification — smaller size, only needs layout visibility
        const compressedBuffers = await Promise.all(buffers.map(compressForClassify));
        const userContent = [{ type: 'text', text: `Group these ${buffers.length} uploaded images into receipt/document sets. Default to merging consecutive pages unless clearly separate.` }];
        
        for (let i = 0; i < compressedBuffers.length; i++) {
            const base64Image = compressedBuffers[i].toString('base64');
            userContent.push({
                type: 'text',
                text: `Image index ${i}:`
            });
            userContent.push({
                type: 'image_url',
                image_url: { url: `data:image/jpeg;base64,${base64Image}`, detail: 'low' },
            });
        }

        const payload = {
            model: config.ocrModel,
            messages: [
                { role: 'system', content: CLASSIFY_SYSTEM_PROMPT },
                { role: 'user', content: userContent }
            ],
            response_format: { type: 'json_object' },
            max_tokens: CLASSIFY_OUTPUT_MAX_TOKENS + reasoningBudget,
            thinking: { type: 'enabled', budget_tokens: reasoningBudget }
        };

        const response = await axios.post(url, payload, {
            timeout: OCR_TIMEOUT_MS,
            headers: { 
                'Authorization': `Bearer ${config.openRouterApiKey}`,
                'Content-Type': 'application/json'
            }
        });

        const rawContent = response.data.choices[0].message.content;
        const parsed = JSON.parse(rawContent.replace(/```json/g, '').replace(/```/g, '').trim());
        if (!parsed.groups || !Array.isArray(parsed.groups)) {
            return { groups: buffers.map((_, i) => [i]) };
        }
        return {
            ...parsed,
            groups: normalizeClassifiedGroups(parsed.groups, buffers.length)
        };
    } catch (error) {
        logger.error('[OCR] Classification Error: %s', error.message);
        return { groups: buffers.map((_, i) => [i]) };
    }
}

module.exports = { extractBillInfo, classifyMediaGroup };
