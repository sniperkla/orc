const axios = require('axios');
const axiosRetry = require('axios-retry').default || require('axios-retry');
const config = require('./config');
const logger = require('./logger');
const Bill = require('./models/Bill');
const { getKnownTags } = require('./utils/tag-cache');

const AI_TIMEOUT_MS = 10000;
const BILL_HISTORY_START = '2000-01-01';
const SUMMARY_KEYWORDS = ['ยอด', 'สรุป'];
const BILL_KEYWORDS = ['บิล', 'รายการ'];
const QUERY_VERBS = ['ขอ', 'ดู', 'แสดง', 'ค้นหา'];
const TODAY_PHRASES = ['วันนี้', 'ขอวันนี้', 'รายงานวันนี้'];
const YESTERDAY_PHRASES = ['เมื่อวาน', 'เมื่อวานนี้'];
const TEMPORAL_HINTS = ['วันที่', 'วัน', 'เดือน', 'ปี', 'สัปดาห์', 'อาทิตย์', 'ตั้งแต่', 'ระหว่าง', 'ถึง', 'จนถึง', 'ก่อน', 'หลัง', ...TODAY_PHRASES, ...YESTERDAY_PHRASES];
const SEARCH_FILLER_TERMS = new Set([
    'ใน', 'นี้', 'ในนี้', 'ตรงนี้', 'อันนี้', 'ใบนี้', 'รายการนี้', 'บิลนี้', 'อัน', 'ตรง', 'นั้น', 'โน้น', 'อันนั้น'
]);
const PRICE_LABEL_TERMS  = ['ยอดรวม', 'ยอด', 'ราคารวม', 'ราคา', 'เป็นเงิน', 'เงิน'];
const PRICE_GT_TERMS     = ['แพงกว่า', 'มากกว่า', 'เกิน', 'สูงกว่า', 'above', 'over'];
const PRICE_LT_TERMS     = ['ต่ำกว่า', 'น้อยกว่า', 'ไม่เกิน', 'ถูกกว่า', 'under', 'below'];
const PRICE_APPROX_TERMS = ['ประมาณ', 'ราว', 'ราวๆ', 'ใกล้เคียง', 'ประมาณว่า'];
const _escRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const _numPat = '(\\d[\\d,]*(?:\\.\\d{1,2})?)\\s*(?:บาท)?';
const PRICE_GT_REGEX = new RegExp(`(?:${PRICE_GT_TERMS.map(_escRe).join('|')})\\s*${_numPat}`);
const PRICE_LT_REGEX = new RegExp(`(?:${PRICE_LT_TERMS.map(_escRe).join('|')})\\s*${_numPat}`);
const PRICE_COMPARATIVE_GUARD = new RegExp([...PRICE_GT_TERMS, ...PRICE_LT_TERMS, ...PRICE_APPROX_TERMS].map(_escRe).join('|'));
const PRICE_EXACT_REGEX = new RegExp(`(?:${PRICE_LABEL_TERMS.map(_escRe).join('|')})?\\s*(\\d[\\d,]*(?:\\.\\d{1,2})?)\\s*บาท`);
const TAG_ALIASES = {
    SCB: ['ไทยพาณิชย์', 'scb'],
    KBANK: ['กสิกร', 'กสิกรไทย', 'kbank'],
    KRUNGTHAI: ['กรุงไทย', 'ktb', 'krungthai'],
    BBL: ['กรุงเทพ', 'bbl'],
    TTB: ['ทหารไทยธนชาต', 'ธนชาต', 'ttb'],
    UOB: ['ยูโอบี', 'uob']
};
const THAI_MONTHS = [
    { month: 0, aliases: ['มกราคม', 'มกรา', 'มค'] },
    { month: 1, aliases: ['กุมภาพันธ์', 'กุมภา', 'กพ'] },
    { month: 2, aliases: ['มีนาคม', 'มีนา', 'มีค'] },
    { month: 3, aliases: ['เมษายน', 'เมษา', 'เมย'] },
    { month: 4, aliases: ['พฤษภาคม', 'พฤษภา', 'พค'] },
    { month: 5, aliases: ['มิถุนายน', 'มิถุนา', 'มิย'] },
    { month: 6, aliases: ['กรกฎาคม', 'กรกฎา', 'กค'] },
    { month: 7, aliases: ['สิงหาคม', 'สิงหา', 'สค'] },
    { month: 8, aliases: ['กันยายน', 'กันยา', 'กย'] },
    { month: 9, aliases: ['ตุลาคม', 'ตุลา', 'ตค'] },
    { month: 10, aliases: ['พฤศจิกายน', 'พฤศจิกา', 'พย'] },
    { month: 11, aliases: ['ธันวาคม', 'ธันวา', 'ธค'] }
];
const THAI_MONTH_LOOKUP = new Map(
    THAI_MONTHS.flatMap(({ month, aliases }) => aliases.map((alias) => [alias, month]))
);
const THAI_MONTH_PATTERN = Array.from(THAI_MONTH_LOOKUP.keys())
    .sort((a, b) => b.length - a.length)
    .map(escapeRegex)
    .join('|');
const BILL_QUERY_SCHEMA = [
    'Collection: bills',
    '- botName: string (active bot identifier)',
    '- confirmed: boolean (only confirmed bills should be searched)',
    '- shopName: string|null (merchant/store name)',
    '- items: string|null (OCR-extracted line items or summary text)',
    '- tag: string|null (category or bank tag, usually uppercase)',
    '- ocrText: string|null (full OCR text for loose text matching)',
    '- totalPrice: number (bill amount in THB)',
    '- timestamp: date (bill date on the receipt)',
    '- createdAt: date (record creation date)',
    '- imageUrl/imageUrls/imagePath: media only, not useful for semantic search'
];

// Configure Retry
axiosRetry(axios, { 
    retries: 3, 
    retryDelay: axiosRetry.exponentialDelay,
    retryCondition: (error) => axiosRetry.isNetworkOrIdempotentRequestError(error) || error.code === 'ECONNABORTED'
});

function hasTextAiConfig() {
    return Boolean(config.textAi?.apiKey && config.textAi?.baseUrl && config.textAi?.model);
}

async function requestTextAi(messages, options = {}) {
    if (!hasTextAiConfig()) {
        throw new Error('Text AI is not configured');
    }

    const payload = {
        model: config.textAi.model,
        messages,
        temperature: options.temperature ?? 0.1
    };

    if (options.responseFormat) {
        payload.response_format = options.responseFormat;
    }

    const thinkingBudget = options.thinkingBudget ?? config.textAi.thinkingBudget ?? 0;
    if (thinkingBudget > 0) {
        payload.thinking = { type: 'enabled', budget_tokens: thinkingBudget };
        // max_tokens must cover both thinking tokens and the actual output
        const outputTokens = typeof options.maxTokens === 'number' ? options.maxTokens : 1024;
        payload.max_tokens = outputTokens + thinkingBudget;
        payload.temperature = 1; // required by some providers when thinking is on
    } else if (typeof options.maxTokens === 'number') {
        payload.max_tokens = options.maxTokens;
    }

    const response = await axios.post(
        config.textAi.baseUrl,
        payload,
        {
            timeout: AI_TIMEOUT_MS,
            headers: {
                'Authorization': `Bearer ${config.textAi.apiKey}`,
                'Content-Type': 'application/json'
            }
        }
    );

    return response.data?.choices?.[0]?.message?.content?.trim() || '';
}

function escapeRegex(value) {
    return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function normalizeMessage(message) {
    return (message || '')
        .toString()
        .trim()
        .toLowerCase()
        .replace(/\./g, '')
        .replace(/\s+/g, ' ');
}

function compactMessage(message) {
    return normalizeMessage(message).replace(/\s+/g, '');
}

function levenshteinDistance(a, b) {
    if (a === b) return 0;
    if (!a.length) return b.length;
    if (!b.length) return a.length;

    const prev = Array.from({ length: b.length + 1 }, (_, index) => index);
    const next = new Array(b.length + 1);

    for (let i = 0; i < a.length; i++) {
        next[0] = i + 1;
        for (let j = 0; j < b.length; j++) {
            const cost = a[i] === b[j] ? 0 : 1;
            next[j + 1] = Math.min(
                next[j] + 1,
                prev[j + 1] + 1,
                prev[j] + cost
            );
        }
        for (let j = 0; j < prev.length; j++) prev[j] = next[j];
    }

    return prev[b.length];
}

function defaultPhraseDistance(phrase) {
    if (phrase.length <= 4) return 1;
    if (phrase.length <= 10) return 2;
    return 3;
}

function hasApproxPhrase(message, phrase, options = {}) {
    const source = compactMessage(message);
    const target = compactMessage(phrase);
    if (!source || !target) return false;
    if (source.includes(target)) return true;

    const maxDistance = options.maxDistance ?? defaultPhraseDistance(target);
    const minLength = Math.max(1, target.length - maxDistance);
    const maxLength = Math.min(source.length, target.length + maxDistance);

    for (let length = minLength; length <= maxLength; length++) {
        for (let index = 0; index <= source.length - length; index++) {
            const candidate = source.slice(index, index + length);
            if (Math.abs(candidate.length - target.length) > maxDistance) continue;
            if (levenshteinDistance(candidate, target) <= maxDistance) {
                return true;
            }
        }
    }

    return false;
}

function findApproxPhrase(message, phrases, options = {}) {
    return [...phrases]
        .sort((a, b) => b.length - a.length)
        .find((phrase) => hasApproxPhrase(message, phrase, options)) || null;
}

function fuzzyIncludesAny(message, phrases, options = {}) {
    return Boolean(findApproxPhrase(message, phrases, options));
}

function formatUtcDate(date) {
    return date.toISOString().split('T')[0];
}

function addUtcDays(date, amount) {
    const next = new Date(date.getTime());
    next.setUTCDate(next.getUTCDate() + amount);
    return next;
}

function buildUtcDate(year, monthIndex, day) {
    const monthAnchor = new Date(Date.UTC(year, monthIndex, 1));
    const expectedYear = monthAnchor.getUTCFullYear();
    const expectedMonth = monthAnchor.getUTCMonth();
    const candidate = new Date(Date.UTC(year, monthIndex, day));

    if (
        candidate.getUTCFullYear() !== expectedYear
        || candidate.getUTCMonth() !== expectedMonth
        || candidate.getUTCDate() !== day
    ) {
        return null;
    }

    return candidate;
}

function normalizeYear(yearValue, fallbackYear) {
    if (yearValue === undefined || yearValue === null || yearValue === '') return null;

    let year = Number(yearValue);
    if (Number.isNaN(year)) return null;

    if (year >= 2400) year -= 543;
    if (year < 100) year += Math.floor(fallbackYear / 100) * 100;

    return year;
}

function getBangkokDateContext() {
    const now = new Date();
    const utc = now.getTime() + (now.getTimezoneOffset() * 60000);
    const bkkNow = new Date(utc + (3600000 * 7));
    const todayStr = bkkNow.toISOString().split('T')[0];
    const [year, month, day] = todayStr.split('-').map(Number);
    const todayDate = new Date(Date.UTC(year, month - 1, day));

    const endOfYearStr = formatUtcDate(new Date(Date.UTC(year, 11, 31)));

    return {
        bkkNow,
        todayDate,
        todayStr,
        endOfYearStr
    };
}

function buildBillSchemaPrompt(memory = {}) {
    const sections = [
        'Queryable data schema:',
        ...BILL_QUERY_SCHEMA
    ];

    if (Array.isArray(memory.knownTags) && memory.knownTags.length > 0) {
        sections.push(`Known tags: ${memory.knownTags.slice(0, 40).join(', ')}`);
    }

    if (Array.isArray(memory.shopNames) && memory.shopNames.length > 0) {
        sections.push(`Known shops: ${memory.shopNames.slice(0, 50).join(', ')}`);
    }

    if (Array.isArray(memory.examples) && memory.examples.length > 0) {
        sections.push(
            `Recent examples:\n${memory.examples
                .slice(0, 12)
                .map((entry) => `- shop: ${entry.shopName || '-'} | tag: ${entry.tag || '-'} | items: ${entry.items || '-'}`)
                .join('\n')}`
        );
    }

    return sections.join('\n');
}

function buildSchemaAwareDefaultIntent(userMessage, knownTags, context) {
    const rawMessage = String(userMessage || '').trim();
    if (!rawMessage) return null;

    const tag = extractKnownTag(rawMessage, knownTags);
    const extractedSearchTerm = !tag ? extractSearchTerm(rawMessage, knownTags) : null;
    const normalizedSearchTerm = String(extractedSearchTerm || rawMessage)
        .replace(/\s+/g, ' ')
        .trim();

    const fallbackIntent = {
        startDate: BILL_HISTORY_START,
        endDate: context.endOfYearStr,
        tag,
        search_term: normalizedSearchTerm || null,
        search_field: detectSearchFieldHint(rawMessage),
        resolved_entity_type: null,
        resolved_entity_value: null,
        filter_type: inferFilterType(normalizeMessage(rawMessage)),
        min_price: null,
        min_price_op: null,
        max_price: null,
        max_price_op: null,
        sort_by_price: null,
        query_type: 'view',
        summary: ''
    };

    return sanitizeIntent(fallbackIntent, rawMessage, knownTags, context, { useHeuristicRecovery: true });
}

function buildDefaultSearchPlanFromIntent(intent) {
    if (!intent) {
        return {
            action: 'none',
            tag: null,
            search_term: null,
            search_fields: [],
            resolved_label: null,
            explanation: '',
            clarification_message: null,
            suggestions: []
        };
    }

    if (intent.tag) {
        return {
            action: 'filter_tag',
            tag: String(intent.tag).trim().toUpperCase(),
            search_term: null,
            search_fields: [],
            resolved_label: String(intent.tag).trim().toUpperCase(),
            explanation: '',
            clarification_message: null,
            suggestions: []
        };
    }

    if (intent.resolved_entity_type === 'tag' && intent.resolved_entity_value) {
        return {
            action: 'filter_tag',
            tag: String(intent.resolved_entity_value).trim().toUpperCase(),
            search_term: null,
            search_fields: [],
            resolved_label: String(intent.resolved_entity_value).trim().toUpperCase(),
            explanation: '',
            clarification_message: null,
            suggestions: []
        };
    }

    if (intent.resolved_entity_type === 'shop' && intent.resolved_entity_value && intent.search_field !== 'item') {
        return {
            action: 'search_shop',
            tag: null,
            search_term: String(intent.resolved_entity_value).trim(),
            search_fields: ['shopName', 'ocrText'],
            resolved_label: String(intent.resolved_entity_value).trim(),
            explanation: '',
            clarification_message: null,
            suggestions: []
        };
    }

    if (!intent.search_term) {
        return {
            action: 'none',
            tag: null,
            search_term: null,
            search_fields: [],
            resolved_label: null,
            explanation: '',
            clarification_message: null,
            suggestions: []
        };
    }

    if (intent.search_field === 'shop') {
        return {
            action: 'search_shop',
            tag: null,
            search_term: intent.search_term,
            search_fields: ['shopName', 'ocrText'],
            resolved_label: intent.search_term,
            explanation: '',
            clarification_message: null,
            suggestions: []
        };
    }

    if (intent.search_field === 'item') {
        return {
            action: 'search_item',
            tag: null,
            search_term: intent.search_term,
            search_fields: ['items', 'ocrText'],
            resolved_label: intent.search_term,
            explanation: '',
            clarification_message: null,
            suggestions: []
        };
    }

    return {
        action: 'search_mixed',
        tag: null,
        search_term: intent.search_term,
        search_fields: ['shopName', 'items', 'ocrText'],
        resolved_label: intent.search_term,
        explanation: '',
        clarification_message: null,
        suggestions: []
    };
}

function sanitizeSearchPlan(plan, intent) {
    const fallbackPlan = buildDefaultSearchPlanFromIntent(intent);
    const allowedActions = new Set(['none', 'filter_tag', 'search_shop', 'search_item', 'search_mixed', 'clarify']);
    const allowedFields = new Set(['shopName', 'items', 'ocrText']);
    const action = allowedActions.has(plan?.action) ? plan.action : fallbackPlan.action;
    const cleanText = (value) => (typeof value === 'string' && value.trim() ? value.trim() : null);
    const searchFields = Array.isArray(plan?.search_fields)
        ? [...new Set(plan.search_fields.filter((field) => allowedFields.has(field)))]
        : fallbackPlan.search_fields;
    const suggestions = Array.isArray(plan?.suggestions)
        ? plan.suggestions
            .map((value) => cleanText(value))
            .filter(Boolean)
            .slice(0, 3)
        : [];

    const sanitized = {
        action,
        tag: cleanText(plan?.tag),
        search_term: cleanText(plan?.search_term),
        search_fields: searchFields,
        resolved_label: cleanText(plan?.resolved_label),
        explanation: cleanText(plan?.explanation) || '',
        clarification_message: cleanText(plan?.clarification_message),
        suggestions
    };

    if (sanitized.action === 'clarify') {
        if (!sanitized.clarification_message) {
            sanitized.clarification_message = suggestions.length > 0
                ? `ขอถามเพิ่มนิดครับ หมายถึง ${suggestions.join(' / ')} ใช่ไหม`
                : 'ขอรายละเอียดเพิ่มอีกนิดครับ เพื่อให้ค้นหาได้ตรงขึ้น';
        }
        sanitized.tag = null;
        sanitized.search_term = null;
        sanitized.search_fields = [];
        sanitized.resolved_label = null;
        return sanitized;
    }

    if (sanitized.action === 'filter_tag') {
        const normalizedTag = sanitized.tag || fallbackPlan.tag;
        if (!normalizedTag) return fallbackPlan;
        return {
            ...sanitized,
            tag: normalizedTag.toUpperCase(),
            search_term: null,
            search_fields: [],
            resolved_label: sanitized.resolved_label || normalizedTag.toUpperCase()
        };
    }

    const effectiveTerm = sanitized.search_term || fallbackPlan.search_term;
    if (!effectiveTerm && action !== 'none') {
        return fallbackPlan;
    }

    if (sanitized.action === 'search_shop') {
        return {
            ...sanitized,
            tag: null,
            search_term: effectiveTerm,
            search_fields: sanitized.search_fields.length > 0 ? sanitized.search_fields : ['shopName', 'ocrText'],
            resolved_label: sanitized.resolved_label || effectiveTerm
        };
    }

    if (sanitized.action === 'search_item') {
        return {
            ...sanitized,
            tag: null,
            search_term: effectiveTerm,
            search_fields: sanitized.search_fields.length > 0 ? sanitized.search_fields : ['items', 'ocrText'],
            resolved_label: sanitized.resolved_label || effectiveTerm
        };
    }

    if (sanitized.action === 'search_mixed') {
        return {
            ...sanitized,
            tag: null,
            search_term: effectiveTerm,
            search_fields: sanitized.search_fields.length > 0 ? sanitized.search_fields : ['shopName', 'items', 'ocrText'],
            resolved_label: sanitized.resolved_label || effectiveTerm
        };
    }

    return action === 'none' ? fallbackPlan : sanitized;
}

async function buildSearchExecutionPlan(userMessage, intent, options = {}) {
    const fallbackPlan = buildDefaultSearchPlanFromIntent(intent);
    if (!intent) return fallbackPlan;

    const hasSearchTarget = Boolean(intent.tag || intent.search_term || intent.resolved_entity_value);
    if (!hasTextAiConfig() || !hasSearchTarget) {
        return fallbackPlan;
    }

    const context = getBangkokDateContext();
    const memory = await getIntentMemory(options.botName);
    const schemaPrompt = buildBillSchemaPrompt(memory);
    const systemPrompt = `You are a strict query planner for a Thai bill-search backend.
Today is ${context.todayStr} (Bangkok time).

${schemaPrompt}

You must choose only one allowed action:
- "none": no text search needed
- "filter_tag": exact category/tag filter
- "search_shop": search merchant/store fields only
- "search_item": search line-item/product fields only
- "search_mixed": search multiple safe text fields when still useful
- "clarify": ask the user a follow-up instead of guessing

Allowed search fields: shopName, items, ocrText

Rules:
- Never output raw MongoDB.
- Prefer "filter_tag" when the target clearly maps to a known tag.
- Prefer "search_shop" for store names.
- Prefer "search_item" for products or line items.
- Use "search_mixed" only when ambiguity remains but broad text search is still safe.
- Use "clarify" when confidence is too low and a wrong search would likely mislead the user.
- Keep explanation and clarification_message short Thai.

Return JSON only:
{
  "action":"none|filter_tag|search_shop|search_item|search_mixed|clarify",
  "tag":"string|null",
  "search_term":"string|null",
  "search_fields":["shopName|items|ocrText"],
  "resolved_label":"string|null",
  "explanation":"short thai string",
  "clarification_message":"short thai string|null",
  "suggestions":["string"]
}`;

    const userPrompt = JSON.stringify({
        userMessage,
        intent: {
            startDate: intent.startDate,
            endDate: intent.endDate,
            tag: intent.tag || null,
            search_term: intent.search_term || null,
            search_field: intent.search_field || null,
            resolved_entity_type: intent.resolved_entity_type || null,
            resolved_entity_value: intent.resolved_entity_value || null,
            filter_type: intent.filter_type || 'timestamp',
            query_type: intent.query_type || 'view'
        }
    });

    try {
        const content = await requestTextAi([
            { role: 'system', content: systemPrompt },
            { role: 'user', content: userPrompt }
        ], { responseFormat: { type: 'json_object' }, temperature: 0.1 });

        return sanitizeSearchPlan(JSON.parse(content), intent);
    } catch (error) {
        logger.warn('[AI] Search planner failed: %s', error.message);
        return fallbackPlan;
    }
}

// Tiny fallback only when LLM is unavailable; normal flow should rely on LLM output.
function detectSearchFieldHint(userMessage) {
    const msg = (userMessage || '').toLowerCase();
    // Explicit item-search phrases: "มีรายการ", "รายการสินค้า", "สินค้า X", "ที่มี X"
    if (/มีรายการ|รายการสินค้า|รายการ\s+\S|ที่มีสินค้า|ซื้อสินค้า/.test(msg)) return 'item';
    // Explicit shop phrases: "ร้าน X", "จากร้าน", "ของร้าน"
    if (/จากร้าน|ของร้าน|ร้าน\s+\S/.test(msg)) return 'shop';
    return null;
}

function inferFilterType(normalizedMessage) {
    const createdAtHints = ['วันที่บันทึก', 'วันบันทึก', 'บันทึกวันที่', 'ที่บันทึก', 'บันทึกไว้', 'บันทึกเมื่อ', 'ตอนบันทึก', 'รายการที่บันทึก', 'รายการบันทึก', 'บิลที่บันทึก', 'บิลบันทึก', 'ถูกบันทึก'];

    const hasCreatedAtHint = createdAtHints.some((phrase) => {
        if (normalizedMessage.includes(phrase)) return true;
        return hasApproxPhrase(normalizedMessage, phrase, { maxDistance: 1 });
    });

    return hasCreatedAtHint ? 'createdAt' : 'timestamp';
}

function extractKnownTag(userMessage, knownTags) {
    const upperMessage = (userMessage || '').toUpperCase();
    const directTag = [...knownTags]
        .sort((a, b) => b.length - a.length)
        .find((tag) => upperMessage.includes(tag.toUpperCase())) || null;

    if (directTag) return directTag;

    const normalizedMessage = normalizeMessage(userMessage);
    for (const [canonicalTag, aliases] of Object.entries(TAG_ALIASES)) {
        if (!knownTags.some((tag) => tag.toUpperCase() === canonicalTag)) continue;
        if (aliases.some((alias) => hasApproxPhrase(normalizedMessage, alias, { maxDistance: 1 }))) {
            return canonicalTag;
        }
    }

    const latinTokens = normalizedMessage.match(/[a-z0-9]+/g) || [];
    const tagCandidates = [
        ...knownTags,
        ...Object.keys(TAG_ALIASES)
    ];
    for (const token of latinTokens) {
        const match = tagCandidates.find((candidate) => (
            levenshteinDistance(token.toUpperCase(), candidate.toUpperCase()) <= 1
        ));
        if (match) return match.toUpperCase();
    }

    return null;
}

function extractSearchTerm(userMessage, knownTags) {
    if (!userMessage) return null;

    let candidate = normalizeMessage(userMessage);
    const removablePhrases = [
        'ขอดูบิล', 'ดูบิล', 'ขอบิล', 'บิล', 'รายการ', 'สรุปยอด', 'สรุป', 'ยอด',
        'ขอ', 'ดู', 'แสดง', 'ค้นหา', 'ของ', 'ที่บันทึก', 'วันที่บันทึก', 'ตามวันที่บันทึก',
        'ตามวันที่ในบิล', 'วันที่ในบิล', 'ตามวันที่ใบเสร็จ', 'ตามวันที่ในใบเสร็จ', 'วันที่ใบเสร็จ', 'วันที่ในใบเสร็จ', 'ในใบเสร็จ', 'ใบเสร็จ', 'ทั้งหมด', 'ให้หน่อย', 'หน่อย', 'ครับ', 'ค่ะ', 'คับ'
    ];

    removablePhrases
        .sort((a, b) => b.length - a.length)
        .forEach((phrase) => {
            candidate = candidate.replace(new RegExp(escapeRegex(phrase), 'g'), ' ');
        });

    const temporalPhrases = [
        ...TEMPORAL_HINTS,
        ...THAI_MONTH_LOOKUP.keys()
    ];
    temporalPhrases
        .sort((a, b) => b.length - a.length)
        .forEach((phrase) => {
            candidate = candidate.replace(new RegExp(escapeRegex(phrase), 'g'), ' ');
        });

    candidate = candidate
        .replace(/\d{1,2}[/-]\d{1,2}(?:[/-]\d{2,4})?/g, ' ')  // DD/MM/YYYY patterns
        .replace(/\d{1,2}[/-]\d{2,4}/g, ' ')                    // DD/YYYY or MM/YYYY
        .replace(/\d+\s*วัน(?:ที่)?แล้ว/g, ' ')
        .replace(/[^\p{L}\p{N}\s]/gu, ' ')
        .replace(/\s+/g, ' ')
        .trim();

    // Remove any remaining lone digit tokens (these are date/number fragments, not item names)
    candidate = candidate.split(' ').filter(tok => !/^\d+$/.test(tok)).join(' ').trim();

    if (!candidate || candidate.length < 2) return null;

    const candidateTokens = candidate.split(' ').filter(Boolean);
    if (candidateTokens.length === 0) return null;
    if (candidateTokens.every((token) => SEARCH_FILLER_TERMS.has(token))) return null;
    if (SEARCH_FILLER_TERMS.has(candidate.replace(/\s+/g, ''))) return null;

    if (extractKnownTag(candidate, knownTags)) return null;
    return candidate;
}

function hasTemporalIntent(userMessage) {
    const normalizedMessage = normalizeMessage(userMessage);
    return fuzzyIncludesAny(normalizedMessage, TEMPORAL_HINTS, { maxDistance: 2 })
        || /(\d{1,2}[/-]\d{1,2}(?:[/-]\d{2,4})?|20\d{2}|25\d{2}|\d+\s*วัน(?:ที่)?แล้ว)/.test(normalizedMessage)
        || Boolean(findApproxPhrase(normalizedMessage, THAI_MONTH_LOOKUP.keys(), { maxDistance: 2 }));
}

function isWeakSearchTerm(searchTerm, knownTags) {
    if (!searchTerm) return true;
    const candidate = normalizeMessage(searchTerm);
    if (!candidate || candidate.length < 2) return true;
    const tokens = candidate.split(' ').filter(Boolean);
    if (tokens.length === 0) return true;
    if (tokens.every((token) => SEARCH_FILLER_TERMS.has(token))) return true;
    if (SEARCH_FILLER_TERMS.has(candidate.replace(/\s+/g, ''))) return true;
    if (extractKnownTag(candidate, knownTags)) return true;
    return false;
}

function extractExplicitYearRange(userMessage, todayDate) {
    const normalizedMessage = normalizeMessage(userMessage);
    const yearMatch = normalizedMessage.match(/(?:^|\s)ปี\s*(20\d{2}|25\d{2}|\d{4})(?!\d)/)
        || normalizedMessage.match(/(?:^|\s)(20\d{2}|25\d{2})(?!\d)/);

    if (!yearMatch) return null;

    const ceYear = normalizeYear(yearMatch[1], todayDate.getUTCFullYear());
    if (!ceYear || ceYear < 2000 || ceYear > todayDate.getUTCFullYear() + 5) return null;

    return {
        startDate: formatUtcDate(new Date(Date.UTC(ceYear, 0, 1))),
        endDate: formatUtcDate(new Date(Date.UTC(ceYear, 11, 31)))
    };
}

// Inclusive terms use $lte (≤); exclusive terms use $lt (<)
const PRICE_LT_INCLUSIVE_TERMS = ['ไม่เกิน'];  // ≤ (not exceeding)
const PRICE_LT_EXCLUSIVE_TERMS = PRICE_LT_TERMS.filter(t => !PRICE_LT_INCLUSIVE_TERMS.includes(t)); // < (strictly less)

function extractExactPriceConstraint(userMessage) {
    const normalizedMessage = normalizeMessage(userMessage);
    if (PRICE_COMPARATIVE_GUARD.test(normalizedMessage)) return null;

    const priceMatch = normalizedMessage.match(PRICE_EXACT_REGEX);
    if (!priceMatch) return null;

    const amount = Number(String(priceMatch[1]).replace(/,/g, ''));
    if (!Number.isFinite(amount)) return null;

    // Exact match: both bounds inclusive (≥ X and ≤ X)
    return { min_price: amount, min_price_op: 'gte', max_price: amount, max_price_op: 'lte' };
}

function extractComparativePriceConstraint(userMessage) {
    const normalizedMessage = normalizeMessage(userMessage);
    const ltMatch = normalizedMessage.match(PRICE_LT_REGEX);
    if (ltMatch) {
        const amount = Number(String(ltMatch[1]).replace(/,/g, ''));
        if (Number.isFinite(amount)) {
            // ไม่เกิน = ≤ (inclusive); others like ต่ำกว่า/น้อยกว่า = < (exclusive)
            const isInclusive = PRICE_LT_INCLUSIVE_TERMS.some(t => normalizedMessage.includes(t));
            return { min_price: null, max_price: amount, max_price_op: isInclusive ? 'lte' : 'lt' };
        }
    }
    const gtMatch = normalizedMessage.match(PRICE_GT_REGEX);
    if (gtMatch) {
        const amount = Number(String(gtMatch[1]).replace(/,/g, ''));
        // แพงกว่า/มากกว่า/เกิน/สูงกว่า = > (exclusive)
        if (Number.isFinite(amount)) return { min_price: amount, min_price_op: 'gt', max_price: null };
    }
    return null;
}

function resolveMonthDay(day, monthIndex, yearValue, todayDate) {
    const fallbackYear = todayDate.getUTCFullYear();
    const resolvedYear = normalizeYear(yearValue, fallbackYear) || fallbackYear;
    let candidate = buildUtcDate(resolvedYear, monthIndex, day);

    if (!candidate) return null;
    if (!yearValue && candidate > todayDate) {
        candidate = buildUtcDate(fallbackYear - 1, monthIndex, day);
    }

    return candidate;
}

function resolveImplicitDay(day, todayDate) {
    const currentYear = todayDate.getUTCFullYear();
    const currentMonth = todayDate.getUTCMonth();

    let candidate = buildUtcDate(currentYear, currentMonth, day);
    if (candidate && candidate <= todayDate) return candidate;

    candidate = buildUtcDate(currentYear, currentMonth - 1, day);
    return candidate;
}

function parseSingleDateFragment(fragment, todayDate, options = {}) {
    const { allowDayOnly = true, allowBareDay = false } = options;
    const normalizedFragment = normalizeMessage(fragment);
    const todayStr = formatUtcDate(todayDate);
    const looseDateLabelPattern = '(?:วันที่|วันที|วันทิ)';

    // Handle DD/MMYYYY — Buddhist year concatenated without a separator (e.g. "15/082569")
    const concatBEMatch = normalizedFragment.match(new RegExp(`(?:${looseDateLabelPattern}\\s*)?(\\d{1,2})[\\/\\-](\\d{2})(\\d{4})\\b`));
    if (concatBEMatch) {
        const day = Number(concatBEMatch[1]);
        const monthIndex = Number(concatBEMatch[2]) - 1;
        const candidate = resolveMonthDay(day, monthIndex, concatBEMatch[3], todayDate);
        if (candidate) return formatUtcDate(candidate);
    }

    // Handle "วันที่ D M" — space-separated numeric day and month (e.g. "วันที่ 18 5")
    const spaceDayMonthMatch = normalizedFragment.match(new RegExp(`${looseDateLabelPattern}\\s*(\\d{1,2})\\s+(\\d{1,2})(?:\\s+(\\d{2,4}))?`));
    if (spaceDayMonthMatch) {
        const day = Number(spaceDayMonthMatch[1]);
        const monthIndex = Number(spaceDayMonthMatch[2]) - 1;
        if (monthIndex >= 0 && monthIndex <= 11) {
            const candidate = resolveMonthDay(day, monthIndex, spaceDayMonthMatch[3], todayDate);
            if (candidate) return formatUtcDate(candidate);
        }
    }

    const numericDateMatch = normalizedFragment.match(new RegExp(`(?:${looseDateLabelPattern}\\s*)?(\\d{1,2})[\\/-](\\d{1,2})(?:[\\/-](\\d{2,4}))?`));
    if (numericDateMatch) {
        const day = Number(numericDateMatch[1]);
        const monthIndex = Number(numericDateMatch[2]) - 1;
        const candidate = resolveMonthDay(day, monthIndex, numericDateMatch[3], todayDate);

        if (candidate) {
            return formatUtcDate(candidate);
        }
    }

    const thaiMonthMatch = normalizedFragment.match(new RegExp(`(?:${looseDateLabelPattern}\\s*)?(\\d{1,2})\\s*(${THAI_MONTH_PATTERN})(?:\\s*(\\d{2,4}))?`, 'i'));
    if (thaiMonthMatch) {
        const day = Number(thaiMonthMatch[1]);
        const monthIndex = THAI_MONTH_LOOKUP.get(thaiMonthMatch[2].toLowerCase());
        const candidate = resolveMonthDay(day, monthIndex, thaiMonthMatch[3], todayDate);

        if (candidate) {
            return formatUtcDate(candidate);
        }
    }

    const looseThaiMonthMatch = normalizedFragment.match(/(?:วันที่\s*)?(\d{1,2})\s*([^\d\s]{2,12})(?:\s*(\d{2,4}))?/);
    if (looseThaiMonthMatch) {
        const monthAlias = findApproxPhrase(looseThaiMonthMatch[2], THAI_MONTH_LOOKUP.keys(), { maxDistance: 2 });
        if (monthAlias) {
            const day = Number(looseThaiMonthMatch[1]);
            const monthIndex = THAI_MONTH_LOOKUP.get(monthAlias);
            const candidate = resolveMonthDay(day, monthIndex, looseThaiMonthMatch[3], todayDate);
            if (candidate) {
                return formatUtcDate(candidate);
            }
        }
    }

    if (allowBareDay) {
        const bareDayMatch = normalizedFragment.match(/^(\d{1,2})$/);
        if (bareDayMatch) {
            const candidate = resolveImplicitDay(Number(bareDayMatch[1]), todayDate);
            if (candidate) {
                return formatUtcDate(candidate);
            }
        }
    }

    if (allowDayOnly) {
        const dayOnlyMatch = normalizedFragment.match(new RegExp(`(?:ใน${looseDateLabelPattern}|${looseDateLabelPattern})\\s*(\\d{1,2})(?!\\d)`));
        if (dayOnlyMatch) {
            const candidate = resolveImplicitDay(Number(dayOnlyMatch[1]), todayDate);
            if (candidate) {
                return formatUtcDate(candidate);
            }
        }
    }

    if (fuzzyIncludesAny(normalizedFragment, TODAY_PHRASES)) {
        return todayStr;
    }

    if (fuzzyIncludesAny(normalizedFragment, YESTERDAY_PHRASES)) {
        const yesterday = addUtcDays(todayDate, -1);
        return formatUtcDate(yesterday);
    }

    const daysAgoMatch = normalizedFragment.match(/(\d+)\s*วัน(?:ที่)?แล้ว/);
    if (daysAgoMatch) {
        const candidate = addUtcDays(todayDate, -Number(daysAgoMatch[1]));
        return formatUtcDate(candidate);
    }

    return null;
}

function createDateRange(startDate, endDate) {
    if (startDate <= endDate) return { startDate, endDate };
    return { startDate: endDate, endDate: startDate };
}

function inferDateRange(normalizedMessage, todayDate) {
    const todayStr = formatUtcDate(todayDate);
    const endOfYearStr = formatUtcDate(new Date(Date.UTC(todayDate.getUTCFullYear(), 11, 31)));

    // "All bills" queries — span full history to end-of-year so future-dated bills are included
    if (fuzzyIncludesAny(normalizedMessage, ['ทั้งหมด', 'ทุกใบ', 'ทุกรายการ'], { maxDistance: 1 })) {
        return { startDate: BILL_HISTORY_START, endDate: endOfYearStr };
    }
    const explicitRangeMatch = normalizedMessage.match(/(?:ตั้งแต่|ระหว่าง)\s*(.+?)\s*(?:ถึง|จนถึง)\s*(.+)/);
    if (explicitRangeMatch) {
        const startDate = parseSingleDateFragment(explicitRangeMatch[1], todayDate, { allowBareDay: true });
        const endDate = parseSingleDateFragment(explicitRangeMatch[2], todayDate, { allowBareDay: true });
        if (startDate && endDate) {
            return createDateRange(startDate, endDate);
        }
    }

    const beforeMatch = normalizedMessage.match(/ก่อน(?:วันที่)?\s*(.+)/);
    if (beforeMatch) {
        const targetDate = parseSingleDateFragment(beforeMatch[1], todayDate, { allowBareDay: true });
        if (targetDate) {
            const endDate = formatUtcDate(addUtcDays(new Date(`${targetDate}T00:00:00.000Z`), -1));
            return createDateRange(BILL_HISTORY_START, endDate);
        }
    }

    const afterMatch = normalizedMessage.match(/หลัง(?:วันที่)?\s*(.+)/);
    if (afterMatch) {
        const targetDate = parseSingleDateFragment(afterMatch[1], todayDate, { allowBareDay: true });
        if (targetDate) {
            const startDate = formatUtcDate(addUtcDays(new Date(`${targetDate}T00:00:00.000Z`), 1));
            return createDateRange(startDate, todayStr);
        }
    }

    if (fuzzyIncludesAny(normalizedMessage, ['สัปดาห์นี้', 'อาทิตย์นี้'])) {
        const dayOfWeek = todayDate.getUTCDay();
        const daysFromMonday = dayOfWeek === 0 ? 6 : dayOfWeek - 1;
        const startDate = addUtcDays(todayDate, -daysFromMonday);
        return {
            startDate: formatUtcDate(startDate),
            endDate: todayStr
        };
    }

    if (fuzzyIncludesAny(normalizedMessage, ['สัปดาห์ที่แล้ว', 'อาทิตย์ที่แล้ว'])) {
        const dayOfWeek = todayDate.getUTCDay();
        const daysFromMonday = dayOfWeek === 0 ? 6 : dayOfWeek - 1;
        const startOfThisWeek = addUtcDays(todayDate, -daysFromMonday);
        const startOfLastWeek = addUtcDays(startOfThisWeek, -7);
        const endOfLastWeek = addUtcDays(startOfThisWeek, -1);
        return {
            startDate: formatUtcDate(startOfLastWeek),
            endDate: formatUtcDate(endOfLastWeek)
        };
    }

    if (hasApproxPhrase(normalizedMessage, 'เดือนนี้', { maxDistance: 2 })) {
        const lastDay = new Date(Date.UTC(todayDate.getUTCFullYear(), todayDate.getUTCMonth() + 1, 0)).getUTCDate();
        return {
            startDate: formatUtcDate(new Date(Date.UTC(todayDate.getUTCFullYear(), todayDate.getUTCMonth(), 1))),
            endDate: formatUtcDate(new Date(Date.UTC(todayDate.getUTCFullYear(), todayDate.getUTCMonth(), lastDay)))
        };
    }

    if (hasApproxPhrase(normalizedMessage, 'เดือนที่แล้ว', { maxDistance: 2 })) {
        const startDate = new Date(Date.UTC(todayDate.getUTCFullYear(), todayDate.getUTCMonth() - 1, 1));
        const endDate = new Date(Date.UTC(todayDate.getUTCFullYear(), todayDate.getUTCMonth(), 0));
        return { startDate: formatUtcDate(startDate), endDate: formatUtcDate(endDate) };
    }

    if (fuzzyIncludesAny(normalizedMessage, ['รายปี', 'ปีนี้'], { maxDistance: 1 })) {
        return {
            startDate: formatUtcDate(new Date(Date.UTC(todayDate.getUTCFullYear(), 0, 1))),
            endDate: formatUtcDate(new Date(Date.UTC(todayDate.getUTCFullYear(), 11, 31)))
        };
    }

    if (hasApproxPhrase(normalizedMessage, 'ปีที่แล้ว', { maxDistance: 1 })) {
        const lastYear = todayDate.getUTCFullYear() - 1;
        return {
            startDate: formatUtcDate(new Date(Date.UTC(lastYear, 0, 1))),
            endDate: formatUtcDate(new Date(Date.UTC(lastYear, 11, 31)))
        };
    }

    // Try to parse the whole message as a single date (e.g. "18/5/2569", "3 พฤษภา")
    const singleDate = parseSingleDateFragment(normalizedMessage, todayDate, { allowBareDay: false });

    // Year-only query: e.g. "2026" (CE) or "2569" (BE) — convert BE→CE via normalizeYear
    const yearOnlyMatch = normalizedMessage.match(/\b(20\d{2}|25\d{2}|\d{4})\b/);
    if (yearOnlyMatch) {
        const ceYear = normalizeYear(yearOnlyMatch[1], todayDate.getUTCFullYear());
        if (ceYear && ceYear >= 2000 && ceYear <= todayDate.getUTCFullYear() + 5) {
            return {
                startDate: formatUtcDate(new Date(Date.UTC(ceYear, 0, 1))),
                endDate: formatUtcDate(new Date(Date.UTC(ceYear, 11, 31)))
            };
        }
    }
    if (singleDate) {
        return { startDate: singleDate, endDate: singleDate };
    }

    const bareMonthAlias = findApproxPhrase(normalizedMessage, THAI_MONTH_LOOKUP.keys(), { maxDistance: 2 });
    if (bareMonthAlias) {
        const monthIndex = THAI_MONTH_LOOKUP.get(bareMonthAlias);
        let year = todayDate.getUTCFullYear();
        
        const yearMatch = normalizedMessage.match(/\b(20\d{2}|25\d{2}|\d{2})\b/);
        if (yearMatch) {
            year = normalizeYear(yearMatch[1], year) || year;
        } else if (monthIndex > todayDate.getUTCMonth()) {
            year--;
        }

        const startDate = new Date(Date.UTC(year, monthIndex, 1));
        const endDate = new Date(Date.UTC(year, monthIndex + 1, 0));

        return {
            startDate: formatUtcDate(startDate),
            endDate: formatUtcDate(endDate)
        };
    }

    return null;
}

function buildIntentSummary(userMessage, intent, todayStr) {
    const isSummary = /ยอด|สรุป/.test(userMessage);
    const scope = intent.filter_type === 'createdAt' ? 'ตามวันที่บันทึก' : 'ตามวันที่ในบิล';
    const verb = isSummary ? 'สรุป' : 'ดูบิล';
    const parts = [verb];
    if (intent.tag) parts.push(`หมวด ${intent.tag}`);

    let rangeLabel = `ช่วง ${intent.startDate} ถึง ${intent.endDate}`;
    if (intent.startDate === intent.endDate) {
        rangeLabel = `วันที่ ${intent.startDate}`;
    } else if (intent.startDate === BILL_HISTORY_START && intent.endDate >= todayStr) {
        rangeLabel = 'ทั้งหมด';
    }

    parts.push(scope, rangeLabel);
    return parts.join(' ');
}

function inferQueryType(userMessage) {
    const normalizedMessage = normalizeMessage(userMessage);
    if (/(แพงที่สุด|ถูกที่สุด)/.test(normalizedMessage)) return 'sort';
    if (fuzzyIncludesAny(normalizedMessage, SUMMARY_KEYWORDS, { maxDistance: 1 })) return 'summary';
    if (
        fuzzyIncludesAny(normalizedMessage, QUERY_VERBS, { maxDistance: 1 })
        || fuzzyIncludesAny(normalizedMessage, BILL_KEYWORDS, { maxDistance: 1 })
        || hasApproxPhrase(normalizedMessage, 'ขอดูบิล', { maxDistance: 2 })
        || hasApproxPhrase(normalizedMessage, 'ดูบิล', { maxDistance: 1 })
        || normalizedMessage.includes('ทั้งหมด')
        || normalizedMessage.includes('ประวัติ')
    ) {
        return 'view';
    }
    return null;
}

function buildDefaultDateRange(queryType, context, normalizedMessage = '') {
    if (queryType === 'view') {
        return { startDate: BILL_HISTORY_START, endDate: context.endOfYearStr };
    }

    if (queryType === 'summary' || queryType === 'sort') {
        if (fuzzyIncludesAny(normalizedMessage, ['ทั้งหมด', 'ทุกใบ', 'ทุกรายการ'], { maxDistance: 1 })) {
            return { startDate: BILL_HISTORY_START, endDate: context.endOfYearStr };
        }
        return { startDate: context.todayStr, endDate: context.todayStr };
    }

    return { startDate: context.todayStr, endDate: context.todayStr };
}

function buildFallbackIntent(userMessage, knownTags, context) {
    const normalizedMessage = normalizeMessage(userMessage);
    const filterType = inferFilterType(normalizedMessage);
    const queryType = inferQueryType(userMessage);
    const tag = extractKnownTag(userMessage, knownTags);
    const searchTerm = !tag ? extractSearchTerm(userMessage, knownTags) : null;
    const dateRange = inferDateRange(normalizedMessage, context.todayDate);
    const hasTemporalHint = fuzzyIncludesAny(normalizedMessage, TEMPORAL_HINTS, { maxDistance: 2 })
        || /(\d{1,2}[/-]\d{1,2}(?:[/-]\d{2,4})?|\d+)/.test(normalizedMessage)
        || findApproxPhrase(normalizedMessage, THAI_MONTH_LOOKUP.keys(), { maxDistance: 2 });

    if (!queryType && !(filterType === 'createdAt' && Boolean(dateRange)) && !tag && !searchTerm) {
        return null;
    }

    const defaultRange = buildDefaultDateRange(queryType || 'view', context, normalizedMessage);

    const intent = {
        startDate: defaultRange.startDate,
        endDate: defaultRange.endDate,
        tag,
        search_term: searchTerm,
        search_field: detectSearchFieldHint(userMessage),
        filter_type: filterType,
        min_price: null,
        max_price: null,
        sort_by_price: null,
        query_type: queryType || (filterType === 'createdAt' ? 'view' : null),
        summary: ''
    };

    if (dateRange) {
        intent.startDate = dateRange.startDate;
        intent.endDate = dateRange.endDate;
    } else if (intent.query_type === 'view') {
        if (hasTemporalHint && !normalizedMessage.includes('ทั้งหมด') && !hasApproxPhrase(normalizedMessage, 'ขอดูบิล', { maxDistance: 1 }) && !hasApproxPhrase(normalizedMessage, 'ดูบิล', { maxDistance: 1 })) {
            return null;
        }
    } else if (intent.query_type === 'summary' && hasTemporalHint) {
        return null;
    }

    if (!intent.query_type) return null;

    intent.summary = buildIntentSummary(userMessage, intent, context.todayStr);
    return intent;
}

function sanitizeIntent(intent, userMessage, knownTags, context, options = {}) {
    const useHeuristicRecovery = options.useHeuristicRecovery === true;
    const safeIntent = { ...intent };
    const dateRegex = /^\d{4}-\d{2}-\d{2}$/;
    const validateDate = (dateStr) => {
        if (!dateRegex.test(dateStr)) return false;
        const date = new Date(dateStr);
        return date instanceof Date && !isNaN(date);
    };

    const normalizedMessage = normalizeMessage(userMessage);
    safeIntent.query_type = ['view', 'summary', 'sort'].includes(intent.query_type)
        ? intent.query_type
        : (useHeuristicRecovery ? inferQueryType(userMessage) : null);
    const defaultRange = buildDefaultDateRange(safeIntent.query_type || 'view', context, normalizedMessage);

    const hasExplicitDateMention = /วันท(?:ี่|ี|ิ)\s*\d{1,2}/.test(normalizedMessage);
    const hasTodayPhrase = !hasExplicitDateMention && fuzzyIncludesAny(userMessage, TODAY_PHRASES, { maxDistance: 1 });

    if (!validateDate(safeIntent.startDate) || !validateDate(safeIntent.endDate)) {
        logger.warn('[AI] Invalid date format in intent, applying query defaults');
        safeIntent.startDate = defaultRange.startDate;
        safeIntent.endDate = defaultRange.endDate;
    }

    if (safeIntent.startDate > safeIntent.endDate) {
        logger.warn('[AI] startDate after endDate in intent, swapping values');
        const temp = safeIntent.startDate;
        safeIntent.startDate = safeIntent.endDate;
        safeIntent.endDate = temp;
    }

    if (useHeuristicRecovery && hasTodayPhrase && (safeIntent.startDate !== context.todayStr || safeIntent.endDate !== context.todayStr)) {
        if (!userMessage.includes('ที่แล้ว') && !userMessage.includes('ก่อน')) {
            safeIntent.startDate = context.todayStr;
            safeIntent.endDate = context.todayStr;
        }
    }

    const oneYearAhead = formatUtcDate(new Date(Date.UTC(
        context.todayDate.getUTCFullYear() + 1,
        context.todayDate.getUTCMonth(),
        context.todayDate.getUTCDate()
    )));
    if (safeIntent.endDate > oneYearAhead) {
        logger.warn('[AI] endDate too far in future, clamping');
        safeIntent.endDate = context.todayStr;
    }
    if (safeIntent.startDate > oneYearAhead) {
        safeIntent.startDate = context.todayStr;
    }

    const explicitTag = useHeuristicRecovery ? extractKnownTag(userMessage, knownTags) : null;
    if (typeof safeIntent.tag === 'string' && safeIntent.tag.trim()) {
        safeIntent.tag = safeIntent.tag.trim().toUpperCase();
    } else {
        safeIntent.tag = explicitTag;
    }
    if (!safeIntent.tag) {
        if (!safeIntent.search_term && useHeuristicRecovery) {
            safeIntent.search_term = extractSearchTerm(userMessage, knownTags);
        }
        if (safeIntent.search_term && /^[\d\s/\-]+$/.test(safeIntent.search_term.trim())) {
            safeIntent.search_term = null;
        }
        if (useHeuristicRecovery && isWeakSearchTerm(safeIntent.search_term, knownTags)) {
            safeIntent.search_term = null;
            if (!['shop', 'item'].includes(safeIntent.search_field)) {
                safeIntent.search_field = null;
            }
        }
    } else {
        safeIntent.search_term = null;
    }

    safeIntent.filter_type = ['timestamp', 'createdAt'].includes(intent.filter_type)
        ? intent.filter_type
        : (useHeuristicRecovery ? inferFilterType(normalizeMessage(userMessage)) : 'timestamp');
    safeIntent.resolved_entity_type = ['tag', 'shop'].includes(intent.resolved_entity_type) ? intent.resolved_entity_type : null;
    safeIntent.search_field = ['shop', 'item'].includes(intent.search_field)
        ? intent.search_field
        : (useHeuristicRecovery ? detectSearchFieldHint(userMessage) : null);
    if (!safeIntent.search_field && safeIntent.resolved_entity_type === 'shop') {
        safeIntent.search_field = 'shop';
    }
    safeIntent.resolved_entity_value = typeof intent.resolved_entity_value === 'string' && intent.resolved_entity_value.trim()
        ? intent.resolved_entity_value.trim()
        : null;
    safeIntent.min_price = typeof intent.min_price === 'number' ? intent.min_price : null;
    safeIntent.max_price = typeof intent.max_price === 'number' ? intent.max_price : null;
    safeIntent.min_price_op = ['gt', 'gte'].includes(intent.min_price_op) ? intent.min_price_op : 'gte';
    safeIntent.max_price_op = ['lt', 'lte'].includes(intent.max_price_op) ? intent.max_price_op : 'lte';
    safeIntent.sort_by_price = ['asc', 'desc'].includes(intent.sort_by_price) ? intent.sort_by_price : null;

    const explicitYearRange = extractExplicitYearRange(userMessage, context.todayDate);
    if (explicitYearRange) {
        safeIntent.startDate = explicitYearRange.startDate;
        safeIntent.endDate = explicitYearRange.endDate;
    }

    const exactPriceConstraint = extractExactPriceConstraint(userMessage);
    if (exactPriceConstraint) {
        safeIntent.min_price = exactPriceConstraint.min_price;
        safeIntent.min_price_op = exactPriceConstraint.min_price_op ?? 'gte';
        safeIntent.max_price = exactPriceConstraint.max_price;
        safeIntent.max_price_op = exactPriceConstraint.max_price_op ?? 'lte';
    }

    const comparativePriceConstraint = extractComparativePriceConstraint(userMessage);
    if (comparativePriceConstraint && !exactPriceConstraint) {
        if (comparativePriceConstraint.min_price !== null) {
            safeIntent.min_price = comparativePriceConstraint.min_price;
            safeIntent.min_price_op = comparativePriceConstraint.min_price_op ?? 'gt';
        }
        if (comparativePriceConstraint.max_price !== null) {
            safeIntent.max_price = comparativePriceConstraint.max_price;
            safeIntent.max_price_op = comparativePriceConstraint.max_price_op ?? 'lt';
        }
    }

    // When only a price filter is present with no temporal intent, widen to full history
    const hasPriceConstraint = safeIntent.min_price !== null || safeIntent.max_price !== null || safeIntent.sort_by_price;
    const hasTemporalHintInMsg = hasTemporalIntent(userMessage);
    if (hasPriceConstraint && !hasTemporalHintInMsg && !safeIntent.tag && !safeIntent.search_term) {
        safeIntent.startDate = BILL_HISTORY_START;
        safeIntent.endDate = context.endOfYearStr;
    }

    if (!safeIntent.summary) {
        safeIntent.summary = buildIntentSummary(userMessage, safeIntent, context.todayStr);
    }

    return safeIntent;
}

async function getIntentMemory(botName) {
    const knownTags = await getKnownTags();
    if (!botName) {
        return { knownTags, shopNames: [], examples: [] };
    }

    const [shopNames, examples] = await Promise.all([
        Bill.distinct('shopName', { botName, confirmed: true, shopName: { $nin: [null, ''] } }),
        Bill.find({ botName, confirmed: true, $or: [{ shopName: { $nin: [null, ''] } }, { tag: { $nin: [null, ''] } }] })
            .sort({ createdAt: -1 })
            .limit(30)
            .select({ shopName: 1, tag: 1, items: 1, _id: 0 })
            .lean()
    ]);

    return {
        knownTags,
        shopNames: shopNames.filter(Boolean),
        examples: examples.map((entry) => ({
            shopName: entry.shopName || null,
            tag: entry.tag || null,
            items: entry.items || null
        }))
    };
}

async function resolveSearchTermWithAI(userMessage, intent, memory, context) {
    if (!hasTextAiConfig() || !intent?.search_term) return null;

    const shopList = memory.shopNames.slice(0, 80);
    const tagList = memory.knownTags.slice(0, 40);
    const examples = memory.examples.slice(0, 12);

    const schemaPrompt = buildBillSchemaPrompt(memory);
    const systemPrompt = `You resolve ambiguous Thai bill-search entities.
Today is ${context.todayStr} (Bangkok time).

${schemaPrompt}

Rules:
- Resolve the user's intended entity from their natural phrase.
- Prefer semantic understanding over exact spelling.
- If the user likely means a known tag, return type "tag".
- If the user likely means a known shop/store, return type "shop".
- If the user is searching by product/line item, set search_field to "item".
- If the user is searching by shop/store, set search_field to "shop".
- If confidence is not strong enough, do not guess. Ask for clarification with up to 3 likely suggestions.
- Never fall back to "all bills" when the user clearly named a place/category but the match is unclear.

Return JSON only:
{
    "search_field": "shop|item|null",
  "resolved_entity_type": "tag|shop|null",
  "resolved_entity_value": "string|null",
  "needs_clarification": boolean,
  "suggestions": [{"type":"tag|shop","value":"string"}],
  "reasoning": "short string"
}`;

    const userPrompt = JSON.stringify({
        userMessage,
        searchTerm: intent.search_term,
        currentIntent: {
            startDate: intent.startDate,
            endDate: intent.endDate,
            filter_type: intent.filter_type
        }
    });

    try {
        const content = await requestTextAi([
            { role: 'system', content: systemPrompt },
            { role: 'user', content: userPrompt }
        ], { responseFormat: { type: 'json_object' }, temperature: 0.1 });

        const parsed = JSON.parse(content);
        const searchField = ['shop', 'item'].includes(parsed?.search_field) ? parsed.search_field : null;
        const resolvedType = ['tag', 'shop'].includes(parsed?.resolved_entity_type) ? parsed.resolved_entity_type : null;
        const resolvedValue = typeof parsed?.resolved_entity_value === 'string' && parsed.resolved_entity_value.trim()
            ? parsed.resolved_entity_value.trim()
            : null;
        const suggestions = Array.isArray(parsed?.suggestions)
            ? parsed.suggestions
                .map((item) => ({
                    type: item?.type === 'tag' ? 'tag' : item?.type === 'shop' ? 'shop' : null,
                    value: typeof item?.value === 'string' ? item.value.trim() : ''
                }))
                .filter((item) => item.type && item.value)
                .slice(0, 3)
            : [];

        return {
            search_field: searchField,
            resolved_entity_type: resolvedType,
            resolved_entity_value: resolvedValue,
            needs_clarification: Boolean(parsed?.needs_clarification) || (!resolvedType && suggestions.length > 0),
            suggestions,
            reasoning: typeof parsed?.reasoning === 'string' ? parsed.reasoning.trim() : ''
        };
    } catch (error) {
        logger.warn('[AI] Search-term resolver failed: %s', error.message);
        return null;
    }
}

async function parseUserIntent(userMessage, options = {}) {
    const context = getBangkokDateContext();
    const memory = await getIntentMemory(options.botName);
    const knownTags = memory.knownTags;
    
    let safeIntent = null;

    if (hasTextAiConfig()) {
        const schemaPrompt = buildBillSchemaPrompt(memory);
        
        // Pre-calculated reference dates (Bangkok time, UTC+7)
    const yesterdayStr = formatUtcDate(addUtcDays(context.todayDate, -1));
    const threeDaysAgoStr = formatUtcDate(addUtcDays(context.todayDate, -3));
    const lastMonthStartStr = formatUtcDate(new Date(Date.UTC(context.todayDate.getUTCFullYear(), context.todayDate.getUTCMonth() - 1, 1)));
    const lastMonthEndStr = formatUtcDate(new Date(Date.UTC(context.todayDate.getUTCFullYear(), context.todayDate.getUTCMonth(), 0)));
    const thisMonthStartStr = formatUtcDate(new Date(Date.UTC(context.todayDate.getUTCFullYear(), context.todayDate.getUTCMonth(), 1)));

    const systemPrompt = `Thai accounting AI. Parse financial report requests. Today=${context.todayStr} (UTC+7).

${schemaPrompt}

REF DATES: yesterday=${yesterdayStr}, 3d_ago=${threeDaysAgoStr}, last_mo=${lastMonthStartStr}~${lastMonthEndStr}, this_mo_start=${thisMonthStartStr}

RULES:
1. Use Today=${context.todayStr} for all date math. Output YYYY-MM-DD only.
2. Thai time: วันนี้=${context.todayStr}, เมื่อวาน=${yesterdayStr}, "X วันที่แล้ว"=Today-X, สัปดาห์นี้=Mon–today, สัปดาห์ที่แล้ว=last Mon–Sun, เดือนนี้=${thisMonthStartStr}~end-of-month, เดือนที่แล้ว=${lastMonthStartStr}~${lastMonthEndStr}, ปีนี้=this year Jan1–Dec31, ปีที่แล้ว=last year Jan1–Dec31.
3. tag=null unless user names a specific Known Tag/bank. "ยอดรวมวันนี้"→tag:null. "ยอดSCBวันนี้"→tag:"SCB".
4. filter_type: "timestamp"=bill date (default). "createdAt" ONLY if user says "ที่บันทึก/วันที่บันทึก".
5. Date range defaults:
   - "ดูบิล/ทั้งหมด/ประวัติ/มีกี่บิล" with no date → startDate="${BILL_HISTORY_START}", endDate="${context.endOfYearStr}".
   - "สรุปยอด/ยอดรวม" with no date → today only, UNLESS "ทั้งหมด" is present.
   - Price-only query (has min_price or max_price, no date mentioned) → startDate="${BILL_HISTORY_START}", endDate="${context.endOfYearStr}".
   - NEVER infer date from demonstrative words: "ในนี้","อันนี้","ใบนี้","ตรงนี้" — these are NOT dates.
6. BE↔CE years: Thai users write BE (พ.ศ.) or CE (ค.ศ.). If year ≥ 2400, subtract 543 to get CE. Examples: "ปี2566"→CE2023, "ปี2569"→CE2026, "2026"→CE2026. A year-only query means full year Jan 1–Dec 31 of that CE year. Format: "DD/MMYYYY" where year≥2400 → subtract 543. "วันที่ D M"→day=D, month=M. Numbers after วันที่// are ALWAYS date parts, never search_term.
7. search_term: Proper nouns only (shop/item names). NEVER include: dates, numbers, price words, superlatives (แพงที่สุด/ถูกที่สุด/เยอะที่สุด), ทั้งหมด/ทุกใบ/ล่าสุด, demonstratives (ในนี้/อันนี้/ใบนี้/ตรงนี้). Pure digit strings → null.
8. Price operators — set both value AND operator:
   - "มากกว่าX"/"แพงกว่าX"/"เกินX"/"สูงกว่าX" → min_price=X, min_price_op="gt", max_price=null
   - "น้อยกว่าX"/"ต่ำกว่าX"/"ถูกกว่าX" → max_price=X, max_price_op="lt", min_price=null
   - "ไม่เกินX" → max_price=X, max_price_op="lte", min_price=null
   - Exact: "ยอดรวม Xบาท"/"บิล Xบาท" → min_price=X, min_price_op="gte", max_price=X, max_price_op="lte"
   - "แพงที่สุด" → sort_by_price="desc". "ถูกที่สุด" → sort_by_price="asc"
   - Price values are numbers, NOT search_term.
9. Resolve search: Known Tag match → tag=that tag, search_term=null. Known Shop match → resolved_entity_type="shop", resolved_entity_value=exact name, search_term=null. Otherwise → search_term for fuzzy search.
10. query_type: "view"=ขอดู/ดูบิล/ดูรายการ. "summary"=สรุป/ยอดรวม/วิเคราะห์. "sort"=แพงที่สุด/ถูกที่สุด.
11. search_field: "shop"=ร้าน/จากร้าน/ของร้าน. "item"=มีรายการ/รายการสินค้า/สินค้า/ที่มี. null=ambiguous.

JSON only:
{"startDate":"YYYY-MM-DD","endDate":"YYYY-MM-DD","tag":"str|null","search_term":"str|null","search_field":"shop|item|null","resolved_entity_type":"tag|shop|null","resolved_entity_value":"str|null","filter_type":"timestamp|createdAt","min_price":"num|null","min_price_op":"gt|gte|null","max_price":"num|null","max_price_op":"lt|lte|null","sort_by_price":"asc|desc|null","query_type":"view|summary|sort","summary":"Short Thai summary"}`;

    try {
        const content = await requestTextAi([
            { role: 'system', content: systemPrompt },
            { role: 'user', content: userMessage }
        ], { responseFormat: { type: 'json_object' }, temperature: 0.1 });

        const parsedResponse = JSON.parse(content);

        safeIntent = sanitizeIntent(parsedResponse, userMessage, knownTags, context, { useHeuristicRecovery: false });
        if (
            safeIntent
            && safeIntent.search_term
            && !safeIntent.tag
            && (!safeIntent.resolved_entity_type || !safeIntent.search_field)
        ) {
            const resolvedEntity = await resolveSearchTermWithAI(userMessage, safeIntent, memory, context);
            if (resolvedEntity) {
                if (!safeIntent.search_field && resolvedEntity.search_field) {
                    safeIntent.search_field = resolvedEntity.search_field;
                }
                safeIntent.resolved_entity_type = resolvedEntity.resolved_entity_type;
                safeIntent.resolved_entity_value = resolvedEntity.resolved_entity_value;
                safeIntent.entity_suggestions = resolvedEntity.suggestions || [];
            }
        }
        return safeIntent;
    } catch (err) {
        logger.error(`[AI] Intent parsing failed, falling back to minimal parser: ${err.response?.data?.error?.message || err.message}`);
    }
    }

    const fallbackIntent = buildFallbackIntent(userMessage, knownTags, context);
    if (fallbackIntent) {
        return sanitizeIntent(fallbackIntent, userMessage, knownTags, context, { useHeuristicRecovery: true });
    }

    logger.info('[AI] Falling back to schema-aware broad search for message: %s', userMessage);
    return buildSchemaAwareDefaultIntent(userMessage, knownTags, context);
}

function looksLikeFinancialQuery(text) {
    if (!text) return false;
    const trimmed = text.trim();
    if (!trimmed || trimmed.startsWith('/')) return false;
    // Reject pure emoji-only strings (unhandled menu button clicks that leaked through)
    const stripped = trimmed
        .replace(/[\u{1F000}-\u{1FFFF}\u{2600}-\u{27FF}\u{2B00}-\u{2BFF}\u{1F300}-\u{1F9FF}]/gu, '')
        .replace(/[\uFFFD\uFE00-\uFE0F\u200B-\u200D\uFEFF]/g, '')
        .trim();
    if (!stripped) return false;
    return true;
}

async function generateFinancialInsights(userMessage, bills, breakdown, totalCount, totalAmount) {
    if (!hasTextAiConfig()) return null;

    // Send only essential fields, limit to 30 bills to save tokens
    const mappedBills = bills.slice(0, 30).map(b => ({
        s: b.shopName || '?',
        d: new Date(b.timestamp).toISOString().split('T')[0],
        t: b.tag || '-',
        p: b.totalPrice
    }));

    const systemPrompt = `Thai Financial Analyst. Q: "${userMessage}"
Data: ${totalCount} bills, ${totalAmount}฿ total.
Categories: ${JSON.stringify(breakdown)}
Bills(top30): ${JSON.stringify(mappedBills)}
Answer in Thai. Be concise. Use bold/**/ and emojis. No JSON. Name specific shops/prices when relevant.`;

    try {
        return await requestTextAi([
            { role: 'system', content: systemPrompt },
            { role: 'user', content: userMessage }
        ], { temperature: 0.2, maxTokens: 300 });
    } catch (err) {
        logger.error('[AI] Insight generation failed: %s', err.message);
        return null;
    }
}

module.exports = { parseUserIntent, looksLikeFinancialQuery, generateFinancialInsights, buildSearchExecutionPlan };
