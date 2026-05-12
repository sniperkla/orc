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

// Reasoning budgets for Gemini Flash Lite via OpenRouter
// OCR: high — must handle BE/CE years, handwriting, multi-page grand totals
// Classify: medium — must reason about page continuity and subtotals
// Tag resolver: none — simple visual similarity match, speed > depth
const REASONING_BUDGET_OCR      = 2048;
const REASONING_BUDGET_CLASSIFY = 1024;
const REASONING_BUDGET_TAG      = 0;    // disabled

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
    normalized.is_receipt_like = normalized.is_receipt_like !== false;
    normalized.rejection_reason = typeof normalized.rejection_reason === 'string'
        ? normalized.rejection_reason.trim()
        : '';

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
        
        const systemPrompt = `You are a Thai receipt OCR assistant. Extract structured data from receipt images and return a single JSON object.

Known receipt categories (tags): ${tagHint || 'none'}
${isMultiPage ? 'MULTI-PAGE DOCUMENT: These are consecutive pages of one document. Do NOT set is_receipt_like=false because one page has no total — wait for the last page. Return ONE JSON for the entire document.' : ''}

## Date
- Return date in DD/MM/YYYY HH:mm format (Gregorian AD / ค.ศ.). If time is not visible, use 00:00.
- Always populate "raw_date_text" with exactly what you see written on the bill, before any conversion.
- Thai Buddhist Era (พ.ศ.) years: subtract 543 to convert to AD. Examples: 2568 → AD 2025, 2569 → AD 2026, 2567 → AD 2024.
- Two-digit year disambiguation — Thai bills use two shorthand systems:
  - **BE shorthand** (พ.ศ.): last 2 digits of the Buddhist Era year. Range 43–99 for years CE 2000–2099. Example: "69" = พ.ศ. 2569 → AD 2026. "68" = พ.ศ. 2568 → AD 2025.
  - **CE shorthand** (ค.ศ.): last 2 digits of the Christian Era year. Range 00–42 for years CE 2000–2042. Example: "26" = CE 2026. "25" = CE 2025.
  - **Rule**: if 2-digit year ≥ 43 → treat as BE (subtract from 2500+n, then -543). If < 43 → treat as CE 20xx.
- Handwritten date formats you may encounter:
  - "5/5/68" → day=5, month=5, year=BE 68→2568→AD 2025 → 05/05/2025
  - "5/5/26" → day=5, month=5, year=CE 26→AD 2026 → 05/05/2026
  - "10 ม.ค. 68" → day=10, month=January, BE 68→AD 2025 → 10/01/2025
  - "วันที่ 3 เมษา 2567" → day=3, month=April, BE 2567→AD 2024 → 03/04/2024
  - "15/08/2569" → day=15, month=8, BE 2569→AD 2026 → 15/08/2026
  - "3-4-69" → day=3, month=4, BE 69→2569→AD 2026 → 03/04/2026
  - "12/5/26" → day=12, month=5, CE 26→AD 2026 → 12/05/2026
- If only month+year are visible (no day): use day=1.
- If the date is completely illegible or missing, set date=null, needs_review=true, and add "date" to uncertain_fields.

## Price
- Use ONLY the printed grand total line: "Total", "Grand Total", "รวมทั้งสิ้น", "ยอดรวม", "ยอดสุทธิ".
- NEVER calculate by summing individual line items yourself.
- For multi-page documents, the grand total is on the LAST page — use that value.
- If price is unclear, set needs_review=true and include "price" in uncertain_fields.

## Items
- List the top 3–5 purchased product or service names, joined by ", ".
- Copy the EXACT text as printed — Thai stays Thai, English stays English. Do NOT translate or paraphrase.
- Example: if bill shows "น้ำมันพืช, ปลากระป๋อง, ข้าวสาร" → output exactly that.

## Tag
- Match to a Known Category if possible. Use the exact tag name.
- If no known tag fits, suggest a descriptive Thai category name.

## Output JSON schema:
{
  "shop": "string",
  "items": "string",
  "tag": "string",
  "price": number,
  "date": "DD/MM/YYYY HH:mm",
  "raw_date_text": "string",
  "calendar_type": "AD|BE|TWO_DIGIT_AD|TWO_DIGIT_BE|unknown",
  "confidence_score": number (0–1),
  "is_receipt_like": boolean,
  "rejection_reason": "string",
  "needs_review": boolean,
  "uncertain_fields": ["date"|"price"|...],
  "confirmation_message": "string",
  "bill_type": "handwritten_bill|printed_bill|payment_slip|quotation|invoice|other",
  "reasoning": "short string",
  "suggestions": {}
}`;

        const userContent = [];
        
        if (buffers.length > 1) {
            userContent.push({ type: 'text', text: `Analyze this multi-page financial document (${buffers.length} consecutive pages). Return a SINGLE JSON object. The FINAL total amount is printed on the LAST page as "Total" or "Grand Total" — use that number for "price". Do NOT sum individual line items yourself.` });
        } else {
            userContent.push({ type: 'text', text: 'Analyze this receipt and return the JSON.' });
        }

        if (userCaption) {
            userContent.push({
                type: 'text',
                text: `CRITICAL HINT FROM USER: The user provided the following caption along with the image: "${userCaption}". If this implies a specific category (tag), shop name, or price, you MUST prioritize it and use it to fill in the missing data.`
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
                    content: systemPrompt
                },
                {
                    role: 'user',
                    content: userContent,
                },
            ],
            response_format: { type: "json_object" },
            max_tokens: 800 + REASONING_BUDGET_OCR,
            thinking: { type: 'enabled', budget_tokens: REASONING_BUDGET_OCR }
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
        
        const systemPrompt = `You are a receipt page grouper. Given ${buffers.length} images (indexed 0..${buffers.length - 1}), output which images belong to the SAME receipt/document.

MERGE-FIRST RULE: When in doubt, MERGE consecutive pages into one group. Only split when you are 100% certain the pages are completely different transactions.

--- HOW TO DECIDE ---

ALWAYS STANDALONE (never merge with others):
  • Bank transfer slips / PromptPay slips (SCB, KBank, KTB, BBL, Krungthai, etc.)
  • A page that has a completely different store name/logo than its neighbor

ALWAYS MERGE consecutive pages if ANY of these are true:
  • The page ends with "ยอดหน้านี้" / "ยอดรวมหน้า" / "Subtotal" / "Page Total" — this is a PAGE subtotal, NOT the final total. The bill continues on the next page.
  • The page has NO total line at all (just item lists) AND the next page has the same store header
  • The page header says "หน้าที่ 1/2", "Page 1 of 2", "ต่อหน้าถัดไป", or similar continuation text

SPLIT only if:
  • A page has "รวมทั้งสิ้น" / "Grand Total" / "ยอดสุทธิ" / "รวมเงิน" at the bottom (this is the FINAL total — this group ends here)
  • AND the next page is clearly a different document/store/transaction

--- EXAMPLES ---
2 separate SCB slips → {"groups":[[0],[1]],"reasoning":"Two independent bank slips"}
Makro p1 (ยอดหน้านี้) + Makro p2 (รวมทั้งสิ้น) → {"groups":[[0,1]],"reasoning":"p1 page subtotal only, p2 has grand total"}
Makro p1 + Makro p2 + SCB slip → {"groups":[[0,1],[2]],"reasoning":"Makro pages merge; SCB is standalone"}
3-page invoice (p1+p2 no total, p3 grand total) → {"groups":[[0,1,2]],"reasoning":"One invoice, grand total only on p3"}
2 complete separate Makro receipts each with their own grand total → {"groups":[[0],[1]],"reasoning":"Each has its own grand total"}

Return JSON only: {"groups":[[...],[...]],"reasoning":"..."}`;

        // Compress images for classification — smaller size, only needs layout visibility
        const compressedBuffers = await Promise.all(buffers.map(compressForClassify));
        const userContent = [{ type: 'text', text: `Group these ${buffers.length} receipt images. IMPORTANT: DEFAULT TO MERGING consecutive pages unless you are certain they are separate transactions. A page ending with a page subtotal (ยอดหน้านี้) is NEVER complete — always merge it with the next page.` }];
        
        for (let i = 0; i < compressedBuffers.length; i++) {
            const base64Image = compressedBuffers[i].toString('base64');
            userContent.push({
                type: 'text',
                text: `Image index ${i}:`
            });
            userContent.push({
                type: 'image_url',
                image_url: { url: `data:image/jpeg;base64,${base64Image}` },
            });
        }

        const payload = {
            model: config.ocrModel,
            messages: [
                { role: 'system', content: systemPrompt },
                { role: 'user', content: userContent }
            ],
            response_format: { type: 'json_object' },
            max_tokens: 400 + REASONING_BUDGET_CLASSIFY,
            thinking: { type: 'enabled', budget_tokens: REASONING_BUDGET_CLASSIFY }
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
