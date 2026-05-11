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

// Configure Retry
axiosRetry(axios, { 
    retries: 3, 
    retryDelay: axiosRetry.exponentialDelay,
    retryCondition: (error) => axiosRetry.isNetworkOrIdempotentRequestError(error) || error.code === 'ECONNABORTED'
});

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

    return {
        bkkNow,
        todayDate,
        todayStr
    };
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
        .replace(/\d{1,2}[/-]\d{1,2}(?:[/-]\d{2,4})?/g, ' ')
        .replace(/\d+\s*วัน(?:ที่)?แล้ว/g, ' ')
        .replace(/[^\p{L}\p{N}\s]/gu, ' ')
        .replace(/\s+/g, ' ')
        .trim();

    if (!candidate || candidate.length < 2) return null;

    if (extractKnownTag(candidate, knownTags)) return null;
    return candidate;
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
        return {
            startDate: formatUtcDate(new Date(Date.UTC(todayDate.getUTCFullYear(), todayDate.getUTCMonth(), 1))),
            endDate: todayStr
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
            endDate: todayStr
        };
    }

    if (hasApproxPhrase(normalizedMessage, 'ปีที่แล้ว', { maxDistance: 1 })) {
        const lastYear = todayDate.getUTCFullYear() - 1;
        return {
            startDate: formatUtcDate(new Date(Date.UTC(lastYear, 0, 1))),
            endDate: formatUtcDate(new Date(Date.UTC(lastYear, 11, 31)))
        };
    }

    const singleDate = parseSingleDateFragment(normalizedMessage, todayDate);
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
    } else if (intent.startDate === BILL_HISTORY_START && intent.endDate === todayStr) {
        rangeLabel = 'ทั้งหมด';
    }

    parts.push(scope, rangeLabel);
    return parts.join(' ');
}

function buildDeterministicIntent(userMessage, knownTags, context) {
    const normalizedMessage = normalizeMessage(userMessage);
    const filterType = inferFilterType(normalizedMessage);
    const tag = extractKnownTag(userMessage, knownTags);
    const searchTerm = !tag ? extractSearchTerm(userMessage, knownTags) : null;
    const dateRange = inferDateRange(normalizedMessage, context.todayDate);
    const isSummaryQuery = fuzzyIncludesAny(normalizedMessage, SUMMARY_KEYWORDS, { maxDistance: 1 });
    const hasBillWord = fuzzyIncludesAny(normalizedMessage, BILL_KEYWORDS, { maxDistance: 1 });
    const hasQueryVerb = fuzzyIncludesAny(normalizedMessage, QUERY_VERBS, { maxDistance: 1 });
    const hasTemporalHint = fuzzyIncludesAny(normalizedMessage, TEMPORAL_HINTS, { maxDistance: 2 })
        || /(\d{1,2}[/-]\d{1,2}(?:[/-]\d{2,4})?|\d+)/.test(normalizedMessage)
        || findApproxPhrase(normalizedMessage, THAI_MONTH_LOOKUP.keys(), { maxDistance: 2 });
    const isViewQuery = (hasQueryVerb && (hasBillWord || !isSummaryQuery))
        || (hasBillWord && Boolean(dateRange))
        || hasApproxPhrase(normalizedMessage, 'ขอดูบิล', { maxDistance: 2 })
        || hasApproxPhrase(normalizedMessage, 'ดูบิล', { maxDistance: 1 })
        || normalizedMessage.includes('ทั้งหมด')
        || normalizedMessage.includes('ประวัติ');

    if (!isSummaryQuery && !isViewQuery && !(filterType === 'createdAt' && Boolean(dateRange))) {
        return null;
    }

    const intent = {
        startDate: context.todayStr,
        endDate: context.todayStr,
        tag,
        search_term: searchTerm,
        filter_type: filterType,
        min_price: null,
        max_price: null,
        sort_by_price: null,
        summary: ''
    };

    if (dateRange) {
        intent.startDate = dateRange.startDate;
        intent.endDate = dateRange.endDate;
    } else if (isViewQuery) {
        // If they specify a date-like hint (like 'วันที่') but our parser failed to get a range, 
        // we shouldn't default to "ALL history" as it's probably a specific date they want.
        if (hasTemporalHint && !normalizedMessage.includes('ทั้งหมด') && !hasApproxPhrase(normalizedMessage, 'ขอดูบิล', { maxDistance: 1 }) && !hasApproxPhrase(normalizedMessage, 'ดูบิล', { maxDistance: 1 })) {
            return null;
        }
        intent.startDate = BILL_HISTORY_START;
        intent.endDate = context.todayStr;
    } else if (isSummaryQuery && hasTemporalHint) {
        return null;
    }

    intent.summary = buildIntentSummary(userMessage, intent, context.todayStr);
    return intent;
}

function sanitizeIntent(intent, userMessage, knownTags, context) {
    const safeIntent = { ...intent };
    const dateRegex = /^\d{4}-\d{2}-\d{2}$/;
    const validateDate = (dateStr) => {
        if (!dateRegex.test(dateStr)) return false;
        const date = new Date(dateStr);
        return date instanceof Date && !isNaN(date);
    };

    if (!validateDate(safeIntent.startDate) || !validateDate(safeIntent.endDate)) {
        logger.warn('[AI] Invalid date format in intent, falling back to today');
        safeIntent.startDate = context.todayStr;
        safeIntent.endDate = context.todayStr;
    }

    if (safeIntent.startDate > safeIntent.endDate) {
        logger.warn('[AI] startDate after endDate in intent, swapping values');
        const temp = safeIntent.startDate;
        safeIntent.startDate = safeIntent.endDate;
        safeIntent.endDate = temp;
    }

    const normalizedMessage = normalizeMessage(userMessage);
    const hasExplicitDateMention = /วันท(?:ี่|ี|ิ)\s*\d{1,2}/.test(normalizedMessage);
    const hasTodayPhrase = !hasExplicitDateMention && fuzzyIncludesAny(userMessage, TODAY_PHRASES, { maxDistance: 1 });
    if (hasTodayPhrase && (safeIntent.startDate !== context.todayStr || safeIntent.endDate !== context.todayStr)) {
        if (!userMessage.includes('ที่แล้ว') && !userMessage.includes('ก่อน')) {
            safeIntent.startDate = context.todayStr;
            safeIntent.endDate = context.todayStr;
        }
    }

    if (safeIntent.endDate > context.todayStr) {
        logger.warn('[AI] endDate in future, clamping to today');
        safeIntent.endDate = context.todayStr;
    }
    if (safeIntent.startDate > context.todayStr) {
        safeIntent.startDate = context.todayStr;
    }

    const explicitTag = extractKnownTag(userMessage, knownTags);
    if (typeof safeIntent.tag === 'string' && safeIntent.tag.trim()) {
        safeIntent.tag = safeIntent.tag.trim().toUpperCase();
    } else {
        safeIntent.tag = explicitTag;
    }
    if (!safeIntent.tag) {
        if (!safeIntent.search_term) {
            safeIntent.search_term = extractSearchTerm(userMessage, knownTags);
        }
    } else {
        safeIntent.search_term = null;
    }

    safeIntent.filter_type = inferFilterType(normalizeMessage(userMessage));
    safeIntent.min_price = typeof intent.min_price === 'number' ? intent.min_price : null;
    safeIntent.max_price = typeof intent.max_price === 'number' ? intent.max_price : null;
    safeIntent.sort_by_price = ['asc', 'desc'].includes(intent.sort_by_price) ? intent.sort_by_price : null;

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
    if (!config.groqApiKey || !intent?.search_term) return null;

    const shopList = memory.shopNames.slice(0, 80);
    const tagList = memory.knownTags.slice(0, 40);
    const examples = memory.examples.slice(0, 12);

    const systemPrompt = `You resolve ambiguous Thai bill-search entities.
Today is ${context.todayStr} (Bangkok time).

Known tags:
${tagList.length > 0 ? tagList.join(', ') : 'none'}

Known shop names:
${shopList.length > 0 ? shopList.join('\n') : 'none'}

Recent examples:
${examples.length > 0 ? examples.map((entry) => `- shop: ${entry.shopName || '-'} | tag: ${entry.tag || '-'} | items: ${entry.items || '-'}`).join('\n') : 'none'}

Rules:
- Resolve the user's intended entity from their natural phrase.
- Prefer semantic understanding over exact spelling.
- If the user likely means a known tag, return type "tag".
- If the user likely means a known shop/store, return type "shop".
- If confidence is not strong enough, do not guess. Ask for clarification with up to 3 likely suggestions.
- Never fall back to "all bills" when the user clearly named a place/category but the match is unclear.

Return JSON only:
{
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
        const response = await axios.post(
            'https://api.groq.com/openai/v1/chat/completions',
            {
                model: 'llama-3.3-70b-versatile',
                messages: [
                    { role: 'system', content: systemPrompt },
                    { role: 'user', content: userPrompt }
                ],
                temperature: 0.1,
                response_format: { type: 'json_object' }
            },
            {
                timeout: AI_TIMEOUT_MS,
                headers: { 'Authorization': `Bearer ${config.groqApiKey}`, 'Content-Type': 'application/json' }
            }
        );

        const parsed = JSON.parse(response.data.choices[0].message.content);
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
    const deterministicIntent = buildDeterministicIntent(userMessage, knownTags, context);
    
    let safeIntent = null;

    if (config.groqApiKey) {
        const tagContext = knownTags.length > 0 ? `Known Tags: ${knownTags.join(', ')}.` : "";
        const shopContext = memory.shopNames.length > 0 ? `Known Shops: ${memory.shopNames.slice(0, 50).join(', ')}.` : "";
        
        // Pre-calculated reference dates (Bangkok time, UTC+7)
    const yesterdayStr = formatUtcDate(addUtcDays(context.todayDate, -1));
    const threeDaysAgoStr = formatUtcDate(addUtcDays(context.todayDate, -3));
    const lastMonthStartStr = formatUtcDate(new Date(Date.UTC(context.todayDate.getUTCFullYear(), context.todayDate.getUTCMonth() - 1, 1)));
    const lastMonthEndStr = formatUtcDate(new Date(Date.UTC(context.todayDate.getUTCFullYear(), context.todayDate.getUTCMonth(), 0)));
    const thisMonthStartStr = formatUtcDate(new Date(Date.UTC(context.todayDate.getUTCFullYear(), context.todayDate.getUTCMonth(), 1)));

    const systemPrompt = `Thai accounting AI. Parse financial report requests. Today=${context.todayStr} (UTC+7). ${tagContext} ${shopContext}

REF DATES: yesterday=${yesterdayStr}, 3d_ago=${threeDaysAgoStr}, last_mo=${lastMonthStartStr}~${lastMonthEndStr}, this_mo_start=${thisMonthStartStr}

RULES:
1. Use Today=${context.todayStr} for all date math. Output YYYY-MM-DD only.
2. Thai time: วันนี้=${context.todayStr}, เมื่อวาน=${yesterdayStr}, "X วันที่แล้ว"=Today-X, สัปดาห์ที่แล้ว=Today-7, เดือนที่แล้ว=prev month.
3. tag=null unless user names a specific Known Tag/bank. "ยอดรวมวันนี้"→tag:null. "ยอดSCBวันนี้"→tag:"SCB".
4. filter_type: "timestamp"=bill date. "createdAt" ONLY if user says "ที่บันทึก/วันที่บันทึก".
5. No date specified + "ดูบิล/ทั้งหมด/ประวัติ/มีกี่บิล"→startDate="${BILL_HISTORY_START}",endDate="${context.todayStr}". "สรุปยอด" no date→today only (unless "ทั้งหมด").
6. "วันที่30เมษา"→2026-04-30. "วันที่2"→most recent day 2. 
7. search_term: Extract ONLY proper nouns (shop/item names). NEVER put สูงสุด/เยอะที่สุด/แพงที่สุด/ถูกที่สุด/ทั้งหมด/ทุกใบ/ล่าสุด in search_term. Typos→null.
8. Price: "แพงกว่าX"→min_price=X. "น้อยกว่าX"→max_price=X. "แพงที่สุด"→sort_by_price:"desc". "ถูกที่สุด"→sort_by_price:"asc". These are NOT search_term.
9. Resolve search: If matches Known Tag→set tag directly, search_term=null. If matches Known Shop→resolved_entity_type:"shop", resolved_entity_value=exact name, search_term=null. Otherwise→search_term for fuzzy.
10. query_type: "view"=ขอดู/ดูบิล. "summary"=สรุป/ยอดรวม/วิเคราะห์. "sort"=แพงที่สุด/ถูกที่สุด.

JSON only:
{"startDate":"YYYY-MM-DD","endDate":"YYYY-MM-DD","tag":"str|null","search_term":"str|null","resolved_entity_type":"tag|shop|null","resolved_entity_value":"str|null","filter_type":"timestamp|createdAt","min_price":"num|null","max_price":"num|null","sort_by_price":"asc|desc|null","query_type":"view|summary|sort","summary":"Short Thai summary"}`;

    try {
        const response = await axios.post(
            'https://api.groq.com/openai/v1/chat/completions',
            {
                model: 'llama-3.3-70b-versatile',
                messages: [
                    { role: 'system', content: systemPrompt },
                    { role: 'user', content: userMessage }
                ],
                temperature: 0.1,
                response_format: { type: "json_object" }
            },
            {
                timeout: AI_TIMEOUT_MS,
                headers: { 'Authorization': `Bearer ${config.groqApiKey}`, 'Content-Type': 'application/json' },
            }
        );

        const parsedResponse = JSON.parse(response.data.choices[0].message.content);

        safeIntent = sanitizeIntent(parsedResponse, userMessage, knownTags, context);
        // Search term resolution is now done inside the intent prompt (no separate API call)
        return safeIntent;
    } catch (err) {
        logger.error(`[AI] Intent parsing failed, falling back to deterministic: ${err.response?.data?.error?.message || err.message}`);
    }
    }

    return deterministicIntent ? sanitizeIntent(deterministicIntent, userMessage, knownTags, context) : null;
}

function looksLikeFinancialQuery(text) {
    if (!text) return false;
    const trimmed = text.trim();
    if (!trimmed || trimmed.startsWith('/')) return false;
    return true; // Send everything to AI if it's not a command
}

async function generateFinancialInsights(userMessage, bills, breakdown, totalCount, totalAmount) {
    if (!config.groqApiKey) return null;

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
        const response = await axios.post(
            'https://api.groq.com/openai/v1/chat/completions',
            {
                model: 'llama-3.3-70b-versatile',
                messages: [
                    { role: 'system', content: systemPrompt },
                    { role: 'user', content: userMessage }
                ],
                temperature: 0.2,
                max_tokens: 300
            },
            {
                timeout: AI_TIMEOUT_MS,
                headers: { 'Authorization': `Bearer ${config.groqApiKey}`, 'Content-Type': 'application/json' },
            }
        );
        return response.data.choices[0].message.content.trim();
    } catch (err) {
        logger.error('[AI] Insight generation failed: %s', err.message);
        return null;
    }
}

module.exports = { parseUserIntent, looksLikeFinancialQuery, generateFinancialInsights };
