const Bill = require('./models/Bill');
const fs = require('fs');
const path = require('path');
const { getKnownTags } = require('./utils/tag-cache');
const BANGKOK_TZ = 'Asia/Bangkok';
const BANGKOK_OFFSET_MS = 7 * 60 * 60 * 1000;

function formatBangkokDate(date) {
    if (!date) return 'ไม่ระบุวันที่';
    try {
        return new Date(date).toLocaleString('th-TH', { timeZone: BANGKOK_TZ, year: 'numeric', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
    } catch { return String(date); }
}

function getBangkokDateParts(date = new Date()) {
    const formatter = new Intl.DateTimeFormat('en-CA', {
        timeZone: BANGKOK_TZ,
        year: 'numeric',
        month: '2-digit',
        day: '2-digit'
    });
    const parts = formatter.formatToParts(date);
    const lookup = Object.fromEntries(parts.map((part) => [part.type, part.value]));
    return {
        year: Number(lookup.year),
        month: Number(lookup.month),
        day: Number(lookup.day)
    };
}

function createBangkokBoundary(year, month, day, endOfDay = false) {
    const utcTime = Date.UTC(
        year,
        month - 1,
        day,
        endOfDay ? 23 : 0,
        endOfDay ? 59 : 0,
        endOfDay ? 59 : 0,
        endOfDay ? 999 : 0
    ) - BANGKOK_OFFSET_MS;
    return new Date(utcTime);
}

function createBangkokRangeFromDateStrings(startDateStr, endDateStr) {
    const [startYear, startMonth, startDay] = startDateStr.split('-').map(Number);
    const [endYear, endMonth, endDay] = endDateStr.split('-').map(Number);

    return {
        startDate: createBangkokBoundary(startYear, startMonth, startDay, false),
        endDate: createBangkokBoundary(endYear, endMonth, endDay, true)
    };
}

/**
 * Calculates a financial report for a specific period or date.
 */
async function getReport(botName, period = null, startDateStr = null, endDateStr = null, filterType = 'timestamp', tag = null, extraQuery = {}) {
    let startDate, endDate;
    const dateField = filterType === 'createdAt' ? 'createdAt' : 'timestamp';

    if (startDateStr && endDateStr) {
        ({ startDate, endDate } = createBangkokRangeFromDateStrings(startDateStr, endDateStr));
    } else {
        const now = new Date();
        const today = getBangkokDateParts(now);
        if (period === 'today') {
            startDate = createBangkokBoundary(today.year, today.month, today.day, false);
            endDate = createBangkokBoundary(today.year, today.month, today.day, true);
        } else if (period === 'month') {
            startDate = createBangkokBoundary(today.year, today.month, 1, false);
            // End of the current calendar month (include future-dated bills within this month)
            const lastDayOfMonth = new Date(Date.UTC(today.year, today.month, 0)).getUTCDate(); // day-0 of next month = last day of this month
            endDate = createBangkokBoundary(today.year, today.month, lastDayOfMonth, true);
        } else if (period === 'year') {
            startDate = createBangkokBoundary(today.year, 1, 1, false);
            // End of the current calendar year (include future-dated bills within this year)
            endDate = createBangkokBoundary(today.year, 12, 31, true);
        } else {
            startDate = new Date(0);
            // Extend to end of current year so future-dated bills (e.g. next month) are included
            endDate = createBangkokBoundary(today.year, 12, 31, true);
        }
    }

    const matchQuery = { 
        botName, 
        confirmed: true, 
        [dateField]: { $gte: startDate, $lte: endDate },
        ...extraQuery
    };
    if (tag) matchQuery.tag = tag.toUpperCase();

    const results = await Bill.aggregate([
        { $match: matchQuery },
        { $group: { _id: null, total: { $sum: '$totalPrice' }, count: { $sum: 1 } } }
    ]);
    
    return {
        total: results.length > 0 ? results[0].total : 0,
        count: results.length > 0 ? results[0].count : 0,
        startDate,
        endDate
    };
}

/**
 * Aggregates spending by tag for the given parameters.
 */
async function getCategoryBreakdown(botName, startDate, endDate, filterType = 'timestamp', extraQuery = {}) {
    const dateField = filterType === 'createdAt' ? 'createdAt' : 'timestamp';
    const allTags = await getKnownTags();

    const matchQuery = { 
        botName, confirmed: true, 
        [dateField]: { $gte: startDate, $lte: endDate },
        ...extraQuery
    };

    const dbResults = await Bill.aggregate([
        { $match: matchQuery },
        { $group: { _id: '$tag', total: { $sum: '$totalPrice' } } }
    ]);

    const resultMap = {};
    allTags.forEach(tag => { resultMap[tag] = 0; });
    
    dbResults.forEach(res => {
        const rawTag = res._id || 'OTHER';
        const cleanTag = rawTag.split('_')[0].toUpperCase();
        
        if (resultMap[cleanTag] !== undefined) {
            resultMap[cleanTag] += res.total;
        } else {
            resultMap[cleanTag] = res.total;
        }
    });

    return Object.entries(resultMap)
        .map(([tag, total]) => ({ tag, total }))
        .sort((a, b) => b.total - a.total);
}

/**
 * Sends a collection of bill photos to a Telegram chatId.
 * Multi-page bill pages are always kept together in the same sendMediaGroup chunk.
 */
function getBillPhotoSources(bill) {
    const remoteSources = Array.isArray(bill?.imageUrls)
        ? [...new Set(bill.imageUrls.map((source) => String(source || '').trim()).filter(Boolean))]
        : [];
    if (remoteSources.length > 0) return remoteSources;

    const cloudinaryUrl = String(bill?.cloudinaryUrl || '').trim();
    if (cloudinaryUrl) return [cloudinaryUrl];

    const imageUrl = String(bill?.imageUrl || '').trim();
    if (imageUrl) return [imageUrl];

    const derivedLocalPath = bill?.imagePath
        || (bill?.botName && bill?.fileName ? path.join(process.cwd(), 'data/images', bill.botName, bill.fileName) : null);
    if (derivedLocalPath && fs.existsSync(derivedLocalPath)) {
        return [{ source: derivedLocalPath }];
    }

    const derivedRemoteUrl = bill?.botName && bill?.fileName
        ? `http://upload.eaqdragon.com:82/images/${bill.botName}/${bill.fileName}`
        : null;
    return derivedRemoteUrl ? [derivedRemoteUrl] : [];
}

async function sendBillProofs(telegram, chatId, bills, prependPhoto = null) {
    const validBills = bills
        .map((bill) => ({ bill, sources: getBillPhotoSources(bill) }))
        .filter(({ sources }) => sources.length > 0);
    if (validBills.length === 0 && !prependPhoto) return [];

    // Build per-bill page arrays so we never split a multi-page bill across chunks
    const billPageGroups = validBills.map(({ bill, sources }) => {
        const dateField = bill._filterType === 'createdAt' ? bill.createdAt : bill.timestamp;
        const caption = `💰 ${(bill.totalPrice || 0).toLocaleString()} บาท | 📅 ${formatBangkokDate(dateField || bill.timestamp || bill.createdAt)}`;
        return sources.map((source, index) => ({
            type: 'photo',
            media: source,
            caption: index === 0 ? caption : undefined
        }));
    });

    // Chunk into groups of max 10, but NEVER split a single bill's pages across different chunks
    const chunks = [];
    let currentChunk = [];

    if (prependPhoto) {
        currentChunk.push({
            type: 'photo',
            media: prependPhoto.source,
            caption: prependPhoto.caption || ''
        });
    }

    for (const billPages of billPageGroups) {
        // If adding this bill's pages would exceed 10, flush the current chunk first
        if (currentChunk.length > 0 && currentChunk.length + billPages.length > 10) {
            chunks.push(currentChunk);
            currentChunk = [];
        }
        currentChunk.push(...billPages);
        // Flush if we hit exactly 10 (or exceeded due to a single bill with many pages)
        if (currentChunk.length >= 10) {
            chunks.push(currentChunk);
            currentChunk = [];
        }
    }
    if (currentChunk.length > 0) chunks.push(currentChunk);

    const sentIds = [];
    for (const chunk of chunks) {
        try {
            const msgs = await telegram.sendMediaGroup(chatId, chunk);
            if (Array.isArray(msgs)) {
                msgs.forEach(m => sentIds.push(m.message_id));
            }
        } catch (err) {
            for (const mediaItem of chunk) {
                try {
                    const msg = await telegram.sendPhoto(chatId, mediaItem.media, { caption: mediaItem.caption });
                    if (msg) sentIds.push(msg.message_id);
                } catch (pErr) {}
            }
        }
    }
    return sentIds;
}

/**
 * Sends manageable bills one-by-one with edit/delete buttons.
 */
async function sendManageableBills(ctx, bills) {
    const { Markup } = require('telegraf');
    for (const b of bills) {
        const sources = getBillPhotoSources(b);
        if (sources.length === 0) continue;

        const caption = `🏢 <b>${b.shopName || 'Unknown'}</b>\n` +
                        `💰 <b>ราคา:</b> ${(b.totalPrice || 0).toLocaleString()} บาท\n` +
                        `🏷️ <b>หมวดหมู่:</b> ${b.tag || 'OTHER'}\n` +
                        `📅 <b>วันที่บิล:</b> ${formatBangkokDate(b.timestamp)}\n` +
                        `📝 <b>บันทึกเมื่อ:</b> ${formatBangkokDate(b.createdAt)}`;
        
        const keyboard = Markup.inlineKeyboard([
            [
                Markup.button.callback('✏️ แก้ไข', `edit:${b._id}`),
                Markup.button.callback('🗑️ ลบ', `delete:${b._id}`)
            ]
        ]);

        await ctx.replyWithPhoto(sources[0], {
            caption,
            parse_mode: 'HTML',
            ...keyboard
        });
    }
}

/**
 * Sends or updates a single bill gallery slide.
 */
async function sendGallerySlide(ctx, bills, index, params) {
    const { Markup } = require('telegraf');
    const b = bills[index];
    const sources = getBillPhotoSources(b);
    if (sources.length === 0) {
        return ctx.reply('ไม่พบรูปบิลสำหรับรายการนี้');
    }
    const total = bills.length;
    
    const caption = `<b>🖼️ รายการที่ ${index + 1} / ${total}</b>\n` +
                    `<code>————————————————————————</code>\n` +
                    `🏢 <b>ร้าน:</b> ${b.shopName || 'Unknown'}\n` +
                    `💰 <b>ราคา:</b> ${(b.totalPrice || 0).toLocaleString()} บาท\n` +
                    `🏷️ <b>หมวดหมู่:</b> ${b.tag || 'OTHER'}\n` +
                    `📅 <b>วันที่บิล:</b> ${formatBangkokDate(b.timestamp)}\n` +
                    `📝 <b>บันทึกเมื่อ:</b> ${formatBangkokDate(b.createdAt)}`;

    const navButtons = [];
    if (index > 0) navButtons.push(Markup.button.callback('⬅️ ก่อนหน้า', `gal:${params}:${index - 1}`));
    if (index < total - 1) navButtons.push(Markup.button.callback('ถัดไป ➡️', `gal:${params}:${index + 1}`));

    const keyboard = Markup.inlineKeyboard([
        navButtons,
        [Markup.button.callback('✏️ แก้ไข', `edit:${b._id}`), Markup.button.callback('🗑️ ลบ', `delete:${b._id}`)],
        [Markup.button.callback('🔙 กลับไปหน้ารวม', `manage_cancel`)]
    ]);

    const media = { 
        type: 'photo', 
        media: sources[0], 
        caption, 
        parse_mode: 'HTML' 
    };

    if (ctx.callbackQuery && ctx.callbackQuery.message.photo) {
        return ctx.editMessageMedia(media, keyboard);
    } else {
        return ctx.replyWithPhoto(media.media, { caption, parse_mode: 'HTML', ...keyboard });
    }
}

module.exports = { 
    getReport, 
    getCategoryBreakdown, 
    getBillPhotoSources,
    sendBillProofs, 
    sendManageableBills, 
    sendGallerySlide 
};
