const mongoose = require('mongoose');
const ExcelJS = require('exceljs');
const axios = require('axios');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { Markup } = require('telegraf');
const storage = require('../storage');
const config = require('../config');
const ocr = require('../ocr');
const logger = require('../logger');
const Bill = require('../models/Bill');
const { parseUserIntent } = require('../ai');
const { getReport, sendBillProofs, getBillPhotoSources } = require('../reports');
const { mainMenu, confirmKeyboard, cancelMenu } = require('./menus');
const tracker = require('../utils/tracker');
const { clearKnownTagsCache, getKnownTags } = require('../utils/tag-cache');
const { applyCorrections } = require('../utils/corrections');
const OCR_TARGET_MAX_DIMENSION = 1280;
const DATE_INPUT_EXAMPLE = '08/05/2026 หรือ 08/05/2026 14:30';
const GENERIC_BANK_TAGS = new Set(['SCB', 'KBANK', 'KRUNGTHAI', 'BBL', 'TTB', 'UOB']);
const MEDIA_GROUP_SETTLE_MS = config.mediaGroupSettleMs || 1200;
const CONFIRM_SUGGESTED_CATEGORY_BUTTON = '✅ ใช้หมวดที่ AI แนะนำ';
const MANUAL_CATEGORY_BUTTON = '✏️ พิมพ์หมวดเองในแชท';
const MANUAL_PRICE_BUTTON = '✏️ พิมพ์ยอดใหม่ในแชท';
const MANUAL_DATE_BUTTON = '✏️ พิมพ์วันที่ใหม่ในแชท';

function normalizeReviewField(fieldName) {
    const field = String(fieldName || '').trim().toLowerCase();
    if (['calendar_year', 'year', 'date', 'raw_date_text'].includes(field)) return 'date';
    if (['price', 'total', 'totalprice', 'amount'].includes(field)) return 'price';
    if (['document', 'document_completeness', 'missing_pages', 'page_continuity', 'continuation'].includes(field)) return 'document';
    if (['tag', 'category'].includes(field)) return 'tag';
    if (['shop', 'shopname', 'merchant'].includes(field)) return 'shop';
    if (['items', 'item'].includes(field)) return 'items';
    return field;
}

function buildOcrReviewState(data, parsedDate) {
    const reviewableFields = new Set(['date', 'price', 'document']);
    const uncertainFields = new Set(
        (Array.isArray(data?.uncertain_fields) ? data.uncertain_fields : [])
            .map(normalizeReviewField)
            .filter((field) => field && reviewableFields.has(field))
    );

    if (data?.suggestions && typeof data.suggestions === 'object') {
        Object.entries(data.suggestions).forEach(([fieldName, suggestions]) => {
            if (Array.isArray(suggestions) && suggestions.length > 0) {
                const normalizedField = normalizeReviewField(fieldName);
                if (reviewableFields.has(normalizedField)) {
                    uncertainFields.add(normalizedField);
                }
            }
        });
    }

    if (!parsedDate) uncertainFields.add('date');

    const confidence = typeof data?.confidence_score === 'number' ? data.confidence_score : null;
    const needsReview = uncertainFields.size > 0 || (!parsedDate);

    const labels = {
        date: 'วันที่/ปี',
        price: 'ยอดเงิน',
        document: 'ความครบของบิล',
        tag: 'หมวดหมู่',
        shop: 'ชื่อร้าน',
        items: 'รายการ'
    };

    const fieldLabels = [...uncertainFields]
        .map((field) => labels[field] || field)
        .filter(Boolean);
    const lines = [];

    if (needsReview) {
        if (fieldLabels.length > 0) {
            lines.push(`⚠️ AI ยังไม่มั่นใจเรื่อง ${fieldLabels.join(', ')}`);
        } else {
            lines.push('⚠️ AI ยังไม่มั่นใจบางส่วนของบิลนี้');
        }
    }

    if (typeof data?.confirmation_message === 'string' && data.confirmation_message.trim() && needsReview) {
        lines.push(`💬 ${data.confirmation_message.trim()}`);
    } else if (confidence !== null && confidence < 0.72 && needsReview) {
        lines.push(`💬 ความมั่นใจประมาณ ${Math.round(confidence * 100)}% กรุณาตรวจสอบก่อนบันทึก`);
    }

    return {
        needsReview,
        fields: [...uncertainFields],
        confidence,
        text: lines.join('\n')
    };
}

function isSuspiciousFutureBillDate(parsedDate) {
    if (!(parsedDate instanceof Date) || Number.isNaN(parsedDate.getTime())) return false;

    const now = new Date();
    const allowedFutureMs = 24 * 60 * 60 * 1000;
    return parsedDate.getTime() - now.getTime() > allowedFutureMs;
}

function markSuspiciousDateForReview(data, parsedDate) {
    if (!data || !isSuspiciousFutureBillDate(parsedDate)) return data;

    const uncertainFields = new Set(
        (Array.isArray(data.uncertain_fields) ? data.uncertain_fields : [])
            .map(normalizeReviewField)
            .filter(Boolean)
    );

    uncertainFields.add('date');

    return {
        ...data,
        needs_review: true,
        uncertain_fields: [...uncertainFields],
        confirmation_message: 'วันที่ในบิลมากกว่าวันปัจจุบัน กรุณาตรวจสอบวันที่ก่อนบันทึก'
    };
}

function formatSuggestedPriceValue(price) {
    if (typeof price !== 'number' || Number.isNaN(price)) return '';
    return Number.isInteger(price) ? String(price) : String(price);
}

function buildPriceSuggestionKeyboard(price) {
    const suggestedPrice = formatSuggestedPriceValue(price) || '0';
    return Markup.keyboard([
        [suggestedPrice, MANUAL_PRICE_BUTTON],
        ['🗑️ ยกเลิก']
    ]).oneTime().resize();
}

function buildIncompleteBillKeyboard() {
    return Markup.keyboard([
        ['📤 ส่งใหม่ให้ครบทุกหน้า', '✅ บันทึกเฉพาะหน้านี้'],
        ['🗑️ ยกเลิก']
    ]).oneTime().resize();
}

function shouldForceManualPriceInput(state) {
    return Boolean(
        state
        && state.isMultiPage
        && state.ocrReview?.fields?.includes('price')
    );
}

async function promptPriceReview(ctx, state) {
    if (shouldForceManualPriceInput(state)) {
        state.stage = 'manual_price';
        const pageCount = Number(state.pageCount) > 1 ? state.pageCount : 2;
        await ctx.reply(
            `💰 บิลนี้มี ${pageCount} หน้า\nกรุณาพิมพ์ยอดรวมสุดท้ายจากหน้าสุดท้ายเท่านั้น\nห้ามนำยอดแต่ละหน้ามาบวกกัน และไม่ต้องใช้ยอดจากหน้าแรก\n\nพิมพ์ตัวเลขส่งมาในแชทได้เลย เช่น 54 หรือ 54.25`,
            cancelMenu
        );
        return;
    }

    state.stage = 'confirm_price';
    await ctx.reply(
        `💰 AI แนะนำยอดเงิน: ${Number(state.price || 0).toLocaleString()} บาท\nกดจำนวนเงินด้านล่างเพื่อยืนยันได้เลย\nถ้าต้องการแก้ไข ให้กด "${MANUAL_PRICE_BUTTON}" แล้วพิมพ์ตัวเลขใหม่ในแชท`,
        buildPriceSuggestionKeyboard(Number(state.price || 0))
    );
}

async function promptIncompleteBillReview(ctx, state) {
    state.stage = 'confirm_incomplete_bill';
    const completeness = String(state.documentCompleteness || '').trim().toLowerCase();
    const reason = state.documentIssueReason || (
        completeness === 'missing_previous_page'
            ? 'บิลนี้ดูเหมือนเป็นหน้าต่อจากหน้าก่อนหน้า'
            : completeness === 'missing_next_page'
                ? 'บิลนี้ดูเหมือนยังไม่ครบหน้าสุดท้าย'
                : 'บิลนี้อาจถูกส่งมาไม่ครบทุกหน้า'
    );
    const lines = [
        `⚠️ ${reason}`,
        'ถ้ามีหลายหน้า กรุณาส่งใหม่ให้ครบทุกหน้าในข้อความเดียวหรืออัลบั้มเดียว',
        'ถ้าต้องการบันทึกเฉพาะหน้านี้จริง ๆ กด "บันทึกเฉพาะหน้านี้" ได้ครับ'
    ];

    if (state.ocrRawDateText) {
        lines.push(`🧾 วันที่ที่อ่านได้: ${state.ocrRawDateText}`);
    }

    await ctx.reply(lines.join('\n'), buildIncompleteBillKeyboard());
}

async function continueBillConfirmationFlow(ctx, state, userStates, mainMenu) {
    const chatId = ctx.chat.id;
    userStates[chatId] = state;

    const pendingCategoryReview = state.pendingCategoryReview;
    if (pendingCategoryReview?.needsReview) {
        state.stage = 'confirm_category';
        const categoryHeader = pendingCategoryReview.suggestedTag
            ? `🏷️ AI แนะนำหมวดหมู่: <b>${pendingCategoryReview.suggestedTag}</b>\nกด "${CONFIRM_SUGGESTED_CATEGORY_BUTTON}" เพื่อยืนยันได้เลย\nถ้าต้องการเปลี่ยน ให้เลือกหมวดอื่นหรือกด "${MANUAL_CATEGORY_BUTTON}" แล้วพิมพ์ชื่อหมวดในแชท`
            : `🏷️ AI ยังไม่มั่นใจหมวดหมู่ของบิลนี้\nเลือกหมวดที่ใกล้ที่สุดด้านล่างได้เลย\nหรือกด "${MANUAL_CATEGORY_BUTTON}" แล้วพิมพ์ชื่อหมวดในแชท`;
        await ctx.reply(
            `${categoryHeader}\n🏢 ร้าน: ${state.shopName || 'ไม่ระบุ'}\n🛒 รายการ: ${state.items || 'ไม่ระบุ'}`,
            { parse_mode: 'HTML', ...buildCategorySuggestionKeyboard(pendingCategoryReview.suggestedTag, pendingCategoryReview.optionTags) }
        );
        return;
    }

    if (state.ocrReview?.fields.includes('price')) {
        await promptPriceReview(ctx, state);
        return;
    }

    if (state.ocrReview?.fields.includes('date') || state.forceDateInput) {
        await askDate(ctx, state);
        return;
    }

    await finalizeBill(ctx, state, userStates, mainMenu);
}

function buildDateSuggestionKeyboard(dateText) {
    return Markup.keyboard([
        [dateText],
        [MANUAL_DATE_BUTTON],
        ['🗑️ ยกเลิก']
    ]).oneTime().resize();
}

function normalizeTagDisplay(tag) {
    // Preserve Thai names as-is (trim only). Uppercase only for pure ASCII tags.
    const trimmed = String(tag || '').trim();
    return /^[\x00-\x7F]+$/.test(trimmed) ? trimmed.toUpperCase() : trimmed;
}

function buildCategorySuggestionKeyboard(suggestedTag, knownTags = []) {
    const seen = new Set();
    const normalizedTags = [suggestedTag, ...knownTags]
        .map((tag) => normalizeTagDisplay(tag))
        .filter((tag) => {
            if (!tag || seen.has(tag)) return false;
            seen.add(tag);
            return true;
        });

    const rows = [];
    if (normalizedTags.length > 0 && suggestedTag) {
        rows.push([CONFIRM_SUGGESTED_CATEGORY_BUTTON]);
    }
    for (let i = 0; i < Math.min(normalizedTags.length, 8); i += 2) {
        rows.push(normalizedTags.slice(i, i + 2));
    }
    rows.push([MANUAL_CATEGORY_BUTTON]);
    rows.push(['🗑️ ยกเลิก']);

    return Markup.keyboard(rows).oneTime().resize();
}

function formatSavedBillMessage(state, suffix = '✅ บันทึกแล้ว') {
    const tagText = state.tag ? normalizeTagDisplay(state.tag) : 'OTHER';
    const shopText = state.shopName || 'ไม่ระบุ';
    const itemsText = state.items || 'ไม่ระบุ';
    const dateText = state.date ? state.date.toLocaleString('th-TH') : '-';

    return `🏷️ ประเภท: ${tagText}\n🏢 ร้าน: ${shopText}\n🛒 รายการ: ${itemsText}\n💰 ยอดเงิน: ${Number(state.price || 0).toLocaleString()} บาท\n📅 วันที่: ${dateText}\n${suffix}`;
}

function buildCategoryReviewState(data, currentTag, knownTags = []) {
    const aiSuggestionFields = ['tag', 'category'];
    const suggestedTags = aiSuggestionFields.flatMap((field) => {
        const values = data?.suggestions?.[field];
        return Array.isArray(values) ? values : [];
    })
        .map((value) => normalizeTagDisplay(String(value || '').trim()))
        .filter(Boolean);

    const normalizedCurrentTag = normalizeTagDisplay(String(currentTag || '').trim());
    const customKnownTags = knownTags
        .map((tag) => normalizeTagDisplay(String(tag || '').trim()))
        .filter((tag) => tag && !GENERIC_BANK_TAGS.has(tag.toUpperCase()) && tag.toUpperCase() !== 'OTHER');

    const suggestedTag = suggestedTags[0] || (normalizedCurrentTag && normalizedCurrentTag.toUpperCase() !== 'OTHER' ? normalizedCurrentTag : '');
    
    const isNewTag = normalizedCurrentTag && 
                     normalizedCurrentTag.toUpperCase() !== 'OTHER' && 
                     !customKnownTags.some(t => t.toUpperCase() === normalizedCurrentTag.toUpperCase());

    const isGenericBank = GENERIC_BANK_TAGS.has(normalizedCurrentTag.toUpperCase());

    const shouldAsk = suggestedTags.length > 0
        || !normalizedCurrentTag
        || normalizedCurrentTag.toUpperCase() === 'OTHER'
        || (isGenericBank && customKnownTags.length > 0)
        || isNewTag;

    let text = 'ช่วยตรวจสอบหมวดหมู่ให้หน่อยครับ';
    if (isNewTag) text = 'AI พบหมวดหมู่ใหม่ที่ไม่เคยมีมาก่อน (หรือพิมพ์ผิด) กรุณายืนยันครับ';
    else if (isGenericBank) text = 'บิลนี้ดูเหมือนเป็นสลิปโอนเงินทั่วไป ช่วยระบุหมวดหมู่ที่ชัดเจนขึ้นให้หน่อยครับ';
    else if (!normalizedCurrentTag || normalizedCurrentTag.toUpperCase() === 'OTHER') text = 'AI ไม่แน่ใจว่าบิลนี้คือหมวดหมู่อะไร ช่วยเลือกให้หน่อยครับ';
    else if (suggestedTags.length > 0) text = 'AI มีหลายหมวดหมู่ที่น่าจะเป็นไปได้ ช่วยเลือกให้ตรงที่สุดครับ';

    const seen = new Set();
    const optionTags = [
        suggestedTag,
        ...suggestedTags,
        ...customKnownTags,
        ...(normalizedCurrentTag && normalizedCurrentTag.toUpperCase() !== 'OTHER' ? [normalizedCurrentTag] : [])
    ].filter((tag) => {
        if (!tag || seen.has(tag)) return false;
        seen.add(tag);
        return true;
    });

    return {
        needsReview: shouldAsk,
        suggestedTag,
        optionTags,
        text
    };
}

function hasMeaningfulValue(value) {
    if (value === null || value === undefined) return false;
    const text = String(value).trim().toLowerCase();
    return Boolean(text && !['null', 'n/a', 'na', 'unknown', 'other', '-'].includes(text));
}

function shouldRejectNonReceipt(data, parsedDate, isMultiPage = false) {
    if (!data) {
        return { reject: true, reason: 'ภาพนี้ดูไม่ใช่บิลหรือสลิปที่ระบบรองรับ' };
    }

    const billType = String(data?.bill_type || '').trim().toLowerCase();
    const hasPrice = typeof data?.price === 'number' && data.price > 0;
    const hasDate = Boolean(parsedDate);
    const hasShop = hasMeaningfulValue(data?.shop);
    const hasItems = hasMeaningfulValue(data?.items);
    const hasAnyFinancialContent = hasPrice || hasDate || hasShop || hasItems;

    // For multi-page groups: the first page alone may look "not receipt-like" (no total yet).
    // Only reject if there is truly zero financial content across all pages.
    if (data.is_receipt_like === false) {
        if (isMultiPage && hasAnyFinancialContent) {
            // Partial page — don't reject, the other pages supply the missing context
            return { reject: false, reason: '' };
        }
        return {
            reject: true,
            reason: data?.rejection_reason || 'ภาพนี้ดูไม่ใช่บิลหรือสลิปที่ระบบรองรับ'
        };
    }

    if (billType === 'other' && !hasAnyFinancialContent) {
        return {
            reject: true,
            reason: 'ภาพนี้ไม่เหมือนบิลหรือสลิป จึงยังไม่รับบันทึกครับ'
        };
    }

    return { reject: false, reason: '' };
}

function pickLargestPhotoVariant(photoSizes = []) {
    if (!Array.isArray(photoSizes) || photoSizes.length === 0) return null;
    return photoSizes[photoSizes.length - 1];
}

function pickOcrPhotoVariant(photoSizes = []) {
    if (!Array.isArray(photoSizes) || photoSizes.length === 0) return null;

    const sorted = [...photoSizes].sort((a, b) => {
        const aSize = Math.max(a.width || 0, a.height || 0);
        const bSize = Math.max(b.width || 0, b.height || 0);
        return aSize - bSize;
    });

    return sorted.find((photo) => Math.max(photo.width || 0, photo.height || 0) >= OCR_TARGET_MAX_DIMENSION)
        || sorted[sorted.length - 1];
}

async function fetchTelegramPhotoBuffer(ctx, photo) {
    const file = await ctx.telegram.getFile(photo.file_id);
    const url = `https://api.telegram.org/file/bot${ctx.telegram.token}/${file.file_path}`;
    const response = await axios.get(url, { responseType: 'arraybuffer' });
    return Buffer.from(response.data);
}

async function handlePhoto(ctx, name, userStates, mediaGroups) {
    tracker.startTask();
    const chatId = ctx.chat.id;
    const largestPhoto = pickLargestPhotoVariant(ctx.message.photo);
    const ocrPhoto = pickOcrPhotoVariant(ctx.message.photo) || largestPhoto;
    const mediaGroupId = ctx.message.media_group_id;
    const userCaption = ctx.message.caption ? ctx.message.caption.trim() : '';

    try {
        const buffer = await fetchTelegramPhotoBuffer(ctx, largestPhoto);
        const ocrBuffer = ocrPhoto.file_id === largestPhoto.file_id
            ? buffer
            : await fetchTelegramPhotoBuffer(ctx, ocrPhoto);
        const imageHash = crypto.createHash('md5').update(buffer).digest('hex');

        // Duplicate Detection for SINGLE photos only (not in media group)
        // For media groups, we do duplicate checking at the group level below,
        // so we don't abort the whole group just because one page was seen before.
        if (!mediaGroupId) {
            const existing = await Bill.findOne({ imageHash, botName: name });
            if (existing) return ctx.reply('⚠️ บิลนี้ถูกบันทึกไปแล้ว');
        }

        if (mediaGroupId) {
            if (!mediaGroups.has(mediaGroupId)) {
                mediaGroups.set(mediaGroupId, { images: [], timer: null, caption: userCaption });
                ctx.reply('📥 กำลังรับกลุ่มรูปภาพ...');
            } else if (userCaption) {
                // In case the caption arrives on a subsequent image in the group
                mediaGroups.get(mediaGroupId).caption = userCaption;
            }
            const group = mediaGroups.get(mediaGroupId);
            group.images.push({ buffer, ocrBuffer, imageHash });

            if (group.timer) clearTimeout(group.timer);
            group.timer = setTimeout(async () => {
                tracker.startTask();
                try {
                    const totalImages = group.images.length;
                    
                    const msg = await ctx.reply(`⚙️ AI กำลังตรวจสอบความเชื่อมโยงของรูปภาพ ${totalImages} รูป...`);
                    
                    // Use smaller display buffers for classification (saves tokens), full OCR buffers only for extraction
                    const classifyBuffers = group.images.map(img => img.buffer);
                    const classification = await ocr.classifyMediaGroup(classifyBuffers);
                    await ctx.deleteMessage(msg.message_id).catch(() => {});
                    
                    let groups = [];
                    if (classification && Array.isArray(classification.groups)) {
                        groups = classification.groups;
                        logger.info('[MediaGroup] AI classified %d images into %d groups: %s (reason: %s)', totalImages, groups.length, JSON.stringify(groups), classification.reasoning || '-');
                    } else {
                        groups = totalImages === 2
                            ? [[0, 1]]
                            : group.images.map((_, i) => [i]);
                        logger.warn('[MediaGroup] Classification failed, using %s fallback', totalImages === 2 ? 'merge-first for 2-page album' : 'per-image split');
                    }

                    await ctx.reply(`⚙️ กำลังประมวลผลบิลจำนวน ${groups.length} รายการ (จากทั้งหมด ${totalImages} รูป)...`);

                    let success = 0;
                    let queue = [];
                    let rejectedCount = 0;
                    let successSummaries = [];
                    const knownTags = await getKnownTags(); // fetch once, reuse for all groups
                    const groupCaption = group.caption || '';

                    // Process all groups in PARALLEL for maximum speed
                    const groupResults = await Promise.all(groups.map(async (indices) => {
                        if (!Array.isArray(indices) || indices.length === 0) return null;
                        const subGroupImages = indices.map(idx => group.images[idx]).filter(Boolean);
                        if (subGroupImages.length === 0) return null;

                        const isMultiPage = subGroupImages.length > 1;
                        const primaryImg = subGroupImages[0];
                        const allHashes = subGroupImages.map(img => img.imageHash).filter(Boolean);

                        // Group-level duplicate check: if ANY page of this group was seen before, skip the whole group
                        if (allHashes.length > 0) {
                            const dupExists = await Bill.findOne({
                                botName: name,
                                $or: [
                                    { imageHash: { $in: allHashes } },
                                    { imageHashes: { $elemMatch: { $in: allHashes } } }
                                ]
                            });
                            if (dupExists) {
                                logger.info('[MediaGroup] Skipping group [%s] — duplicate detected (matched hash)', indices.join(','));
                                return { rejected: true, isDuplicate: true };
                            }
                        }

                        logger.info('[MediaGroup] Processing group [%s] (%s)', indices.join(','), isMultiPage ? `multi-page: ${subGroupImages.length} pages` : 'single');

                        const billId = new mongoose.Types.ObjectId();
                        const fileName = `${billId}.jpg`;

                        // Run OCR + file save + cloudinary uploads ALL in parallel
                        const ocrBuffers = isMultiPage
                            ? subGroupImages.map(img => img.ocrBuffer || img.buffer)
                            : (primaryImg.ocrBuffer || primaryImg.buffer);

                        const [data, localPath, cloudinaryUrls] = await Promise.all([
                            ocr.extractBillInfo(ocrBuffers, groupCaption),
                            storage.saveLocally(primaryImg.buffer, name, fileName),
                            Promise.all(subGroupImages.map((img, index) => {
                                const subId = index === 0 ? billId.toString() : `${billId}_${index}`;
                                return storage.uploadToCloudinary(img.buffer, name, subId)
                                    .then((res) => (res ? res.secure_url : null))
                                    .catch(() => null);
                            }))
                        ]);

                        if (!data) {
                            logger.warn('[MediaGroup] OCR returned no data for group [%s]', indices.join(','));
                            return { rejected: true };
                        }

                        logger.info('[MediaGroup] OCR result for [%s]: shop=%s price=%s is_receipt_like=%s bill_type=%s',
                            indices.join(','), data.shop, data.price, data.is_receipt_like, data.bill_type);

                        const date = parseDate(data.date);
                        const reviewedData = markSuspiciousDateForReview(data, date);
                        const rejection = shouldRejectNonReceipt(data, date, isMultiPage);
                        if (rejection.reject) {
                            logger.warn('[MediaGroup] Rejected group [%s]: %s', indices.join(','), rejection.reason);
                            return { rejected: true };
                        }

                        const categoryReview = buildCategoryReviewState(reviewedData, reviewedData.tag, knownTags);
                        const reviewState = buildOcrReviewState(reviewedData, date);

                        const primaryUrl = cloudinaryUrls[0] || `http://upload.eaqdragon.com:82/images/${name}/${fileName}`;
                        const validUrls = cloudinaryUrls.filter(url => url);
                        if (validUrls.length === 0) validUrls.push(primaryUrl);

                        const price = reviewedData.price || 0;
                        const billState = {
                            _id: billId, botName: name, imagePath: localPath, fileName,
                            price, date, stage: 'confirm_data', imageUrl: primaryUrl,
                            imageUrls: validUrls,
                            isMultiPage,
                            pageCount: subGroupImages.length,
                            shopName: reviewedData.shop, items: reviewedData.items, tag: reviewedData.tag,
                            ocrRawDateText: reviewedData.raw_date_text || reviewedData.date,
                            documentCompleteness: reviewedData.document_completeness,
                            documentIssueReason: reviewedData.confirmation_message || '',
                            imageHash: primaryImg.imageHash,        // primary page hash
                            imageHashes: allHashes,                  // ALL page hashes for future duplicate checks
                            cloudinaryUrl: cloudinaryUrls[0] || null, ocrText: JSON.stringify(reviewedData)
                        };

                        return { billState, categoryReview, reviewState, price, primaryUrl, billId, indices };
                    }));

                    // Process results sequentially (DB writes + queue order must be deterministic)
                    for (const result of groupResults) {
                        if (!result) continue;
                        if (result.rejected) {
                            if (result.isDuplicate) {
                                await ctx.reply('⚠️ บิลนี้ถูกบันทึกไปแล้ว (ตรวจพบซ้ำในกลุ่มรูปภาพ)');
                            } else {
                                rejectedCount++;
                            }
                            continue;
                        }

                        const { billState, categoryReview, reviewState, price, primaryUrl, billId, indices } = result;

                        if (categoryReview.needsReview || reviewState.needsReview) {
                            queue.push({ billState, categoryReview, reviewState });
                            continue;
                        }

                        await new Bill({
                            ...billState,
                            totalPrice: price,
                            timestamp: billState.date || new Date(),
                            confirmed: true,
                            imageUrl: primaryUrl
                        }).save();
                        logger.info('[MediaGroup] Saved bill %s (group [%s]) price=%s', billId, indices.join(','), price);
                        success++;
                        successSummaries.push(formatSavedBillMessage(billState, ''));
                    }

                    mediaGroups.delete(mediaGroupId);

                    if (success > 0) {
                        const joinedSummaries = successSummaries.join('\n-----------------\n');
                        await ctx.reply(`✅ บันทึกสำเร็จ ${success} รายการ\n-----------------\n${joinedSummaries}`);
                    }
                    
                    if (queue.length > 0) {
                        queue.sort((left, right) => {
                            const leftNeedsDocumentReview = left?.reviewState?.fields?.includes('document') ? 1 : 0;
                            const rightNeedsDocumentReview = right?.reviewState?.fields?.includes('document') ? 1 : 0;
                            return leftNeedsDocumentReview - rightNeedsDocumentReview;
                        });
                        await ctx.reply(`🔍 พบ ${queue.length} รายการที่ต้องการการยืนยัน... กำลังเริ่มตรวจสอบทีละรายการครับ`);
                        const first = queue.shift();
                        first.billState.albumQueue = queue;
                        await triggerSequentialReview(ctx, first.billState, first.categoryReview, first.reviewState, userStates);
                    }
                    
                    if (rejectedCount > 0) {
                        await ctx.reply(`🚫 มี ${rejectedCount} รายการที่ดูไม่ใช่บิลหรือสลิป ระบบจึงไม่รับบันทึกครับ`);
                    }
                } catch(e) {
                    logger.error("Group processing error: %s", e.message);
                } finally {
                    tracker.endTask();
                }
            }, MEDIA_GROUP_SETTLE_MS);
            return;
        }

        // Single Photo Logic
        const billId = new mongoose.Types.ObjectId();
        const fileName = `${billId}.jpg`;
        const localPath = await storage.saveLocally(buffer, name, fileName);

        await ctx.reply('🔍 ตรวจสอบบิล...');
        const uploadPromise = storage.uploadToCloudinary(buffer, name, billId.toString())
            .then((res) => (res ? res.secure_url : null))
            .catch(() => null);
        const data = await ocr.extractBillInfo(ocrBuffer || buffer, userCaption);
        if (!data) return ctx.reply('❌ ไม่สามารถอ่านข้อมูลได้');
        const date = parseDate(data.date);
        const reviewedData = markSuspiciousDateForReview(data, date);
        const rejection = shouldRejectNonReceipt(reviewedData, date);
        if (rejection.reject) {
            return ctx.reply(`🚫 ${rejection.reason}`);
        }
        const cloudinaryUrl = await uploadPromise;

        const price = reviewedData.price || 0;
        // Apply learned corrections for this shop before anything else
        const { data: correctedData, correctionApplied } = await applyCorrections(name, reviewedData);
        // Preserve tag as returned from AI (may be Thai), fallback to OTHER
        const rawTag = String(correctedData.tag || 'OTHER').trim();
        const tag = normalizeTagDisplay(rawTag);
        const knownTags = await getKnownTags();
        let categoryReview = buildCategoryReviewState(correctedData, tag, knownTags);
        // Trust a stored correction — no need to ask user to confirm category again
        if (correctionApplied) {
            categoryReview = { needsReview: false, suggestedTag: tag, optionTags: [tag] };
        }
        const reviewState = buildOcrReviewState(correctedData, date);
        const rawDateText = correctedData.raw_date_text || correctedData.date || null;

        const billState = { 
            _id: billId, botName: name, fileName, imagePath: localPath,
            price, date, shopName: correctedData.shop, items: correctedData.items, tag, 
            ocrText: JSON.stringify(correctedData), cloudinaryUrl, stage: 'confirm_price', imageHash,
            isMultiPage: false,
            pageCount: 1,
            ocrReview: reviewState,
            ocrRawDateText: rawDateText,
            documentCompleteness: correctedData.document_completeness,
            documentIssueReason: correctedData.confirmation_message || '',
            forceDateInput: !date,
            suggestedPriceText: formatSuggestedPriceValue(price),
            suggestedDateText: correctedData.date || '',
            suggestedCategoryText: categoryReview.suggestedTag || tag || '',
            categoryOptions: categoryReview.optionTags || [],
            pendingCategoryReview: categoryReview
        };

        if (reviewState.fields.includes('document')) {
            userStates[chatId] = billState;
            await promptIncompleteBillReview(ctx, billState);
            return;
        }

        const tagDisplay = tag !== 'OTHER' ? `🏷️ ประเภท: ${normalizeTagDisplay(tag)}\n` : '';
        if (categoryReview.needsReview) {
            userStates[chatId] = billState;
            billState.stage = 'confirm_category';
            const categoryHeader = categoryReview.suggestedTag
                ? `🏷️ AI แนะนำหมวดหมู่: <b>${categoryReview.suggestedTag}</b>\n(กดปุ่มด้านล่างเพื่อยืนยัน หรือพิมพ์ชื่อภาษาไทยถ้าต้องการตั้งชื่อเอง)`
                : '🏷️ AI ยังไม่มั่นใจหมวดหมู่ของบิลนี้\n(เลือกหมวดที่มีอยู่ หรือพิมพ์ชื่อภาษาไทยเพื่อสร้างใหม่)';
            await ctx.reply(
                `${categoryHeader}\n🏢 ร้าน: ${correctedData.shop || 'ไม่ระบุ'}\n🛒 รายการ: ${correctedData.items || 'ไม่ระบุ'}`,
                { parse_mode: 'HTML', ...buildCategorySuggestionKeyboard(categoryReview.suggestedTag, categoryReview.optionTags) }
            );
            return;
        }

        if (!reviewState.needsReview) {
            const url = cloudinaryUrl || `http://upload.eaqdragon.com:82/images/${name}/${fileName}`;
            const bill = await new Bill({
                ...billState,
                totalPrice: billState.price,
                timestamp: billState.date || new Date(),
                confirmed: true,
                imageUrl: url
            }).save();
            
            const isNewTag = await checkIsNewTagForSample(billState.tag);
            if (isNewTag && billState.imagePath && fs.existsSync(billState.imagePath)) {
                await ctx.reply(formatSavedBillMessage(billState, '✅ บันทึกอัตโนมัติแล้ว'), mainMenu);
                const trainKeyboard = Markup.inlineKeyboard([
                    [Markup.button.callback('✅ บันทึกเป็นตัวอย่าง', `train_new_tag:${bill._id}`)]
                ]);
                await ctx.reply(`🆕 พบหมวดหมู่ใหม่: <b>${billState.tag}</b>\nต้องการใช้บิลนี้เป็นตัวอย่างสอน AI ไหมครับ?`, { parse_mode: 'HTML', ...trainKeyboard });
            } else {
                await ctx.reply(formatSavedBillMessage(billState, '✅ บันทึกอัตโนมัติแล้ว'), mainMenu);
            }
            return;
        }

        userStates[chatId] = billState;

        if (reviewState.fields.includes('price')) {
            const reviewHeader = `${reviewState.text}\n${rawDateText ? `🧾 วันที่ที่อ่านได้: ${rawDateText}\n` : ''}\n`;
            await ctx.reply(`${reviewHeader}${tagDisplay}🏢 ร้าน: ${data.shop}\n🛒 รายการ: ${data.items}`);
            await promptPriceReview(ctx, billState);
            return;
        }

        await askDate(ctx, billState);

    } catch (err) {
        logger.error('[Handler] Photo Error: %s', err.message);
        ctx.reply('❌ เกิดข้อผิดพลาดในการประมวลผลรูปภาพ');
    } finally {
        tracker.endTask();
    }
}

async function sendExcel(ctx, bills, fileName) {
    const workbook = new ExcelJS.Workbook();
    const worksheet = workbook.addWorksheet('Bills');
    worksheet.columns = [
        { header: 'วันที่ (ในบิล)', key: 'date', width: 20 },
        { header: 'วันที่บันทึก', key: 'created', width: 20 },
        { header: 'หมวดหมู่/Tag', key: 'tag', width: 15 },
        { header: 'ร้านค้า', key: 'shop', width: 25 },
        { header: 'รายการ', key: 'items', width: 40 },
        { header: 'ยอดเงิน (บาท)', key: 'price', width: 15 },
        { header: 'ลิงก์รูปภาพ', key: 'url', width: 50 }
    ];
    bills.forEach(b => worksheet.addRow({ 
        date: b.timestamp.toLocaleString('th-TH'), 
        created: b.createdAt ? b.createdAt.toLocaleString('th-TH') : '',
        tag: b.tag || 'OTHER',
        shop: b.shopName || 'Unknown',
        items: b.items || 'N/A',
        price: b.totalPrice, 
        url: b.imageUrl || 'N/A' 
    }));
    const buffer = await workbook.xlsx.writeBuffer();
    await ctx.replyWithDocument({ source: buffer, filename: `${fileName}.xlsx` });
}

async function checkIsNewTagForSample(tag) {
    const trimmedTag = String(tag || '').trim();
    if (!trimmedTag || trimmedTag.toUpperCase() === 'OTHER') return false;

    const sampleDir = path.join(process.cwd(), 'samplebills');
    try {
        const files = fs.existsSync(sampleDir) ? fs.readdirSync(sampleDir) : [];
        const tagKey = trimmedTag.toUpperCase();
        return !files.some(
            (f) => path.parse(f).name.split('_')[0].toUpperCase() === tagKey
        );
    } catch (err) {
        return false;
    }
}

async function advanceAlbumQueue(ctx, state, userStates, options = {}) {
    const queue = Array.isArray(state?.albumQueue) ? state.albumQueue : [];
    const skippedLabel = String(options.skippedLabel || '').trim();

    if (queue.length > 0) {
        const nextTask = queue.shift();
        nextTask.billState.albumQueue = queue;
        const remaining = nextTask.billState.albumQueue.length;
        const lead = skippedLabel ? `⏭️ ${skippedLabel}` : '⏭️ ข้ามรายการนี้แล้ว';
        const suffix = remaining > 0
            ? `มาดูรายการถัดไปครับ (เหลืออีก ${remaining} รายการในคิว)`
            : 'มาดูรายการสุดท้ายในอัลบั้มนี้ครับ';

        await ctx.reply(`${lead} ${suffix}`.trim());
        await triggerSequentialReview(ctx, nextTask.billState, nextTask.categoryReview, nextTask.reviewState, userStates);
        return true;
    }

    delete userStates[ctx.chat.id];
    return false;
}

async function finalizeBill(ctx, state, userStates, mainMenu) {
    const url = state.cloudinaryUrl || `http://upload.eaqdragon.com:82/images/${state.botName}/${state.fileName}`;
    const bill = await new Bill({ ...state, totalPrice: state.price, timestamp: state.date || new Date(), confirmed: true, imageUrl: url }).save();
    
    const isNewTag = await checkIsNewTagForSample(state.tag);
    if (isNewTag && state.imagePath && fs.existsSync(state.imagePath)) {
        await ctx.reply(formatSavedBillMessage(state, '✅ บันทึกแล้ว'), mainMenu);
        const trainKeyboard = Markup.inlineKeyboard([
            [Markup.button.callback('✅ บันทึกเป็นตัวอย่าง', `train_new_tag:${bill._id}`)]
        ]);
        await ctx.reply(`🆕 พบหมวดหมู่ใหม่: <b>${state.tag}</b>\nต้องการใช้บิลนี้เป็นตัวอย่างสอน AI ไหมครับ?`, { parse_mode: 'HTML', ...trainKeyboard });
    } else {
        await ctx.reply(formatSavedBillMessage(state, '✅ บันทึกแล้ว'), mainMenu);
    }

    if (!(await advanceAlbumQueue(ctx, state, userStates))) {
        delete userStates[ctx.chat.id];
    }
}

async function handleTrainNewTagAction(ctx) {
    try {
        const billId = ctx.match[1];
        
        const bill = await Bill.findById(billId);
        if (!bill) {
            await ctx.answerCbQuery('ไม่พบรูปภาพ หรือรูปถูกลบไปแล้ว');
            return ctx.editMessageText(`⚠️ ไม่สามารถบันทึกตัวอย่างได้ เนื่องจากไม่พบข้อมูลบิล`, { parse_mode: 'HTML' });
        }
        
        const tag = bill.tag;

        if (!bill.imagePath || !fs.existsSync(bill.imagePath)) {
            await ctx.answerCbQuery('ไม่พบรูปภาพ หรือรูปถูกลบไปแล้ว');
            return ctx.editMessageText(`⚠️ ไม่สามารถบันทึกตัวอย่างสำหรับ <b>${tag}</b> ได้ เนื่องจากไม่พบรูปภาพ`, { parse_mode: 'HTML' });
        }

        const buffer = fs.readFileSync(bill.imagePath);
        await storage.saveSample(buffer, tag);
        clearKnownTagsCache();
        
        await ctx.answerCbQuery('บันทึกตัวอย่างสำเร็จ');
        await ctx.editMessageText(`✅ บันทึกบิลนี้เป็นตัวอย่างสำหรับหมวดหมู่ <b>${tag}</b> เรียบร้อยแล้ว!\n🤖 AI จะเรียนรู้จากบิลนี้ในครั้งต่อไปครับ`, { parse_mode: 'HTML' });
    } catch (err) {
        logger.error('[Handler] Train New Tag Error: %s', err.message);
        await ctx.answerCbQuery('เกิดข้อผิดพลาด');
    }
}

async function askManualPrice(ctx, state) {
    state.stage = 'manual_price';
    if (state?.isMultiPage) {
        const pageCount = Number(state.pageCount) > 1 ? state.pageCount : 2;
        await ctx.reply(
            `💰 โหมดแก้ไขยอดเงิน\nบิลนี้มี ${pageCount} หน้า กรุณาพิมพ์ยอดรวมสุดท้ายจากหน้าสุดท้าย เช่น 54 หรือ 54.25\nห้ามนำยอดแต่ละหน้ามาบวกกัน และไม่ต้องใช้ยอดจากหน้าแรก\n\nพิมพ์ตัวเลขใหม่ส่งมาในแชทได้เลย`,
            cancelMenu
        );
        return;
    }

    await ctx.reply('💰 โหมดแก้ไขยอดเงิน\nกรุณาพิมพ์ยอดเงินใหม่ในแชท เช่น 54 หรือ 54.25', cancelMenu);
}

async function askManualCategory(ctx, state) {
    state.stage = 'manual_category';
    await ctx.reply('🏷️ โหมดแก้ไขหมวดหมู่\nกรุณาพิมพ์ชื่อหมวดหมู่ใหม่ในแชท เช่น ของกิน, SCB, วิลล่ามาร์เก็ต', cancelMenu);
}

async function askDate(ctx, state) {
    state.stage = 'confirm_date';
    const reviewLines = [];

    if (state.ocrReview?.needsReview && state.ocrReview.fields.includes('date')) {
        reviewLines.push('⚠️ AI ยังไม่มั่นใจวันที่/ปีของบิลนี้ กรุณาตรวจสอบก่อนบันทึก');
    }
    if (state.ocrRawDateText) {
        reviewLines.push(`🧾 วันที่ที่อ่านได้: ${state.ocrRawDateText}`);
    }
    if (state.forceDateInput) {
        reviewLines.push(`📅 กรุณาพิมพ์วันที่ในบิลใหม่ในแชท เช่น ${DATE_INPUT_EXAMPLE}`);
        state.stage = 'manual_date';
        await ctx.reply(reviewLines.join('\n'), cancelMenu);
        return;
    }

    const dateStr = state.date ? state.date.toLocaleString('th-TH') : 'ยังไม่ระบุ';
    state.suggestedDateText = state.suggestedDateText || (state.date ? `${padDateNumber(state.date.getDate())}/${padDateNumber(state.date.getMonth() + 1)}/${state.date.getFullYear()} ${padDateNumber(state.date.getHours())}:${padDateNumber(state.date.getMinutes())}` : '');
    const reviewPrefix = reviewLines.length > 0 ? `${reviewLines.join('\n')}\n\n` : '';
    await ctx.reply(
        `${reviewPrefix}📅 AI แนะนำวันที่: ${dateStr}\nกดวันที่ด้านล่างเพื่อยืนยันได้เลย\nถ้าต้องการแก้ไข ให้กด "${MANUAL_DATE_BUTTON}" แล้วพิมพ์วันที่ใหม่ในแชท`,
        buildDateSuggestionKeyboard(state.suggestedDateText || dateStr)
    );
}

function padDateNumber(value) {
    return String(value).padStart(2, '0');
}

function parseDate(str) {
    if (!str) return null;
    const parts = str.match(/^\s*(\d{1,2})[/-](\d{1,2})[/-](\d{4})(?:\s+(\d{1,2}):(\d{2}))?\s*$/);
    if (!parts) return null;

    let year = Number(parts[3]);
    if (year >= 2400) {
        year -= 543;
    }

    const month = Number(parts[2]);
    const day = Number(parts[1]);
    const hour = parts[4] !== undefined ? Number(parts[4]) : 0;
    const minute = parts[5] !== undefined ? Number(parts[5]) : 0;

    if ([year, month, day, hour, minute].some((value) => Number.isNaN(value))) return null;
    if (month < 1 || month > 12 || day < 1 || day > 31 || hour < 0 || hour > 23 || minute < 0 || minute > 59) return null;

    const date = new Date(year, month - 1, day, hour, minute);
    if (
        date.getFullYear() !== year
        || date.getMonth() !== month - 1
        || date.getDate() !== day
        || date.getHours() !== hour
        || date.getMinutes() !== minute
    ) {
        return null;
    }

    return date;
}

async function handleSamplePhoto(ctx, userStates) {
    const chatId = ctx.chat.id;
    const state = userStates[chatId];
    if (!state || state.stage !== 'awaiting_sample') return;

    const photo = pickOcrPhotoVariant(ctx.message.photo) || pickLargestPhotoVariant(ctx.message.photo);
    try {
        const buffer = await fetchTelegramPhotoBuffer(ctx, photo);

        await storage.saveSample(buffer, state.tagName);
        clearKnownTagsCache();
        delete userStates[chatId];
        await ctx.reply(`✅ เพิ่มตัวอย่างหมวดหมู่ <b>${state.tagName.toUpperCase()}</b> เรียบร้อยแล้ว!\n🤖 ตอนนี้ AI รู้จักรูปแบบบิลนี้แล้วครับ`, { parse_mode: 'HTML', ...mainMenu });
    } catch (err) {
        logger.error('[Handler] Sample Photo Error: %s', err.message);
        ctx.reply('❌ เกิดข้อผิดพลาดในการบันทึกตัวอย่าง');
    }
}

async function sendReviewBillPhotos(telegram, chatId, billState) {
    const sources = getBillPhotoSources({
        imageUrl: billState.imageUrl,
        imageUrls: billState.imageUrls,
        imagePath: billState.imagePath
    });

    if (sources.length === 0) return;

    const caption = `🖼️ รูปภาพสำหรับตรวจสอบ\n💰 ${Number(billState.price || 0).toLocaleString()} บาท | 📅 ${(billState.date || new Date()).toLocaleString('th-TH', { timeZone: 'Asia/Bangkok' })}`;

    const withTimeout = (promise, ms = 12000) => Promise.race([
        promise,
        new Promise((_, reject) => setTimeout(() => reject(new Error('review photo timeout')), ms))
    ]);

    if (sources.length === 1) {
        // Single page — just sendPhoto
        await withTimeout(telegram.sendPhoto(chatId, sources[0], { caption }));
        return;
    }

    // Multi-page — send as a single media group (album) so user sees all pages together
    const mediaGroup = sources.map((source, index) => ({
        type: 'photo',
        media: source,
        caption: index === 0 ? caption : undefined
    }));

    try {
        await withTimeout(telegram.sendMediaGroup(chatId, mediaGroup));
    } catch (err) {
        // Fallback: send individually if album fails
        logger.warn('[Handler] sendMediaGroup failed for review, falling back to individual: %s', err.message);
        for (const [index, source] of sources.entries()) {
            await withTimeout(
                telegram.sendPhoto(chatId, source, { caption: index === 0 ? caption : undefined }),
                8000
            ).catch(e => logger.warn('[Handler] Review fallback photo failed: %s', e.message));
        }
    }
}

async function triggerSequentialReview(ctx, billState, categoryReview, reviewState, userStates) {
    const chatId = ctx.chat.id;
    const { name } = ctx.botConfig || { name: billState.botName };
    const tagDisplay = billState.tag ? `🏷️ หมวด: <b>${billState.tag}</b>\n` : '';

    const sendPhotosInBackground = () => {
        if (!billState.imageUrl && !(Array.isArray(billState.imageUrls) && billState.imageUrls.length > 0) && !billState.imagePath) return;
        // Fire immediately in background — don't await, don't block the review prompt
        sendReviewBillPhotos(ctx.telegram, chatId, billState)
            .catch((error) => logger.warn('[Handler] Review photo send failed: %s', error.message));
    };

    billState.pendingCategoryReview = categoryReview;

    if (reviewState.fields.includes('document')) {
        userStates[chatId] = billState;
        sendPhotosInBackground();
        await promptIncompleteBillReview(ctx, billState);
        return;
    }

    if (categoryReview.needsReview) {
        billState.stage = 'confirm_category';
        billState.suggestedTag = categoryReview.suggestedTag;
        billState.optionTags = categoryReview.optionTags;
        userStates[chatId] = billState;

        const categoryHeader = `🏷️ ${categoryReview.text}`;
        // Send photos and review prompt in parallel
        sendPhotosInBackground();
        await ctx.reply(
            `${categoryHeader}\nกด "${CONFIRM_SUGGESTED_CATEGORY_BUTTON}" เพื่อใช้หมวดที่ AI แนะนำได้เลย\nถ้าต้องการเปลี่ยน ให้เลือกหมวดอื่นหรือกด "${MANUAL_CATEGORY_BUTTON}" แล้วพิมพ์ชื่อหมวดในแชท\n🏢 ร้าน: ${billState.shopName || 'ไม่ระบุ'}\n🛒 รายการ: ${billState.items || 'ไม่ระบุ'}`,
            { parse_mode: 'HTML', ...buildCategorySuggestionKeyboard(categoryReview.suggestedTag, categoryReview.optionTags) }
        );
        return;
    }

    if (reviewState.fields.includes('price')) {
        userStates[chatId] = billState;
        const reviewHeader = `${reviewState.text}\n${billState.ocrRawDateText ? `🧾 วันที่ที่อ่านได้: ${billState.ocrRawDateText}\n` : ''}\n`;
        sendPhotosInBackground();
        await ctx.reply(`${reviewHeader}${tagDisplay}🏢 ร้าน: ${billState.shopName}\n🛒 รายการ: ${billState.items}`);
        await promptPriceReview(ctx, billState);
        return;
    }

    userStates[chatId] = billState;
    sendPhotosInBackground();
    await askDate(ctx, billState);
}
module.exports = {
    handlePhoto,
    handleSamplePhoto,
    sendExcel,
    parseDate,
    finalizeBill,
    advanceAlbumQueue,
    askDate,
    askManualPrice,
    askManualCategory,
    handleTrainNewTagAction,
    continueBillConfirmationFlow,
    DATE_INPUT_EXAMPLE,
    CONFIRM_SUGGESTED_CATEGORY_BUTTON,
    MANUAL_CATEGORY_BUTTON,
    MANUAL_PRICE_BUTTON,
    MANUAL_DATE_BUTTON
};
