const { Telegraf, Markup } = require('telegraf');
const Bill = require('./models/Bill');
const Subscriber = require('./models/Subscriber');
const config = require('./config');
const logger = require('./logger');
const storage = require('./storage');
const { getReport, getCategoryBreakdown, sendBillProofs, getBillPhotoSources } = require('./reports');
const { generateSpendChartBuffer } = require('./utils/visuals');
const { parseUserIntent, looksLikeFinancialQuery, generateFinancialInsights, buildSearchExecutionPlan } = require('./ai');
const { mainMenu, billMenu, recordMenu, confirmKeyboard } = require('./bot/menus');
const { handlePhoto, handleSamplePhoto, sendExcel, parseDate, finalizeBill, advanceAlbumQueue, askDate, askManualPrice, askManualCategory, handleTrainNewTagAction, continueBillConfirmationFlow, DATE_INPUT_EXAMPLE, CONFIRM_SUGGESTED_CATEGORY_BUTTON, MANUAL_CATEGORY_BUTTON, MANUAL_PRICE_BUTTON, MANUAL_DATE_BUTTON } = require('./bot/handlers');
const { saveCorrection } = require('./utils/corrections');

/**
 * Bot Factory: Creates a configured Telegraf instance.
 */
function createBot(botConfig) {
    const { name, token } = botConfig;
    if (!token) return null;

    const userStates = {};
    const mediaGroups = new Map();
    const manageSessions = new Map();
    const bot = new Telegraf(token);
    bot.botName = name;
    const MANAGE_PAGE_SIZE = 5;
    const MANAGE_SESSION_LIMIT = 100;
    const SEARCH_EXPLANATION_CONFIDENCE_THRESHOLD = config.searchExplanationConfidenceThreshold;

    function runInBackground(task, label) {
        Promise.resolve()
            .then(task)
            .catch((error) => logger.error(`[Bot] ${label}: ${error.message}`));
    }

    function escapeRegex(value) {
        return String(value || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    }

    function formatBillDateForMessage(value) {
        return value ? new Date(value).toLocaleString('th-TH') : '-';
    }

    function formatManageEditNotice(field, previousBill = null, update = {}) {
        if (field === 'price') {
            const previousPrice = Number(previousBill?.totalPrice || 0).toLocaleString();
            const nextPrice = Number(update.totalPrice || 0).toLocaleString();
            return `✅ แก้ไขราคาเรียบร้อยแล้ว\n💰 ราคา: ${previousPrice} → ${nextPrice} บาท`;
        }
        if (field === 'date') {
            const previousDate = formatBillDateForMessage(previousBill?.timestamp);
            const nextDate = formatBillDateForMessage(update.timestamp);
            return `✅ แก้ไขวันที่เรียบร้อยแล้ว\n📅 วันที่บิล: ${previousDate} → ${nextDate}`;
        }
        if (field === 'tag') {
            return `✅ แก้ไขหมวดหมู่เรียบร้อยแล้ว\n🏷️ หมวดหมู่: ${previousBill?.tag || '-'} → ${update.tag || '-'}`;
        }
        return `✅ แก้ไข ${field} เรียบร้อยแล้ว`;
    }

    function formatEditSuccessMessage(field, previousBill = null, update = {}) {
        const shopLine = previousBill?.shopName ? `\n🏢 ร้าน: ${previousBill.shopName}` : '';
        const currentBillDate = field === 'date'
            ? formatBillDateForMessage(update.timestamp)
            : formatBillDateForMessage(previousBill?.timestamp);
        const billDateLine = currentBillDate && currentBillDate !== '-'
            ? `\n📅 วันที่บิล: ${currentBillDate}`
            : '';

        if (field === 'price') {
            const previousPrice = Number(previousBill?.totalPrice || 0).toLocaleString();
            const nextPrice = Number(update.totalPrice || 0).toLocaleString();
            return `✅ แก้ไขราคาเรียบร้อยแล้ว${shopLine}${billDateLine}\n💰 ราคา: ${previousPrice} → ${nextPrice} บาท`;
        }
        if (field === 'date') {
            const previousDate = formatBillDateForMessage(previousBill?.timestamp);
            const nextDate = formatBillDateForMessage(update.timestamp);
            return `✅ แก้ไขวันที่เรียบร้อยแล้ว${shopLine}\n📅 วันที่บิล: ${previousDate} → ${nextDate}`;
        }
        if (field === 'tag') {
            return `✅ แก้ไขหมวดหมู่เรียบร้อยแล้ว${shopLine}${billDateLine}\n🏷️ หมวดหมู่: ${previousBill?.tag || '-'} → ${update.tag || '-'}`;
        }
        return `✅ แก้ไข ${field} เรียบร้อยแล้ว${shopLine}${billDateLine}`;
    }

    function normalizeEntityText(value) {
        return String(value || '')
            .toLowerCase()
            .replace(/[^\p{L}\p{N}]+/gu, '');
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

    function scoreEntityMatch(term, candidate) {
        const normalizedTerm = normalizeEntityText(term);
        const normalizedCandidate = normalizeEntityText(candidate);
        if (!normalizedTerm || !normalizedCandidate) return 0;
        if (normalizedTerm === normalizedCandidate) return 1;
        if (normalizedCandidate.includes(normalizedTerm) || normalizedTerm.includes(normalizedCandidate)) {
            return Math.min(normalizedTerm.length, normalizedCandidate.length) / Math.max(normalizedTerm.length, normalizedCandidate.length);
        }
        const maxLength = Math.max(normalizedTerm.length, normalizedCandidate.length);
        if (!maxLength) return 0;
        return 1 - (levenshteinDistance(normalizedTerm, normalizedCandidate) / maxLength);
    }

    function buildContainsRegex(term) {
        const escaped = escapeRegex(term);
        return new RegExp(escaped.replace(/\s+/g, '\\s*'), 'i');
    }

    function scoreFieldCandidate(searchTerm, candidate, type) {
        const baseScore = scoreEntityMatch(searchTerm, candidate);
        if (!baseScore) return 0;

        const weights = {
            tag: 1.15,
            shop: 1,
            item: 0.95,
            text: 0.7
        };

        const weightedScore = baseScore * (weights[type] || 1);
        return Math.min(weightedScore, 1.25);
    }

    function getSearchMatchSourceLabel(type) {
        const labels = {
            tag: 'หมวดหมู่',
            shop: 'ชื่อร้าน',
            item: 'รายการสินค้า',
            text: 'ข้อความ OCR'
        };

        return labels[type] || 'ข้อมูลบิล';
    }

    function formatSearchConfidence(score) {
        if (typeof score !== 'number' || Number.isNaN(score)) return '';
        const normalizedScore = Math.max(0, Math.min(score / 1.25, 1));
        return `${Math.round(normalizedScore * 100)}%`;
    }

    function normalizeSearchConfidence(score) {
        if (typeof score !== 'number' || Number.isNaN(score)) return 0;
        return Math.max(0, Math.min(score / 1.25, 1));
    }

    function summarizeTopSearchFields(suggestions = [], limit = 2) {
        const seenTypes = new Set();
        const labels = [];

        for (const suggestion of suggestions) {
            if (!suggestion?.type || seenTypes.has(suggestion.type)) continue;
            seenTypes.add(suggestion.type);
            labels.push(getSearchMatchSourceLabel(suggestion.type));
            if (labels.length >= limit) break;
        }

        return labels;
    }

    function buildSearchMatchExplanation(match, suggestions = [], options = {}) {
        if (!match?.type) return '';

        const confidence = normalizeSearchConfidence(match.score);
        const forceShow = options.forceShow === true;
        if (!forceShow && confidence >= SEARCH_EXPLANATION_CONFIDENCE_THRESHOLD) {
            return '';
        }

        const sourceLabel = getSearchMatchSourceLabel(match.type);
        const suffix = match.type === 'item' || match.type === 'text'
            ? `: <b>${match.value}</b>`
            : '';
        const confidenceText = formatSearchConfidence(match.score);
        const fieldHints = summarizeTopSearchFields(suggestions)
            .filter((label) => label !== sourceLabel)
            .slice(0, 2);

        const detailParts = [];
        if (confidenceText) detailParts.push(`ความมั่นใจ ${confidenceText}`);
        if (fieldHints.length > 0) detailParts.push(`ดูเพิ่มจาก ${fieldHints.join(', ')}`);
        const detailText = detailParts.length > 0 ? ` (${detailParts.join(' • ')})` : '';

        return `🎯 ค้นเจอจาก${sourceLabel}${suffix}${detailText}`;
    }

    async function resolveSearchRequest(searchTerm, options = {}) {
        const preferredField = options.preferredField || null;
        const regex = buildContainsRegex(searchTerm);
        const [tags, shops, bills] = await Promise.all([
            Bill.distinct('tag', { botName: name, confirmed: true, tag: { $nin: [null, ''] } }),
            Bill.distinct('shopName', { botName: name, confirmed: true, shopName: { $nin: [null, ''] } }),
            Bill.find({
                botName: name,
                confirmed: true,
                $or: [
                    { items: regex },
                    { shopName: regex },
                    { tag: regex },
                    { ocrText: regex }
                ]
            })
                .sort({ createdAt: -1 })
                .limit(40)
                .select({ shopName: 1, items: 1, tag: 1, ocrText: 1 })
                .lean()
        ]);

        if (preferredField === 'shop') {
            const matchedShop = shops.find((value) => regex.test(String(value || '')));
            return {
                mode: matchedShop ? 'resolved' : 'fallback',
                type: 'shop',
                value: matchedShop || searchTerm,
                regex,
                suggestions: shops
                    .map((value) => ({ type: 'shop', value, score: scoreFieldCandidate(searchTerm, value, 'shop') }))
                    .filter((entry) => entry.score >= 0.35)
                    .sort((left, right) => right.score - left.score)
                    .slice(0, 5),
                explanation: matchedShop
                    ? `🎯 ค้นหาแบบเจาะจงในชื่อร้าน: <b>${matchedShop}</b>`
                    : `🔎 ค้นหาแบบเจาะจงในชื่อร้าน: <b>${searchTerm}</b>`
            };
        }

        if (preferredField === 'item') {
            return {
                mode: 'fallback',
                type: 'item',
                value: searchTerm,
                regex,
                suggestions: [],
                explanation: `🔎 ค้นหาแบบเจาะจงในรายการสินค้า: <b>${searchTerm}</b>`
            };
        }

        const candidates = [
            ...tags.map((value) => ({ type: 'tag', value, score: scoreFieldCandidate(searchTerm, value, 'tag') })),
            ...shops.map((value) => ({ type: 'shop', value, score: scoreFieldCandidate(searchTerm, value, 'shop') }))
        ];

        for (const bill of bills) {
            if (bill.items) {
                candidates.push({
                    type: 'item',
                    value: bill.items,
                    score: scoreFieldCandidate(searchTerm, bill.items, 'item')
                });
            }
            if (bill.ocrText) {
                candidates.push({
                    type: 'text',
                    value: bill.ocrText,
                    score: scoreFieldCandidate(searchTerm, bill.ocrText, 'text')
                });
            }
        }

        const ranked = candidates
            .filter((entry) => entry.score >= 0.35)
            .sort((left, right) => right.score - left.score)
            .slice(0, 8);

        const best = ranked[0] || null;
        if (!best) {
            return {
                mode: 'fallback',
                type: 'item',
                value: searchTerm,
                regex,
                suggestions: [],
                explanation: buildSearchMatchExplanation({ type: 'item', value: searchTerm, score: 0.45 }, [], { forceShow: true })
            };
        }

        if (best.type === 'tag' && best.score >= 0.88) {
            return { mode: 'resolved', type: 'tag', value: best.value, regex, suggestions: ranked, explanation: buildSearchMatchExplanation(best, ranked) };
        }

        if (best.type === 'shop' && best.score >= 0.72) {
            return { mode: 'resolved', type: 'shop', value: best.value, regex, suggestions: ranked, explanation: buildSearchMatchExplanation(best, ranked) };
        }

        if (best.type === 'item' && best.score >= 0.55) {
            return { mode: 'resolved', type: 'item', value: searchTerm, regex, suggestions: ranked, explanation: buildSearchMatchExplanation(best, ranked) };
        }

        return {
            mode: 'fallback',
            type: best.type === 'text' ? 'item' : best.type,
            value: searchTerm,
            regex,
            suggestions: ranked,
            explanation: buildSearchMatchExplanation(best, ranked, { forceShow: true })
        };
    }

    async function resolveEntityRequest(searchTerm) {
        const resolved = await resolveSearchRequest(searchTerm);
        if (resolved.mode === 'resolved' && ['tag', 'shop'].includes(resolved.type)) {
            return {
                mode: 'resolved',
                type: resolved.type,
                value: resolved.value,
                score: resolved.suggestions?.[0]?.score || 0,
                suggestions: (resolved.suggestions || []).filter((entry) => ['tag', 'shop'].includes(entry.type)).slice(0, 5)
            };
        }

        return {
            mode: 'suggest',
            suggestions: (resolved.suggestions || []).filter((entry) => ['tag', 'shop'].includes(entry.type)).slice(0, 5)
        };
    }

    function buildSearchArtifactsFromPlan(plan) {
        const result = {
            extraQuery: {},
            resolvedTargetLabel: '',
            resolvedItemLabel: '',
            searchMatchExplanation: plan?.explanation || ''
        };

        if (!plan || !plan.action) return result;

        if (plan.action === 'filter_tag' && plan.tag) {
            result.resolvedTargetLabel = '';
            return result;
        }

        const searchTerm = String(plan.search_term || '').trim();
        const searchFields = Array.isArray(plan.search_fields) ? plan.search_fields.filter(Boolean) : [];
        if (!searchTerm || searchFields.length === 0) return result;

        const regex = buildContainsRegex(searchTerm);
        result.extraQuery.$or = searchFields.map((field) => ({ [field]: regex }));

        if (plan.action === 'search_shop') {
            result.resolvedTargetLabel = plan.resolved_label || searchTerm;
        } else if (plan.action === 'search_item') {
            result.resolvedItemLabel = plan.resolved_label || searchTerm;
        }

        return result;
    }

    function parsePriceInput(text) {
        if (typeof text !== 'string') return NaN;
        const normalized = text.replace(/[^0-9.,-]/g, '').replace(/,/g, '');
        return parseFloat(normalized);
    }

    function pruneManageSessions() {
        if (manageSessions.size <= MANAGE_SESSION_LIMIT) return;

        const oldestSessions = [...manageSessions.entries()]
            .sort((a, b) => (a[1].createdAt || 0) - (b[1].createdAt || 0));

        while (manageSessions.size > MANAGE_SESSION_LIMIT && oldestSessions.length > 0) {
            const [sessionId] = oldestSessions.shift();
            manageSessions.delete(sessionId);
        }
    }

    async function deleteBillRecordAndAssets(billId) {
        const bill = await Bill.findById(billId);
        if (!bill) return false;

        await storage.deleteBillAssets(bill);
        await Bill.deleteOne({ _id: bill._id });
        return true;
    }

    function createManageSession({ startDate, endDate, filterType, tag = null, shopName = null, shopLabel = null, label = null, extraQuery = {}, sortOption = null, limit = null }) {
        const sessionId = Math.random().toString(36).slice(2, 10);
        // Serialize RegExp in extraQuery for storage
        const serializableExtra = {};
        for (const [k, v] of Object.entries(extraQuery)) {
            serializableExtra[k] = v instanceof RegExp ? { $regex: v.source, $options: v.flags } : v;
        }
        manageSessions.set(sessionId, {
            startDate: new Date(startDate).toISOString(),
            endDate: new Date(endDate).toISOString(),
            filterType,
            tag: tag ? tag.toUpperCase() : null,
            shopName: shopName || null,
            shopLabel: shopLabel || shopName || null,
            label,
            extraQuery: serializableExtra,
            sortOption,
            limit: limit || null,
            proofMessageIds: [],
            createdAt: Date.now()
        });
        pruneManageSessions();
        return sessionId;
    }

    function getManageSession(sessionId) {
        const session = manageSessions.get(sessionId);
        if (!session) return null;
        session.lastAccessedAt = Date.now();
        return session;
    }

    function buildManageQuery(session) {
        const dateField = session.filterType === 'createdAt' ? 'createdAt' : 'timestamp';
        // Deserialize any stored $regex back into RegExp
        const restoredExtra = {};
        for (const [k, v] of Object.entries(session.extraQuery || {})) {
            if (v && typeof v === 'object' && v.$regex) {
                restoredExtra[k] = new RegExp(v.$regex, v.$options || '');
            } else {
                restoredExtra[k] = v;
            }
        }
        const query = {
            botName: name,
            confirmed: true,
            [dateField]: {
                $gte: new Date(session.startDate),
                $lte: new Date(session.endDate)
            },
            ...restoredExtra
        };

        if (session.tag) query.tag = session.tag;
        if (session.shopName) query.shopName = new RegExp(`^${escapeRegex(session.shopName)}$`, 'i');
        return { query, dateField, sortOption: session.sortOption || null, limit: session.limit || null };
    }

    function formatManageDate(dateValue) {
        return dateValue ? new Date(dateValue).toLocaleString('th-TH') : '-';
    }

    function buildManageHeader(session, totalCount, page, totalPages, notice = null) {
        const scopeLabel = session.filterType === 'createdAt' ? 'วันที่บันทึก' : 'วันที่ในบิล';
        const lines = [];

        if (notice) lines.push(`✅ ${notice}`);
        lines.push('<b>⚙️ จัดการรายการ</b>');
        if (session.label) lines.push(`📝 ${session.label}`);
        lines.push(`📄 <b>พบ:</b> ${totalCount} รายการ`);
        lines.push(`📚 <b>หน้า:</b> ${page + 1}/${totalPages}`);
        lines.push(`🗂️ <b>อ้างอิง:</b> ${scopeLabel}`);
        if (session.tag) lines.push(`🏷️ <b>หมวด:</b> ${session.tag}`);
        if (session.shopLabel || session.shopName) lines.push(`🏪 <b>ร้าน:</b> ${session.shopLabel || session.shopName}`);

        return lines.join('\n');
    }

    function buildManageListText(session, bills, totalCount, page, totalPages, dateField, notice = null) {
        const header = buildManageHeader(session, totalCount, page, totalPages, notice);
        const lines = [header, ''];

        if (bills.length === 0) {
            lines.push('📭 ไม่พบรายการในช่วงนี้แล้วครับ');
            return lines.join('\n');
        }

        const pageTotal = bills.reduce((sum, b) => sum + (b.totalPrice || 0), 0);

        bills.forEach((bill, index) => {
            const itemNumber = (page * MANAGE_PAGE_SIZE) + index + 1;
            const title = bill.shopName || '🛒 ไม่ทราบร้าน';
            const amount = bill.totalPrice.toLocaleString();
            const dateText = formatManageDate(bill[dateField]);
            const tagText = bill.tag || '📦 อื่นๆ';
            
            lines.push(
                `<code>[${itemNumber}]</code> <b>${title}</b>\n` +
                `💰 <b>${amount}</b> บาท | 📅 ${dateText}\n` +
                `🏷️ <code>${tagText}</code>\n`
            );
        });

        lines.push(`<code>————————————————————————</code>`);
        lines.push(`💵 <b>ยอดรวมหน้านี้:</b> <code>${pageTotal.toLocaleString()}</code> บาท`);

        return lines.join('\n');
    }

    function buildManageDetailText(bill, notice = null) {
        const lines = [];

        if (notice) {
            lines.push(...String(notice).split('\n'));
            lines.push('');
        }
        lines.push('<b>🔍 ตรวจสอบรายการ</b>');
        lines.push(`<code>————————————————————————</code>`);
        lines.push(`🏢 <b>ร้าน:</b> <code>${bill.shopName || 'ไม่ทราบร้าน'}</code>`);
        lines.push(`💰 <b>ยอดเงิน:</b> <code>${bill.totalPrice.toLocaleString()}</code> บาท`);
        lines.push(`🏷️ <b>หมวดหมู่:</b> <code>${bill.tag || 'OTHER'}</code>`);
        lines.push(`📅 <b>วันที่บิล:</b> ${formatManageDate(bill.timestamp)}`);
        lines.push(`📝 <b>บันทึกเมื่อ:</b> ${formatManageDate(bill.createdAt)}`);
        lines.push(`📑 <b>รายการ:</b> ${bill.items || '-'}`);
        lines.push(`<code>————————————————————————</code>`);
        lines.push('💡 <i>เลือกแก้ไขข้อมูลได้จากปุ่มด้านล่างครับ</i>');

        return lines.join('\n');
    }

    async function updateInteractiveMessage(ctx, text, keyboard) {
        const extra = { parse_mode: 'HTML', ...keyboard };
        const message = ctx.callbackQuery?.message;

        try {
            if (message?.photo) {
                return await ctx.editMessageCaption(text, extra);
            }
            return await ctx.editMessageText(text, extra);
        } catch (error) {
            if (error?.description?.includes('message is not modified')) {
                return null;
            }
            logger.warn('[Bot] Interactive message update failed: %s', error.message);
            return ctx.reply(text, extra);
        }
    }

    async function updateInteractiveMessageById(chatId, messageId, text, keyboard) {
        const extra = { parse_mode: 'HTML', ...keyboard };
        try {
            return await bot.telegram.editMessageText(chatId, messageId, undefined, text, extra);
        } catch (error) {
            if (error?.description?.includes('message is not modified')) {
                return null;
            }
            logger.warn('[Bot] Interactive message update by id failed: %s', error.message);
            return bot.telegram.sendMessage(chatId, text, extra);
        }
    }

    async function loadManagePage(sessionId, requestedPage = 0) {
        const session = getManageSession(sessionId);
        if (!session) return null;

        const { query, dateField, sortOption, limit: sessionLimit } = buildManageQuery(session);
        let totalCount = await Bill.countDocuments(query);
        // If session has a limit (e.g. sort queries), cap the total
        if (sessionLimit && totalCount > sessionLimit) totalCount = sessionLimit;
        const totalPages = Math.max(1, Math.ceil(totalCount / MANAGE_PAGE_SIZE));
        const safePage = Math.min(Math.max(Number(requestedPage) || 0, 0), totalPages - 1);
        let dbQuery = Bill.find(query)
            .sort(sortOption || { [dateField]: -1 })
            .skip(safePage * MANAGE_PAGE_SIZE)
            .limit(MANAGE_PAGE_SIZE);
        // Extra safety: never go past sessionLimit
        if (sessionLimit) {
            const remaining = sessionLimit - (safePage * MANAGE_PAGE_SIZE);
            if (remaining <= 0) return { session, query, dateField, totalCount, totalPages, page: safePage, bills: [] };
            dbQuery = Bill.find(query)
                .sort(sortOption || { [dateField]: -1 })
                .skip(safePage * MANAGE_PAGE_SIZE)
                .limit(Math.min(MANAGE_PAGE_SIZE, remaining));
        }
        const bills = await dbQuery;

        return {
            session,
            query,
            dateField,
            totalCount,
            totalPages,
            page: safePage,
            bills
        };
    }

    async function renderManageList(ctx, sessionId, requestedPage = 0, notice = null) {
        const pageData = await loadManagePage(sessionId, requestedPage);
        if (!pageData) {
            await ctx.answerCbQuery('ลิงก์จัดการหมดอายุแล้ว');
            return ctx.reply('ลิงก์จัดการหมดอายุแล้วครับ ลองกดปุ่ม "จัดการรายการที่พบ" ใหม่อีกครั้ง');
        }

        const { session, bills, totalCount, totalPages, page, dateField } = pageData;
        const text = buildManageListText(session, bills, totalCount, page, totalPages, dateField, notice);
        
        const rows = [];
        for (let i = 0; i < bills.length; i += 2) {
            const chunk = bills.slice(i, i + 2);
            rows.push(chunk.map((bill, idx) => {
                const globalIndex = (page * MANAGE_PAGE_SIZE) + i + idx + 1;
                return Markup.button.callback(
                    `#${globalIndex} | ${bill.totalPrice.toLocaleString()}฿`,
                    `manage_view:${sessionId}:${bill._id}:${page}`
                );
            }));
        }

        const navButtons = [];
        if (page > 0) navButtons.push(Markup.button.callback('⬅️ ก่อนหน้า', `manage_page:${sessionId}:${page - 1}`));
        if (page < totalPages - 1) navButtons.push(Markup.button.callback('ถัดไป ➡️', `manage_page:${sessionId}:${page + 1}`));
        if (navButtons.length > 0) rows.push(navButtons);
        rows.push([Markup.button.callback('✖️ ปิด', 'manage_close')]);

        return updateInteractiveMessage(ctx, text, Markup.inlineKeyboard(rows));
    }

    async function renderManageDetail(ctx, sessionId, billId, page = 0, notice = null) {
        const session = getManageSession(sessionId);
        if (!session) {
            await ctx.answerCbQuery('ลิงก์จัดการหมดอายุแล้ว');
            return ctx.reply('ลิงก์จัดการหมดอายุแล้วครับ ลองกดปุ่ม "จัดการรายการที่พบ" ใหม่อีกครั้ง');
        }

        const { query } = buildManageQuery(session);
        const bill = await Bill.findOne({ ...query, _id: billId });
        if (!bill) {
            await ctx.answerCbQuery('ไม่พบรายการนี้แล้ว');
            return renderManageList(ctx, sessionId, page, 'รายการนี้อาจถูกลบไปแล้ว');
        }

        const hasBillPhotos = getBillPhotoSources(bill).length > 0;
        const rows = [
            [
                Markup.button.callback('💰 แก้ไขราคา', `manage_edit:price:${bill._id}:${sessionId}:${page}`),
                Markup.button.callback('📅 แก้ไขวันที่', `manage_edit:date:${bill._id}:${sessionId}:${page}`)
            ],
            [
                Markup.button.callback('🏷️ แก้ไขหมวด', `manage_tag:${bill._id}:${sessionId}:${page}`),
                ...(hasBillPhotos ? [Markup.button.callback('🖼️ ดูรูปบิล', `manage_photo:${bill._id}:${sessionId}:${page}`)] : [])
            ],
            [
                Markup.button.callback('🗑️ ลบรายการ', `manage_delete:${bill._id}:${sessionId}:${page}`),
                Markup.button.callback('🔙 กลับ', `manage_page:${sessionId}:${page}`)
            ]
        ];

        return updateInteractiveMessage(ctx, buildManageDetailText(bill, notice), Markup.inlineKeyboard(rows));
    }

    async function renderManageDetailFresh(chatId, sessionId, billId, page = 0, notice = null, replaceMessageId = null) {
        const session = getManageSession(sessionId);
        if (!session) {
            return bot.telegram.sendMessage(chatId, 'ลิงก์จัดการหมดอายุแล้วครับ ลองกดปุ่ม "จัดการรายการที่พบ" ใหม่อีกครั้ง');
        }

        const { query } = buildManageQuery(session);
        const bill = await Bill.findOne({ ...query, _id: billId });
        if (!bill) {
            if (replaceMessageId) {
                await bot.telegram.deleteMessage(chatId, replaceMessageId).catch(() => {});
            }
            return bot.telegram.sendMessage(chatId, 'รายการนี้อาจถูกลบไปแล้วครับ', {
                parse_mode: 'HTML',
                ...Markup.inlineKeyboard([[Markup.button.callback('✖️ ปิด', 'manage_close')]])
            });
        }

        const hasBillPhotos = getBillPhotoSources(bill).length > 0;
        const rows = [
            [
                Markup.button.callback('💰 แก้ไขราคา', `manage_edit:price:${bill._id}:${sessionId}:${page}`),
                Markup.button.callback('📅 แก้ไขวันที่', `manage_edit:date:${bill._id}:${sessionId}:${page}`)
            ],
            [
                Markup.button.callback('🏷️ แก้ไขหมวด', `manage_tag:${bill._id}:${sessionId}:${page}`),
                ...(hasBillPhotos ? [Markup.button.callback('🖼️ ดูรูปบิล', `manage_photo:${bill._id}:${sessionId}:${page}`)] : [])
            ],
            [
                Markup.button.callback('🗑️ ลบรายการ', `manage_delete:${bill._id}:${sessionId}:${page}`),
                Markup.button.callback('🔙 กลับ', `manage_page:${sessionId}:${page}`)
            ]
        ];

        const sent = await bot.telegram.sendMessage(
            chatId,
            buildManageDetailText(bill, notice),
            { parse_mode: 'HTML', ...Markup.inlineKeyboard(rows) }
        );

        if (replaceMessageId) {
            await bot.telegram.deleteMessage(chatId, replaceMessageId).catch(() => {});
        }

        return sent;
    }

    async function renderManageDetailById(chatId, messageId, sessionId, billId, page = 0, notice = null) {
        const session = getManageSession(sessionId);
        if (!session) {
            return bot.telegram.sendMessage(chatId, 'ลิงก์จัดการหมดอายุแล้วครับ ลองกดปุ่ม "จัดการรายการที่พบ" ใหม่อีกครั้ง');
        }

        const { query } = buildManageQuery(session);
        const bill = await Bill.findOne({ ...query, _id: billId });
        if (!bill) {
            return updateInteractiveMessageById(
                chatId,
                messageId,
                'รายการนี้อาจถูกลบไปแล้วครับ',
                Markup.inlineKeyboard([[Markup.button.callback('✖️ ปิด', 'manage_close')]])
            );
        }

        const hasBillPhotos = getBillPhotoSources(bill).length > 0;
        const rows = [
            [
                Markup.button.callback('💰 แก้ไขราคา', `manage_edit:price:${bill._id}:${sessionId}:${page}`),
                Markup.button.callback('📅 แก้ไขวันที่', `manage_edit:date:${bill._id}:${sessionId}:${page}`)
            ],
            [
                Markup.button.callback('🏷️ แก้ไขหมวด', `manage_tag:${bill._id}:${sessionId}:${page}`),
                ...(hasBillPhotos ? [Markup.button.callback('🖼️ ดูรูปบิล', `manage_photo:${bill._id}:${sessionId}:${page}`)] : [])
            ],
            [
                Markup.button.callback('🗑️ ลบรายการ', `manage_delete:${bill._id}:${sessionId}:${page}`),
                Markup.button.callback('🔙 กลับ', `manage_page:${sessionId}:${page}`)
            ]
        ];

        return updateInteractiveMessageById(chatId, messageId, buildManageDetailText(bill, notice), Markup.inlineKeyboard(rows));
    }

    async function handleManagedTagUpdateResult(ctx, sessionId, billId, page, newTag, previousBill = null, mode = 'callback', messageId = null) {
        const session = getManageSession(sessionId);
        const normalizedTag = String(newTag || '').trim().toUpperCase();
        const detailNotice = formatManageEditNotice('tag', previousBill, { tag: normalizedTag });

        if (session?.tag && session.tag !== normalizedTag) {
            const notice = `${detailNotice}\n📦 รายการนี้ย้ายออกจากตัวกรองเดิมแล้ว`;
            if (mode === 'text' && messageId) {
                const sent = await renderManageList(ctx, sessionId, page, notice);
                await ctx.telegram.deleteMessage(ctx.chat.id, messageId).catch(() => {});
                return sent;
            }
            return renderManageList(ctx, sessionId, page, notice);
        }

        if (mode === 'text' && messageId) {
            return renderManageDetailFresh(
                ctx.chat.id,
                sessionId,
                billId,
                page,
                detailNotice,
                messageId
            );
        }

        return renderManageDetail(ctx, sessionId, billId, page, detailNotice);
    }

    async function renderManageListById(chatId, messageId, sessionId, requestedPage = 0, notice = null) {
        const pageData = await loadManagePage(sessionId, requestedPage);
        if (!pageData) {
            return updateInteractiveMessageById(
                chatId,
                messageId,
                'ลิงก์จัดการหมดอายุแล้วครับ ลองกดปุ่ม "จัดการรายการที่พบ" ใหม่อีกครั้ง',
                Markup.inlineKeyboard([[Markup.button.callback('✖️ ปิด', 'manage_close')]])
            );
        }

        const { session, bills, totalCount, totalPages, page, dateField } = pageData;
        const text = buildManageListText(session, bills, totalCount, page, totalPages, dateField, notice);
        const rows = bills.map((bill, index) => ([
            Markup.button.callback(
                `#${(page * MANAGE_PAGE_SIZE) + index + 1} ${bill.totalPrice.toLocaleString()}฿`,
                `manage_view:${sessionId}:${bill._id}:${page}`
            )
        ]));

        const navButtons = [];
        if (page > 0) navButtons.push(Markup.button.callback('⬅️ ก่อนหน้า', `manage_page:${sessionId}:${page - 1}`));
        if (page < totalPages - 1) navButtons.push(Markup.button.callback('ถัดไป ➡️', `manage_page:${sessionId}:${page + 1}`));
        if (navButtons.length > 0) rows.push(navButtons);
        rows.push([Markup.button.callback('✖️ ปิด', 'manage_close')]);

        return updateInteractiveMessageById(chatId, messageId, text, Markup.inlineKeyboard(rows));
    }

    async function renderManageTagPicker(ctx, sessionId, billId, page = 0) {
        const bill = await Bill.findById(billId);
        if (!bill) {
            await ctx.answerCbQuery('ไม่พบรายการนี้แล้ว');
            return renderManageList(ctx, sessionId, page, 'รายการนี้อาจถูกลบไปแล้ว');
        }

        userStates[ctx.chat.id] = {
            stage: 'editing_bill',
            billId,
            field: 'tag',
            manageContext: {
                sessionId,
                page,
                messageId: ctx.callbackQuery.message.message_id
            }
        };

        const breakdown = await getCategoryBreakdown(name, new Date(0), new Date());
        const tags = [...new Set(breakdown.map((item) => item.tag).filter(Boolean))];
        
        userStates[ctx.chat.id].tempTags = tags;

        const rows = [];
        // Group preset tags 2 per row
        for (let i = 0; i < tags.length; i += 2) {
            const chunk = tags.slice(i, i + 2);
            rows.push(chunk.map((tag, idx) => {
                const globalIdx = i + idx;
                return Markup.button.callback(tag, `manage_settag:${globalIdx}`);
            }));
        }

        rows.push([Markup.button.callback('✏️ พิมพ์หมวดเอง (พิมพ์ในแชท)', 'manage_noop')]);
        rows.push([Markup.button.callback('🔙 กลับรายละเอียด', `manage_view:${sessionId}:${billId}:${page}`)]);

        const text = `🏷️ <b>เลือกหมวดหมู่ใหม่</b>\n\nรายการเดิม: <b>${bill.tag || 'OTHER'}</b>\n\n<i>กดเลือกจากรายการด้านบนได้เลย\nหากต้องการพิมพ์เอง ให้กดปุ่ม "พิมพ์หมวดเอง (พิมพ์ในแชท)" แล้วพิมพ์ชื่อหมวดใหม่ส่งมาในแชทครับ</i>`;
        return updateInteractiveMessage(ctx, text, Markup.inlineKeyboard(rows));
    }

    async function sendReportFollowUp(chatId, report, filterType, title, query = {}, sortOption = null, sessionId = null) {
        const dateField = filterType === 'createdAt' ? 'createdAt' : 'timestamp';
        const dbQuery = {
            botName: name,
            confirmed: true,
            [dateField]: { $gte: report.startDate, $lte: report.endDate },
            ...query
        };

        const [breakdown, bills] = await Promise.all([
            getCategoryBreakdown(name, report.startDate, report.endDate, filterType, query),
            Bill.find(dbQuery).sort(sortOption || { [dateField]: -1 }).limit(3)
        ]);

        const chartTag = query.tag ? query.tag.toUpperCase() : null;
        const chartData = breakdown.filter((item) => (
            item.total > 0 && (!chartTag || item.tag === chartTag)
        ));
        const chartBuffer = await generateSpendChartBuffer(chartData, title);
        if (chartBuffer) {
            await bot.telegram.sendPhoto(chatId, { source: chartBuffer }, { caption: title });
        }
    }

    function buildSamplePresetKeyboard(tags) {
        const buttons = tags.map((tag) => Markup.button.callback(tag, `samplepreset:${tag}`));
        return Markup.inlineKeyboard(buttons, { columns: 2 });
    }

    // Strip emoji, variation selectors (U+FE0F), and leading/trailing whitespace
    // so menu text matching is immune to corrupted/variant emoji bytes.
    function normalizeMenuText(text) {
        return (text || '')
            .replace(/\uFFFD/g, '')           // replacement characters from broken emoji
            .replace(/[\uFE00-\uFE0F]/g, '')  // variation selectors (e.g. U+FE0F after 🗓)
            .replace(/[\u200B-\u200D\uFEFF]/g, '') // zero-width chars
            // Remove all emoji (broad unicode range)
            .replace(/[\u{1F000}-\u{1FFFF}\u{2600}-\u{27FF}\u{2B00}-\u{2BFF}\u{1F300}-\u{1F9FF}]/gu, '')
            .trim();
    }

    const QUICK_REPORT_MAP = [
        { label: 'สรุปยอดวันนี้',   period: 'today', filterType: 'timestamp' },
        { label: 'ยอดเดือนนี้',     period: 'month', filterType: 'timestamp' },
        { label: 'ยอดรายปี',        period: 'year',  filterType: 'timestamp' },
        { label: 'บันทึกวันนี้',    period: 'today', filterType: 'createdAt' },
        { label: 'บันทึกเดือนนี้',  period: 'month', filterType: 'createdAt' },
        { label: 'บันทึกรายปี',     period: 'year',  filterType: 'createdAt' },
    ];

    function getQuickReportConfig(text) {
        const normalized = normalizeMenuText(text);
        return QUICK_REPORT_MAP.find(r => normalizeMenuText(r.label) === normalized) || null;
    }

    async function promptSampleCategory(ctx) {
        const breakdown = await getCategoryBreakdown(name, new Date(0), new Date());
        const tags = breakdown.map((b) => b.tag).filter((t) => t !== 'OTHER');
        const keyboard = tags.length > 0 ? buildSamplePresetKeyboard(tags) : null;

        userStates[ctx.chat.id] = { stage: 'awaiting_sample_name' };
        return ctx.reply(
            '🧠 <b>โหมดเทรน AI</b>\n\nพิมพ์ชื่อหมวดหมู่ใหม่ก่อน เช่น <code>SCB</code> แล้วค่อยส่งรูปตัวอย่าง\nหรือแตะหมวดหมู่เดิมด้านล่างเพื่อเทรนเพิ่มได้ทันทีครับ',
            keyboard ? { parse_mode: 'HTML', ...keyboard } : { parse_mode: 'HTML' }
        );
    }

    // Register Commands for Autocomplete
    bot.telegram.setMyCommands([
        { command: 'start', description: '🏠 เริ่มต้นใช้งาน' },
        { command: 'addsample', description: '🧠 เทรน AI เพิ่มหมวดหมู่ใหม่ (ตามด้วยชื่อ)' }
    ]).catch(err => logger.error(`[Bot] Failed to set commands for ${name}: ${err.message}`));

    bot.start(async (ctx) => {
        const chatId = ctx.chat.id;
        await Subscriber.findOneAndUpdate({ chatId, botName: name }, { active: true }, { upsert: true });
        ctx.reply(
            `ยินดีต้อนรับสู่ระบบจัดการบิล ${name}! 📊\n` +
            `✅ เปิดการติดตามสำหรับบอทนี้แล้ว\n` +
            `ℹ️ ถ้าคุณต้องการใช้งานครบทุกบอท ต้องกด Start ในแต่ละบอทแยกกัน 1 ครั้ง เพราะ Telegram อนุญาตให้แต่ละบอทส่งข้อความได้หลังจากผู้ใช้เริ่มแชทกับบอทนั้นแล้ว`,
            mainMenu
        );
    });

    bot.command('addsample', async (ctx) => {
        const tagName = ctx.message.text.split(' ')[1];
        if (!tagName) {
            return promptSampleCategory(ctx);
        }
        userStates[ctx.chat.id] = { stage: 'awaiting_sample', tagName };
        ctx.reply(`📷 กรุณาส่งรูปตัวอย่างสำหรับหมวดหมู่ <b>${tagName.toUpperCase()}</b> มาให้หน่อยครับ`, { parse_mode: 'HTML' });
    });

    bot.action(/samplepreset:(.*)/, async (ctx) => {
        try {
            const tagName = ctx.match[1].toUpperCase();
            userStates[ctx.chat.id] = { stage: 'awaiting_sample', tagName };
            await ctx.answerCbQuery(`เลือกหมวดหมู่ ${tagName}`);
            await ctx.reply(`📷 กรุณาส่งรูปตัวอย่างสำหรับหมวดหมู่ <b>${tagName}</b> มาให้หน่อยครับ`, { parse_mode: 'HTML' });
        } catch (err) {
            logger.error('[Bot] Sample Preset Error: %s', err.message);
        }
    });

    bot.on('photo', (ctx) => {
        const state = userStates[ctx.chat.id];
        if (state && state.stage === 'awaiting_sample') {
            return handleSamplePhoto(ctx, userStates);
        }
        handlePhoto(ctx, name, userStates, mediaGroups);
    });

    bot.action(/^train_new_tag:([a-f0-9]{24})$/i, handleTrainNewTagAction);

    bot.action(/manage:(.*):(.*):(.*):(.*)/, async (ctx) => {
        try {
            const [_, start, end, type, tag] = ctx.match;
            const sessionId = createManageSession({
                startDate: start,
                endDate: end,
                filterType: type,
                tag: tag || null,
                label: 'ผลลัพธ์ที่ค้นพบ'
            });
            await renderManageList(ctx, sessionId, 0);
            await ctx.answerCbQuery();
        } catch (err) { logger.error('[Bot] Manage Error: %s', err.message); }
    });

    bot.action(/manage_manual:(.*):(.*)/, async (ctx) => {
        try {
            const [_, period, type] = ctx.match;
            const report = await getReport(name, period, null, null, type);
            const sessionId = createManageSession({
                startDate: report.startDate,
                endDate: report.endDate,
                filterType: type,
                label: `รายการช่วง ${period}`
            });
            await renderManageList(ctx, sessionId, 0);
            await ctx.answerCbQuery();
        } catch (err) { logger.error('[Bot] Manage Manual Error: %s', err.message); }
    });

    bot.action(/^manage_open:([^:]+)$/, async (ctx) => {
        try {
            const sessionId = ctx.match[1];
            // Clear any active editing state and dismiss forceReply prompt
            const prevState = userStates[ctx.chat.id];
            if (prevState?.stage === 'editing_bill') {
                if (prevState.promptMsgId) {
                    await ctx.telegram.deleteMessage(ctx.chat.id, prevState.promptMsgId).catch(() => {});
                }
                delete userStates[ctx.chat.id];
            }
            await renderManageList(ctx, sessionId, 0);
            await ctx.answerCbQuery();
        } catch (err) { logger.error('[Bot] Manage Open Error: %s', err.message); }
    });

    bot.action(/^manage_cleanup:([^:]+)$/, async (ctx) => {
        try {
            const sessionId = ctx.match[1];
            const session = manageSessions.get(sessionId);
            if (!session || !session.proofMessageIds || session.proofMessageIds.length === 0) {
                return ctx.answerCbQuery('⚠️ ไม่มีรูปภาพให้ล้างแล้วครับ', { show_alert: true });
            }

            const idsToDelete = [...session.proofMessageIds];
            session.proofMessageIds = []; // Clear early

            for (const id of idsToDelete) {
                await ctx.telegram.deleteMessage(ctx.chat.id, id).catch(() => {});
            }

            await ctx.answerCbQuery('🧹 ล้างรูปภาพบิลเรียบร้อยครับ');
        } catch (err) { logger.error('[Bot] Cleanup Error: %s', err.message); }
    });

    bot.action(/^view_all_photos:([^:]+)$/, async (ctx) => {
        try {
            const sessionId = ctx.match[1];
            const session = getManageSession(sessionId);
            if (!session) return ctx.answerCbQuery('❌ เซสชั่นหมดอายุ กรุณาค้นหาใหม่', { show_alert: true });

            await ctx.answerCbQuery('กำลังโหลดรูปภาพทั้งหมด...');
            
            const { query: manageQuery, sortOption } = buildManageQuery(session);
            const bills = await Bill.find(manageQuery).sort(sortOption || { timestamp: -1 }).limit(100);
            
            if (bills.length === 0) return ctx.reply('ไม่พบรูปภาพ');
            
            const sentIds = await sendBillProofs(bot.telegram, ctx.chat.id, bills, null);
            if (sentIds.length === 0) {
                return ctx.reply('ไม่พบรูปภาพ');
            }
            if (sentIds.length > 0) {
                session.proofMessageIds = [...(session.proofMessageIds || []), ...sentIds];
            }
        } catch (err) {
            logger.error('[Bot] View all photos error: %s', err.message);
            await ctx.answerCbQuery('❌ เกิดข้อผิดพลาด');
        }
    });

    bot.action(/^manage_page:([^:]+):(\d+)$/, async (ctx) => {
        try {
            const sessionId = ctx.match[1];
            const page = Number(ctx.match[2]);
            await renderManageList(ctx, sessionId, page);
            await ctx.answerCbQuery();
        } catch (err) { logger.error('[Bot] Manage Page Error: %s', err.message); }
    });

    bot.action(/^manage_view:([^:]+):([a-f0-9]{24}):(\d+)$/i, async (ctx) => {
        try {
            const sessionId = ctx.match[1];
            const billId = ctx.match[2];
            const page = Number(ctx.match[3]);
            // Clear any active editing state and dismiss forceReply prompt
            const prevState = userStates[ctx.chat.id];
            if (prevState?.stage === 'editing_bill') {
                if (prevState.promptMsgId) {
                    await ctx.telegram.deleteMessage(ctx.chat.id, prevState.promptMsgId).catch(() => {});
                }
                delete userStates[ctx.chat.id];
            }
            await renderManageDetail(ctx, sessionId, billId, page);
            await ctx.answerCbQuery();
        } catch (err) { logger.error('[Bot] Manage View Error: %s', err.message); }
    });

    bot.action(/^manage_photo:([a-f0-9]{24}):([^:]+):(\d+)$/i, async (ctx) => {
        try {
            const billId = ctx.match[1];
            const sessionId = ctx.match[2];
            const page = Number(ctx.match[3]);
            const bill = await Bill.findById(billId);

            if (!bill || getBillPhotoSources(bill).length === 0) {
                await ctx.answerCbQuery('ไม่พบรูปบิล');
                return;
            }

            await sendBillProofs(bot.telegram, ctx.chat.id, [bill]);
            await renderManageDetail(ctx, sessionId, billId, page);
            await ctx.answerCbQuery();
        } catch (err) { logger.error('[Bot] Manage Photo Error: %s', err.message); }
    });

    bot.action(/^manage_edit:(price|date):([a-f0-9]{24}):([^:]+):(\d+)$/i, async (ctx) => {
        try {
            const field = ctx.match[1];
            const billId = ctx.match[2];
            const sessionId = ctx.match[3];
            const page = Number(ctx.match[4]);

            // Delete any lingering forceReply prompt so Telegram re-scrolls fresh
            const prevState = userStates[ctx.chat.id];
            if (prevState?.promptMsgId) {
                await ctx.telegram.deleteMessage(ctx.chat.id, prevState.promptMsgId).catch(() => {});
            }

            userStates[ctx.chat.id] = {
                stage: 'editing_bill',
                billId,
                field,
                manageContext: {
                    sessionId,
                    page,
                    messageId: ctx.callbackQuery.message.message_id
                }
            };

            const prompt = field === 'price'
                ? '📝 <b>พิมพ์ราคาใหม่ (บาท)</b> ส่งมาได้เลยครับ:'
                : `📝 <b>พิมพ์วันที่ใหม่</b> เช่น <code>${DATE_INPUT_EXAMPLE}</code>`;

            const chatPrompt = field === 'price'
                ? '💰 โหมดแก้ไขราคา\nพิมพ์ราคาใหม่เป็นตัวเลขส่งมาในแชทได้เลยครับ เช่น 54 หรือ 54.25'
                : `📅 โหมดแก้ไขวันที่\nพิมพ์วันที่ใหม่ส่งมาในแชทได้เลยครับ เช่น ${DATE_INPUT_EXAMPLE}`;

            await ctx.answerCbQuery(field === 'price' ? 'พิมพ์ราคาใหม่ในแชทได้เลย' : 'พิมพ์วันที่ใหม่ในแชทได้เลย');
            const promptMsg = await ctx.reply(chatPrompt, { reply_to_message_id: ctx.callbackQuery.message.message_id, ...Markup.forceReply() });
            userStates[ctx.chat.id].promptMsgId = promptMsg.message_id;
            await updateInteractiveMessage(ctx, prompt, Markup.inlineKeyboard([
                [Markup.button.callback('🔙 กลับรายละเอียด', `manage_view:${sessionId}:${billId}:${page}`)]
            ]));
        } catch (err) { logger.error('[Bot] Manage Edit Error: %s', err.message); }
    });

    bot.action(/^manage_tag:([a-f0-9]{24}):([^:]+):(\d+)$/i, async (ctx) => {
        try {
            const billId = ctx.match[1];
            const sessionId = ctx.match[2];
            const page = Number(ctx.match[3]);
            await renderManageTagPicker(ctx, sessionId, billId, page);
            await ctx.answerCbQuery();
        } catch (err) { logger.error('[Bot] Manage Tag Picker Error: %s', err.message); }
    });

    bot.action(/^manage_settag:(\d+)$/i, async (ctx) => {
        try {
            const index = Number(ctx.match[1]);
            const state = userStates[ctx.chat.id];
            
            if (!state || !state.tempTags || !state.manageContext) {
                await ctx.answerCbQuery('เซสชั่นหมดอายุ กรุณาเปิดเมนูจัดการใหม่ครับ');
                return;
            }

            const newTag = state.tempTags[index];
            const { billId, manageContext: { sessionId, page } } = state;

            const bill = await Bill.findById(billId).select('shopName tag totalPrice timestamp').lean();
            await Bill.findByIdAndUpdate(billId, { tag: newTag.toUpperCase() });
            // Remember this correction so OCR auto-applies it next time
            if (bill?.shopName) {
                await saveCorrection({ botName: name, shopName: bill.shopName, field: 'tag', correctedValue: newTag, originalValue: bill.tag || '' });
            }
            delete userStates[ctx.chat.id];
            await handleManagedTagUpdateResult(ctx, sessionId, billId, page, newTag, bill, 'callback');
            await ctx.answerCbQuery('อัปเดตหมวดหมู่แล้ว');
        } catch (err) { logger.error('[Bot] Manage Set Tag Error: %s', err.message); }
    });

    bot.action(/^manage_delete:([a-f0-9]{24}):([^:]+):(\d+)$/i, async (ctx) => {
        try {
            const billId = ctx.match[1];
            const sessionId = ctx.match[2];
            const page = Number(ctx.match[3]);

            await deleteBillRecordAndAssets(billId);
            await renderManageList(ctx, sessionId, page, 'ลบรายการเรียบร้อยแล้ว');
            await ctx.answerCbQuery('ลบสำเร็จ');
        } catch (err) { logger.error('[Bot] Manage Delete Error: %s', err.message); }
    });

    bot.action('manage_close', async (ctx) => {
        await ctx.deleteMessage().catch(() => {});
        await ctx.answerCbQuery();
    });

    bot.action('manage_noop', async (ctx) => {
        const state = userStates[ctx.chat.id];
        await ctx.answerCbQuery('พิมพ์ชื่อหมวดใหม่ในแชทได้เลย');

        if (state?.stage === 'editing_bill' && state.field === 'tag') {
            const promptMsg = await ctx.reply('🏷️ โหมดแก้ไขหมวดหมู่\nพิมพ์ชื่อหมวดใหม่ส่งมาในแชทได้เลยครับ เช่น ของกิน, ค่าเดินทาง, SCB', { reply_to_message_id: ctx.callbackQuery.message.message_id, ...Markup.forceReply() });
            userStates[ctx.chat.id].promptMsgId = promptMsg.message_id;
        }
    });

    bot.on('text', async (ctx) => {
        let loadingMsg = null;
        try {
            const chatId = ctx.chat.id;
            const text = ctx.message.text;
            const state = userStates[chatId];

            const normText = normalizeMenuText(text);
            if (normText === 'ดูตามวันที่ในใบเสร็จ') { delete userStates[chatId]; return ctx.reply('📂 เลือกช่วงเวลา:', billMenu); }
            if (normText === 'ดูตามวันที่บันทึก')     { delete userStates[chatId]; return ctx.reply('📂 เลือกช่วงเวลา:', recordMenu); }
            if (normText === 'กลับเมนูหลัก')          { delete userStates[chatId]; return ctx.reply('🏠 เมนูหลัก:', mainMenu); }

            if (['ยกเลิก', 'cancel', '/cancel', 'exit', 'reset', 'ล้างสถานะ'].includes(normText.toLowerCase()) || normText.toLowerCase() === 'ยกเลิก') {
                if (state?.albumQueue?.length) {
                    await advanceAlbumQueue(ctx, state, userStates, { skippedLabel: 'ยกเลิกรายการนี้แล้ว' });
                    return;
                }
                if (state?.promptMsgId) {
                    await ctx.telegram.deleteMessage(chatId, state.promptMsgId).catch(() => {});
                }
                delete userStates[chatId];
                return ctx.reply('⚠️ ล้างสถานะการทำงานเดิมแล้วครับ คุณสามารถพิมพ์คำสั่งใหม่ได้เลย', mainMenu);
            }
            if (normText === 'เทรน AI') {
                return promptSampleCategory(ctx);
            }

            const quickReport = getQuickReportConfig(text);
            if (quickReport) {
                const { filterType, period } = quickReport;
                const report = await getReport(name, period, null, null, filterType);
                const manageSessionId = createManageSession({
                    startDate: report.startDate,
                    endDate: report.endDate,
                    filterType,
                    label: text
                });
                
                const msg = `<b>📊 สรุปรายงาน: ${text}</b>\n` +
                            `<code>————————————————————————</code>\n` +
                            `💰 <b>ยอดรวม:</b> <code>${report.total.toLocaleString()}</code> บาท\n` +
                            `📄 <b>จำนวน:</b> <code>${report.count}</code> รายการ\n` +
                            `<code>————————————————————————</code>`;
                
                const exportBtn = Markup.inlineKeyboard([
                    [Markup.button.callback('📥 ดาวน์โหลด Excel ชุดนี้', `export:${period}:${filterType}`)],
                    [Markup.button.callback('⚙️ จัดการรายการที่พบ', `manage_open:${manageSessionId}`)],
                    [Markup.button.callback('📸 ดูรูปบิลทั้งหมด', `view_all_photos:${manageSessionId}`)],
                    [Markup.button.callback('🧹 ล้างรูปภาพบิล', `manage_cleanup:${manageSessionId}`)]
                ]);
                await ctx.reply(msg, { parse_mode: 'HTML', ...exportBtn });

                runInBackground(async () => {
                    await sendReportFollowUp(chatId, report, filterType, `Spending: ${text}`, {}, null, manageSessionId);
                }, 'Deferred report follow-up failed');
                return;
            }

            if (normText === 'ดาวน์โหลด Excel ทั้งหมด') {
                const bills = await Bill.find({ botName: name, confirmed: true }).sort({ timestamp: -1 });
                await sendExcel(ctx, bills, `all_bills_${name}`);
                return;
            }

            if (state) {
                // If it's an explicit command, auto-cancel the current state
                if (text.startsWith('/')) {
                    delete userStates[chatId];
                } else {
                    if (state.stage === 'awaiting_sample_name') {
                        if (text === '🗑️ ยกเลิก') {
                            delete userStates[chatId];
                            return ctx.reply('ยกเลิกแล้ว', mainMenu);
                        }

                        const tagName = text.trim().toUpperCase();
                        if (!tagName) return ctx.reply('กรุณาพิมพ์ชื่อหมวดหมู่ก่อนครับ');

                        userStates[chatId] = { stage: 'awaiting_sample', tagName };
                        return ctx.reply(`📷 กรุณาส่งรูปตัวอย่างสำหรับหมวดหมู่ <b>${tagName}</b> มาให้หน่อยครับ`, { parse_mode: 'HTML' });
                    }

                    if (state.stage === 'editing_bill') {
                        const { billId, field, manageContext } = state;
                        let update = {};
                        if (field === 'price') {
                            const p = parseFloat(text.replace(/,/g, ''));
                            if (isNaN(p)) return ctx.reply('กรุณากรอกตัวเลข');
                            update = { totalPrice: p };
                        } else if (field === 'date') {
                            const d = parseDate(text);
                            if (!d) return ctx.reply(`รูปแบบผิด (${DATE_INPUT_EXAMPLE})`);
                            update = { timestamp: d };
                        } else if (field === 'tag') {
                            const rawTag = String(text || '').trim();
                            update = { tag: /^[\x00-\x7F]+$/.test(rawTag) ? rawTag.toUpperCase() : rawTag };
                        }

                        const billBeforeUpdate = await Bill.findById(billId).select('shopName tag totalPrice timestamp').lean();
                        await Bill.findByIdAndUpdate(billId, update);
                        // Remember tag corrections for this shop
                        if (field === 'tag' && billBeforeUpdate?.shopName) {
                            await saveCorrection({ botName: name, shopName: billBeforeUpdate.shopName, field: 'tag', correctedValue: update.tag, originalValue: billBeforeUpdate.tag || '' });
                        }
                        const promptMsgId = state.promptMsgId;
                        delete userStates[chatId];

                        if (promptMsgId) {
                            await ctx.telegram.deleteMessage(chatId, promptMsgId).catch(() => {});
                        }

                        if (manageContext) {
                            if (field === 'tag') {
                                await handleManagedTagUpdateResult(
                                    ctx,
                                    manageContext.sessionId,
                                    billId,
                                    manageContext.page,
                                    update.tag,
                                    billBeforeUpdate,
                                    'text',
                                    manageContext.messageId
                                );
                            } else {
                                await renderManageDetailFresh(
                                    ctx.chat.id,
                                    manageContext.sessionId,
                                    billId,
                                    manageContext.page,
                                    formatManageEditNotice(field, billBeforeUpdate, update),
                                    manageContext.messageId
                                );
                            }
                            return;
                        }

                        return ctx.reply(formatEditSuccessMessage(field, billBeforeUpdate, update), mainMenu);
                    }

                if (text === '🗑️ ยกเลิก') {
                    if (state.albumQueue?.length) {
                        await advanceAlbumQueue(ctx, state, userStates, { skippedLabel: 'ยกเลิกรายการนี้แล้ว' });
                        return;
                    }
                    delete userStates[chatId];
                    return ctx.reply('ยกเลิกแล้ว', mainMenu);
                }
                if (state.stage === 'confirm_incomplete_bill') {
                    if (text === '📤 ส่งใหม่ให้ครบทุกหน้า') {
                        if (state.albumQueue?.length) {
                            await ctx.reply('โอเคครับ รายการนี้ขอให้ส่งใหม่ภายหลังได้เลย เดี๋ยวผมไปต่อรายการถัดไปให้ครับ');
                            await advanceAlbumQueue(ctx, state, userStates, { skippedLabel: 'ข้ามรายการที่ต้องส่งใหม่แล้ว' });
                            return;
                        }
                        delete userStates[chatId];
                        return ctx.reply('โอเคครับ กรุณาส่งบิลใหม่ให้ครบทุกหน้าในข้อความเดียวหรืออัลบั้มเดียว แล้วผมจะอ่านให้อีกครั้ง', mainMenu);
                    }

                    if (text === '✅ บันทึกเฉพาะหน้านี้') {
                        state.ocrReview = {
                            ...(state.ocrReview || {}),
                            fields: Array.isArray(state.ocrReview?.fields)
                                ? state.ocrReview.fields.filter((field) => field !== 'document')
                                : [],
                            needsReview: Array.isArray(state.ocrReview?.fields)
                                ? state.ocrReview.fields.some((field) => field !== 'document')
                                : false
                        };
                        await continueBillConfirmationFlow(ctx, state, userStates, mainMenu);
                        return;
                    }

                    return ctx.reply('เลือกได้เลยครับ: ส่งใหม่ให้ครบทุกหน้า หรือบันทึกเฉพาะหน้านี้');
                }

                if (state.stage === 'confirm_category') {
                    const rawChosen = String(text || '').trim();
                    const normalizedChosen = rawChosen === CONFIRM_SUGGESTED_CATEGORY_BUTTON
                        ? String(state.suggestedCategoryText || '').trim()
                        : rawChosen;
                    // Preserve Thai names, uppercase ASCII-only tags
                    const chosenTag = /^[\x00-\x7F]+$/.test(normalizedChosen) ? normalizedChosen.toUpperCase() : normalizedChosen;
                    const allowedTags = new Set([
                        ...(Array.isArray(state.categoryOptions) ? state.categoryOptions : []),
                        state.suggestedCategoryText
                    ].map((tag) => {
                        const t = String(tag || '').trim();
                        return /^[\x00-\x7F]+$/.test(t) ? t.toUpperCase() : t;
                    }).filter(Boolean));

                    if (text === MANUAL_CATEGORY_BUTTON || text === '❌ ไม่ใช่') {
                        await askManualCategory(ctx, state);
                    } else if (allowedTags.has(chosenTag)) {
                        state.tag = chosenTag;
                        if (state.ocrReview?.fields.includes('price')) {
                            if (state.isMultiPage) {
                                await askManualPrice(ctx, state);
                            } else {
                                state.stage = 'confirm_price';
                                await ctx.reply(
                                    `💰 AI แนะนำยอดเงิน: ${Number(state.price || 0).toLocaleString()} บาท\nกดจำนวนเงินด้านล่างเพื่อยืนยันได้เลย\nถ้าต้องการแก้ไข ให้กด "${MANUAL_PRICE_BUTTON}" แล้วพิมพ์ตัวเลขใหม่ในแชท`,
                                    Markup.keyboard([
                                        [state.suggestedPriceText || String(state.price || 0), MANUAL_PRICE_BUTTON],
                                        ['🗑️ ยกเลิก']
                                    ]).oneTime().resize()
                                );
                            }
                        } else if (state.ocrReview?.fields.includes('date') || state.forceDateInput) {
                            await askDate(ctx, state);
                        } else {
                            await finalizeBill(ctx, state, userStates, mainMenu);
                        }
                    } else {
                        state.tag = chosenTag;
                        if (state.ocrReview?.fields.includes('price')) {
                            if (state.isMultiPage) {
                                await askManualPrice(ctx, state);
                            } else {
                                state.stage = 'confirm_price';
                                await ctx.reply(
                                    `💰 AI แนะนำยอดเงิน: ${Number(state.price || 0).toLocaleString()} บาท\nกดจำนวนเงินด้านล่างเพื่อยืนยันได้เลย\nถ้าต้องการแก้ไข ให้กด "${MANUAL_PRICE_BUTTON}" แล้วพิมพ์ตัวเลขใหม่ในแชท`,
                                    Markup.keyboard([
                                        [state.suggestedPriceText || String(state.price || 0), MANUAL_PRICE_BUTTON],
                                        ['🗑️ ยกเลิก']
                                    ]).oneTime().resize()
                                );
                            }
                        } else if (state.ocrReview?.fields.includes('date') || state.forceDateInput) {
                            await askDate(ctx, state);
                        } else {
                            await finalizeBill(ctx, state, userStates, mainMenu);
                        }
                    }
                } else if (state.stage === 'manual_category') {
                    const rawChosen = String(text || '').trim();
                    const chosenTag = /^[\x00-\x7F]+$/.test(rawChosen) ? rawChosen.toUpperCase() : rawChosen;
                    if (!chosenTag) return ctx.reply('กรุณาพิมพ์ชื่อหมวดหมู่ก่อนครับ');
                    state.tag = chosenTag;
                    if (state.ocrReview?.fields.includes('price')) {
                        if (state.isMultiPage) {
                            await askManualPrice(ctx, state);
                        } else {
                            await ctx.reply(
                                `💰 AI แนะนำยอดเงิน: ${Number(state.price || 0).toLocaleString()} บาท\nกดจำนวนเงินด้านล่างเพื่อยืนยันได้เลย\nถ้าต้องการแก้ไข ให้กด "${MANUAL_PRICE_BUTTON}" แล้วพิมพ์ตัวเลขใหม่ในแชท`,
                                Markup.keyboard([
                                    [state.suggestedPriceText || String(state.price || 0), MANUAL_PRICE_BUTTON],
                                    ['🗑️ ยกเลิก']
                                ]).oneTime().resize()
                            );
                            state.stage = 'confirm_price';
                        }
                    } else if (state.ocrReview?.fields.includes('date') || state.forceDateInput) {
                        await askDate(ctx, state);
                    } else {
                        await finalizeBill(ctx, state, userStates, mainMenu);
                    }
                } else if (state.stage === 'confirm_price') {
                    if (text === state.suggestedPriceText || text === '✅ ใช่') {
                        if (state.ocrReview?.fields.includes('date') || state.forceDateInput) await askDate(ctx, state);
                        else await finalizeBill(ctx, state, userStates, mainMenu);
                    } else if (text === MANUAL_PRICE_BUTTON || text === '❌ ไม่ใช่') {
                        await askManualPrice(ctx, state);
                    } else {
                        const p = parsePriceInput(text);
                        if (isNaN(p)) return ctx.reply('กรุณากรอกตัวเลข');
                        state.price = p;
                        if (state.ocrReview?.fields.includes('date') || state.forceDateInput) await askDate(ctx, state);
                        else await finalizeBill(ctx, state, userStates, mainMenu);
                    }
                } else if (state.stage === 'manual_price') {
                    const p = parsePriceInput(text);
                    if (isNaN(p)) return ctx.reply('กรุณากรอกตัวเลข');
                    state.price = p;
                    if (state.ocrReview?.fields.includes('date') || state.forceDateInput) await askDate(ctx, state);
                    else await finalizeBill(ctx, state, userStates, mainMenu);
                } else if (state.stage === 'confirm_date') {
                    if (state.forceDateInput) {
                        const d = parseDate(text);
                        if (!d) return ctx.reply(`รูปแบบผิด (${DATE_INPUT_EXAMPLE})`);
                        state.date = d;
                        state.forceDateInput = false;
                        await finalizeBill(ctx, state, userStates, mainMenu);
                    } else if (text === state.suggestedDateText || text === '✅ ใช่') {
                        await finalizeBill(ctx, state, userStates, mainMenu);
                    } else if (text === MANUAL_DATE_BUTTON || text === '❌ ไม่ใช่') {
                        state.stage = 'manual_date';
                        return ctx.reply(`📅 โหมดแก้ไขวันที่\nกรุณาพิมพ์วันที่ใหม่ในแชท เช่น ${DATE_INPUT_EXAMPLE}`);
                    } else {
                        const d = parseDate(text);
                        if (!d) return ctx.reply(`รูปแบบผิด (${DATE_INPUT_EXAMPLE})`);
                        state.date = d;
                        state.forceDateInput = false;
                        await finalizeBill(ctx, state, userStates, mainMenu);
                    }
                } else if (state.stage === 'manual_date') {
                    const d = parseDate(text);
                    if (!d) return ctx.reply(`รูปแบบผิด (${DATE_INPUT_EXAMPLE})`);
                    state.date = d;
                    state.forceDateInput = false;
                    await finalizeBill(ctx, state, userStates, mainMenu);
                }
                return;
            }
        }

            if (!looksLikeFinancialQuery(text)) {
                return ctx.reply('พิมพ์คำสั่งสรุปยอด เช่น "ยอดวันนี้", "สรุปเดือนนี้" หรือกดเมนูด้านล่างได้เลยครับ', mainMenu);
            }

            loadingMsg = await ctx.reply('⏳ <i>กำลังวิเคราะห์และรวบรวมข้อมูล...</i>', { parse_mode: 'HTML' });
            ctx.sendChatAction('typing').catch(() => {});

            const aiIntent = await parseUserIntent(text, { botName: name });
            if (aiIntent && aiIntent.startDate && aiIntent.endDate) {
                const searchPlan = await buildSearchExecutionPlan(text, aiIntent, { botName: name });
                if (searchPlan?.action === 'clarify') {
                    await ctx.telegram.editMessageText(
                        chatId,
                        loadingMsg.message_id,
                        undefined,
                        `🤔 ${searchPlan.clarification_message}`,
                        { parse_mode: 'HTML' }
                    );
                    return;
                }

                if (searchPlan?.action === 'filter_tag' && searchPlan.tag) {
                    aiIntent.tag = searchPlan.tag.toUpperCase();
                }

                const plannedSearch = buildSearchArtifactsFromPlan(searchPlan);
                let extraQuery = { ...plannedSearch.extraQuery };
                let resolvedTargetLabel = '';
                let resolvedItemLabel = '';
                let searchMatchExplanation = plannedSearch.searchMatchExplanation || '';
                resolvedTargetLabel = plannedSearch.resolvedTargetLabel || '';
                resolvedItemLabel = plannedSearch.resolvedItemLabel || '';

                if (aiIntent.min_price !== null || aiIntent.max_price !== null) {
                    extraQuery.totalPrice = {};
                    if (aiIntent.min_price !== null) extraQuery.totalPrice[`$${aiIntent.min_price_op || 'gte'}`] = aiIntent.min_price;
                    if (aiIntent.max_price !== null) extraQuery.totalPrice[`$${aiIntent.max_price_op || 'lte'}`] = aiIntent.max_price;
                }
                const sortOption = aiIntent.sort_by_price ? { totalPrice: aiIntent.sort_by_price === 'desc' ? -1 : 1 } : null;
                // For sort queries (แพงที่สุด/ถูกที่สุด), limit manage results to top N
                const isSortQuery = Boolean(sortOption);
                const manageLimit = isSortQuery ? 5 : null;

                const filterType = aiIntent.filter_type || 'timestamp';
                const report = await getReport(name, null, aiIntent.startDate, aiIntent.endDate, filterType, aiIntent.tag, extraQuery);
                const manageSessionId = createManageSession({
                    startDate: report.startDate,
                    endDate: report.endDate,
                    filterType,
                    tag: aiIntent.tag || null,
                    shopLabel: resolvedTargetLabel || null,
                    label: aiIntent.summary,
                    extraQuery,
                    sortOption,
                    limit: manageLimit
                });

                let msg = '';

                if (isSortQuery) {
                    // === FAST PATH: Sort queries answered from data directly (no extra AI call) ===
                    const dateField = filterType === 'createdAt' ? 'createdAt' : 'timestamp';
                    const topBills = await Bill.find({
                        botName: name, confirmed: true,
                        [dateField]: { $gte: report.startDate, $lte: report.endDate },
                        ...(aiIntent.tag ? { tag: aiIntent.tag.toUpperCase() } : {}),
                        ...extraQuery
                    }).sort(sortOption).limit(5);

                    if (topBills.length > 0) {
                        const isDesc = aiIntent.sort_by_price === 'desc';
                        const header = isDesc ? '💸 บิลที่แพงที่สุด' : '💰 บิลที่ถูกที่สุด';
                        const lines = topBills.map((b, i) => {
                            const shop = b.shopName || 'ไม่ระบุ';
                            const tag = b.tag || '-';
                            const date = b.timestamp ? new Date(b.timestamp).toLocaleDateString('th-TH') : '-';
                            return `${i + 1}. 🏢 ${shop} | 🏷️ ${tag} | 💰 <b>${Number(b.totalPrice || 0).toLocaleString()}</b> บาท | 📅 ${date}`;
                        });
                        msg = `<b>🤖 ${header}</b>\n` +
                              `<code>————————————————————————</code>\n` +
                              `${lines.join('\n')}\n` +
                              `<code>————————————————————————</code>\n` +
                              `📄 <b>ทั้งหมด:</b> ${report.count} รายการ | 💰 <b>ยอดรวม:</b> ${report.total.toLocaleString()} บาท`;
                    } else {
                        msg = '🤔 ไม่พบบิลในช่วงเวลาที่ระบุครับ';
                    }
                } else if (aiIntent.query_type === 'view' || aiIntent.query_type !== 'summary') {
                    // === FAST PATH: View/lookup queries - show data + inline bill list ===
                    let tagMsg = aiIntent.tag ? ` (หมวดหมู่: ${aiIntent.tag})` : '';
                    if (resolvedTargetLabel) tagMsg += ` (ร้าน: ${resolvedTargetLabel})`;
                    if (resolvedItemLabel) tagMsg += ` (รายการ: ${resolvedItemLabel})`;
                    const fuzzyLine = aiIntent.fuzzyMatchNote ? `${aiIntent.fuzzyMatchNote}\n` : '';
                    const explanationLine = searchMatchExplanation ? `${searchMatchExplanation}\n` : '';

                    let billListLines = '';
                    if (report.count > 0) {
                        const dateField = filterType === 'createdAt' ? 'createdAt' : 'timestamp';
                        const { query: viewQuery, sortOption: viewSort } = buildManageQuery(getManageSession(manageSessionId));
                        const previewBills = await Bill.find(viewQuery)
                            .sort(viewSort || { [dateField]: -1 })
                            .limit(5)
                            .lean();
                        if (previewBills.length > 0) {
                            const billLines = previewBills.map((b, i) => {
                                const shop = b.shopName || 'ไม่ระบุร้าน';
                                const price = Number(b.totalPrice || 0).toLocaleString();
                                const dateVal = filterType === 'createdAt' ? b.createdAt : b.timestamp;
                                const date = dateVal ? new Date(dateVal).toLocaleDateString('th-TH', { timeZone: 'Asia/Bangkok' }) : '-';
                                const tag = b.tag ? ` [${b.tag}]` : '';
                                return `${i + 1}. 🏢 ${shop}${tag} | 💰 ${price} บาท | 📅 ${date}`;
                            });
                            const moreCount = report.count - previewBills.length;
                            billListLines = `\n${billLines.join('\n')}${moreCount > 0 ? `\n<i>...และอีก ${moreCount} รายการ</i>` : ''}`;
                        }
                    }

                    msg = `<b>🤖 AI Summary</b>${tagMsg}\n` +
                                `<code>————————————————————————</code>\n` +
                                `${fuzzyLine}` +
                                `${explanationLine}` +
                                `💬 ${aiIntent.summary}\n` +
                                `💰 <b>ยอดรวม:</b> <code>${report.total.toLocaleString()}</code> บาท\n` +
                                `📄 <b>จำนวน:</b> <code>${report.count}</code> รายการ` +
                                `${billListLines}\n` +
                                `<code>————————————————————————</code>`;
                } else {
                    // === FULL AI PATH: Only "summary" queries get AI analysis ===
                    const { query: manageQuery, sortOption: manageSortOption } = buildManageQuery(getManageSession(manageSessionId));
                    const [breakdown, rawBills] = await Promise.all([
                        getCategoryBreakdown(name, report.startDate, report.endDate, filterType, extraQuery),
                        Bill.find(manageQuery).sort(manageSortOption || { timestamp: -1 }).limit(100)
                    ]);

                    const aiInsight = await generateFinancialInsights(text, rawBills, breakdown, report.count, report.total);
                    
                    if (aiInsight) {
                        msg = `<b>🤖 นักบัญชี AI ของคุณ</b>\n` +
                              `<code>————————————————————————</code>\n` +
                              `${aiInsight}\n` +
                              `<code>————————————————————————</code>`;
                    } else {
                        let tagMsg = aiIntent.tag ? ` (หมวดหมู่: ${aiIntent.tag})` : '';
                        if (resolvedTargetLabel) tagMsg += `${tagMsg ? ' ' : ' '} (ร้าน: ${resolvedTargetLabel})`;
                        if (resolvedItemLabel) tagMsg += `${tagMsg ? ' ' : ' '} (รายการ: ${resolvedItemLabel})`;
                        const fuzzyLine = aiIntent.fuzzyMatchNote ? `${aiIntent.fuzzyMatchNote}\n` : '';
                        const explanationLine = searchMatchExplanation ? `${searchMatchExplanation}\n` : '';
                        msg = `<b>🤖 AI Summary</b>${tagMsg}\n` +
                                    `<code>————————————————————————</code>\n` +
                                    `${fuzzyLine}` +
                                    `${explanationLine}` +
                                    `💬 ${aiIntent.summary}\n` +
                                    `💰 <b>ยอดรวม:</b> <code>${report.total.toLocaleString()}</code> บาท\n` +
                                    `📄 <b>จำนวน:</b> <code>${report.count}</code> รายการ\n` +
                                    `<code>————————————————————————</code>`;
                    }
                }
                
                const manageBtn = Markup.inlineKeyboard([
                    [Markup.button.callback('⚙️ จัดการรายการที่พบ', `manage_open:${manageSessionId}`)],
                    [Markup.button.callback('📸 ดูรูปบิลทั้งหมด', `view_all_photos:${manageSessionId}`)],
                    [Markup.button.callback('🧹 ล้างรูปภาพบิล', `manage_cleanup:${manageSessionId}`)]
                ]);
                
                await ctx.telegram.editMessageText(
                    chatId,
                    loadingMsg.message_id,
                    undefined,
                    msg,
                    { parse_mode: 'HTML', reply_markup: manageBtn.reply_markup }
                );

                runInBackground(async () => {
                    const followUpQuery = aiIntent.tag ? { tag: aiIntent.tag.toUpperCase(), ...extraQuery } : { ...extraQuery };
                    await sendReportFollowUp(chatId, report, filterType, `Summary: ${aiIntent.summary}`, followUpQuery, sortOption, manageSessionId);
                }, 'Deferred AI follow-up failed');
            } else {
                await ctx.telegram.editMessageText(
                    chatId,
                    loadingMsg.message_id,
                    undefined,
                    '🤔 ยังตีความคำขอนี้ไม่ชัดเจนครับ ลองพิมพ์แบบนี้ได้ เช่น "ดูบิลร้าน Lotus เดือนนี้", "สรุปยอดวันนี้", หรือ "หารายการที่มีคำว่า กาแฟ"',
                    { parse_mode: 'HTML' }
                ).catch(async () => {
                    await ctx.reply('🤔 ยังตีความคำขอนี้ไม่ชัดเจนครับ ลองพิมพ์แบบนี้ได้ เช่น "ดูบิลร้าน Lotus เดือนนี้", "สรุปยอดวันนี้", หรือ "หารายการที่มีคำว่า กาแฟ"');
                });
            }
        } catch (error) {
            logger.error('[Bot] Text handler error: %s', error.stack);
            try {
                if (loadingMsg) {
                    await ctx.telegram.editMessageText(ctx.chat.id, loadingMsg.message_id, undefined, `❌ เกิดข้อผิดพลาด: ${error.message}`);
                } else {
                    await ctx.reply(`❌ เกิดข้อผิดพลาด: ${error.message}`);
                }
            } catch (e) {
                await ctx.reply(`❌ เกิดข้อผิดพลาด: ${error.message}`);
            }
        }
    });

    bot.action(/delete:(.*)/, async (ctx) => {
        try {
            await deleteBillRecordAndAssets(ctx.match[1]);
            await ctx.editMessageCaption('🗑️ <b>ลบรายการนี้เรียบร้อยแล้ว</b>', { parse_mode: 'HTML', reply_markup: null });
            await ctx.answerCbQuery('ลบสำเร็จ');
        } catch (err) { logger.error('[Bot] Delete Error: %s', err.message); }
    });

    bot.action(/edit:(.*)/, async (ctx) => {
        try {
            const id = ctx.match[1];
            const keyboard = Markup.inlineKeyboard([
                [Markup.button.callback('💰 แก้ไขราคา', `edit_field:price:${id}`), Markup.button.callback('📅 แก้ไขวันที่', `edit_field:date:${id}`)],
                [Markup.button.callback('🏷️ แก้ไขหมวดหมู่', `edit_field:tag:${id}`)],
                [Markup.button.callback('🔙 ยกเลิก', `manage_cancel`)]
            ]);
            await ctx.editMessageCaption('🔧 <b>โหมดแก้ไข:</b> เลือกข้อมูลที่ต้องการเปลี่ยนด้านล่างครับ', { parse_mode: 'HTML', ...keyboard });
            await ctx.answerCbQuery();
        } catch (err) { logger.error('[Bot] Edit Action Error: %s', err.message); }
    });

    bot.action(/edit_field:(.*):(.*)/, async (ctx) => {
        try {
            const field = ctx.match[1];
            const id = ctx.match[2];

            // Delete any lingering forceReply prompt so Telegram re-scrolls fresh
            const prevStateField = userStates[ctx.chat.id];
            if (prevStateField?.promptMsgId) {
                await ctx.telegram.deleteMessage(ctx.chat.id, prevStateField.promptMsgId).catch(() => {});
            }

            userStates[ctx.chat.id] = { stage: 'editing_bill', billId: id, field, messageId: ctx.callbackQuery.message.message_id };
            
            if (field === 'tag') {
                const breakdown = await getCategoryBreakdown(name, new Date(0), new Date());
                const tags = breakdown.map(b => b.tag).filter(Boolean).slice(0, 10);
                userStates[ctx.chat.id].tagsOptions = tags;
                const buttons = tags.map((t, i) => Markup.button.callback(t, `set_tag:${i}`));
                const keyboard = Markup.inlineKeyboard(buttons, { columns: 2 });
                await ctx.answerCbQuery('พิมพ์หมวดใหม่ในแชทได้เลย');
                const tagPromptMsg = await ctx.reply('🏷️ โหมดแก้ไขหมวดหมู่\nเลือกหมวดจากปุ่มได้เลย หรือพิมพ์ชื่อหมวดใหม่ส่งมาในแชทครับ', { reply_to_message_id: ctx.callbackQuery.message.message_id, ...Markup.forceReply() });
                userStates[ctx.chat.id].promptMsgId = tagPromptMsg.message_id;
                await ctx.editMessageCaption('🏷️ <b>เลือกหมวดหมู่ใหม่:</b> หรือพิมพ์ชื่อใหม่ส่งมาได้เลยครับ', { parse_mode: 'HTML', ...keyboard });
            } else {
                const fieldName = field === 'price' ? 'ราคา (บาท)' : `วันที่ (เช่น ${DATE_INPUT_EXAMPLE})`;
                await ctx.answerCbQuery(field === 'price' ? 'พิมพ์ราคาใหม่ในแชทได้เลย' : 'พิมพ์วันที่ใหม่ในแชทได้เลย');
                const fieldPromptMsg = await ctx.reply(
                    field === 'price'
                        ? '💰 โหมดแก้ไขราคา\nพิมพ์ราคาใหม่เป็นตัวเลขส่งมาในแชทได้เลยครับ เช่น 54 หรือ 54.25'
                        : `📅 โหมดแก้ไขวันที่\nพิมพ์วันที่ใหม่ส่งมาในแชทได้เลยครับ เช่น ${DATE_INPUT_EXAMPLE}`,
                    { reply_to_message_id: ctx.callbackQuery.message.message_id, ...Markup.forceReply() }
                );
                userStates[ctx.chat.id].promptMsgId = fieldPromptMsg.message_id;
                await ctx.editMessageCaption(`📝 <b>พิมพ์${fieldName}</b> ใหม่ส่งมาให้หน่อยครับ:`, { parse_mode: 'HTML' });
                return;
            }
            return;
        } catch (err) { logger.error('[Bot] Edit Field Error: %s', err.message); }
    });

    bot.action(/set_tag:(\d+)/, async (ctx) => {
        try {
            const index = parseInt(ctx.match[1], 10);
            const state = userStates[ctx.chat.id];
            if (!state || state.stage !== 'editing_bill' || !state.tagsOptions) {
                await ctx.answerCbQuery('ข้อมูลหมดอายุ กรุณากดแก้ไขใหม่');
                return;
            }
            const newTag = state.tagsOptions[index];
            const id = state.billId;
            
            const bill = await Bill.findById(id).select('shopName tag totalPrice timestamp').lean();
            await Bill.findByIdAndUpdate(id, { tag: newTag.toUpperCase() });
            // Remember this correction
            if (bill?.shopName) {
                await saveCorrection({ botName: name, shopName: bill.shopName, field: 'tag', correctedValue: newTag, originalValue: bill.tag || '' });
            }
            delete userStates[ctx.chat.id];
            await ctx.editMessageCaption(`✅ <b>อัปเดตเรียบร้อย!</b>\nหมวดหมู่ใหม่: <b>${newTag.toUpperCase()}</b>`, { parse_mode: 'HTML', reply_markup: null });
            await ctx.answerCbQuery();
            await ctx.reply(formatEditSuccessMessage('tag', bill, { tag: newTag.toUpperCase() }));
        } catch (err) { logger.error('[Bot] Set Tag Error: %s', err.message); }
    });

    bot.action('manage_cancel', async (ctx) => {
        await ctx.deleteMessage().catch(() => {});
        await ctx.answerCbQuery();
    });

    bot.action(/export:(.*):(.*)/, async (ctx) => {
        try {
            const period = ctx.match[1];
            const filterType = ctx.match[2];
            const report = await getReport(name, period, null, null, filterType);
            const dateField = filterType === 'createdAt' ? 'createdAt' : 'timestamp';
            const bills = await Bill.find({ botName: name, confirmed: true, [dateField]: { $gte: report.startDate, $lte: report.endDate } }).sort({ [dateField]: -1 });
            await sendExcel(ctx, bills, `report_${period}_${name}`);
            await ctx.answerCbQuery();
        } catch (err) {
            logger.error('[Bot] Export Callback Error: %s', err.message);
        }
    });

    return bot;
}

module.exports = { createBot };
