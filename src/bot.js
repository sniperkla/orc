const { Telegraf, Markup } = require('telegraf');
const mongoose = require('mongoose');
const ExcelJS = require('exceljs');
const axios = require('axios');
const storage = require('./storage');
const config = require('./config');
const ocr = require('./ocr');
const fs = require('fs-extra');
const path = require('path');
const crypto = require('crypto');
const Bill = require('./models/Bill');
const Subscriber = require('./models/Subscriber');
const { parseUserIntent } = require('./ai');
const { getReport, sendBillProofs } = require('./reports');

const userStates = {};
const mediaGroups = new Map();

function parseCustomDate(str) {
    if (!str) return null;
    const parts = str.match(/(\d{1,2})[/-](\d{1,2})[/-](\d{4})\s*(\d{1,2}):(\d{2})/);
    if (!parts) return null;
    const d = new Date(parts[3], parts[2] - 1, parts[1], parts[4], parts[5]);
    return isNaN(d.getTime()) ? null : d;
}

function createBot(botConfig) {
    const { name, token } = botConfig;
    if (!token) return null;
    const bot = new Telegraf(token);

    const mainMenu = Markup.keyboard([
        ['📊 ดูตามวันที่ในใบเสร็จ', '📝 ดูตามวันที่บันทึก'],
        ['📥 ดาวน์โหลด Excel ทั้งหมด', '🔍 ค้นหาด่วน']
    ]).resize();

    const billMenu = Markup.keyboard([
        ['📈 สรุปยอดวันนี้', '🗓️ ยอดเดือนนี้'],
        ['📅 ยอดรายปี', '🔙 กลับเมนูหลัก']
    ]).resize();

    const recordMenu = Markup.keyboard([
        ['🆕 บันทึกวันนี้', '🗓️ บันทึกเดือนนี้'],
        ['📅 บันทึกรายปี', '🔙 กลับเมนูหลัก']
    ]).resize();

    bot.start(async (ctx) => {
        const chatId = ctx.chat.id;
        await Subscriber.findOneAndUpdate({ chatId }, { botName: name, active: true }, { upsert: true });
        ctx.reply(`ยินดีต้อนรับสู่ระบบจัดการบิล ${name}! 📊`, mainMenu);
    });

    // Helper: Process and Save a bill without asking (for batches)
    async function processAndSaveQuietly(ctx, photo) {
        const fileId = photo.file_id;
        const fileLink = await ctx.telegram.getFileLink(fileId);
        const response = await axios.get(fileLink.href, { responseType: 'arraybuffer' });
        const buffer = Buffer.from(response.data);
        
        const imageHash = crypto.createHash('md5').update(buffer).digest('hex');
        if (await Bill.findOne({ imageHash })) return null; // Skip duplicates

        const billId = new mongoose.Types.ObjectId();
        const fileName = `${billId}.jpg`;
        const localPath = await storage.saveLocally(buffer, name, fileName);
        
        let cloudinaryUrl = null;
        try {
            const result = await storage.uploadToCloudinary(buffer, name, billId.toString());
            cloudinaryUrl = result ? result.secure_url : null;
        } catch (e) {}

        const ocrResult = await ocr.extractBillInfo(buffer);
        const priceMatch = ocrResult.match(/Total Price:\s*([\d,.]+)/i);
        const dateMatch = ocrResult.match(/Date:\s*([\d/:-]+\s*[\d:]*)/i);
        const shopMatch = ocrResult.match(/Shop:\s*(.*)/i);
        const itemsMatch = ocrResult.match(/Items:\s*(.*)/i);
        const tagMatch = ocrResult.match(/Tag:\s*(.*)/i);

        const price = priceMatch ? parseFloat(priceMatch[1].replace(/,/g, '')) : 0;
        const date = dateMatch ? parseCustomDate(dateMatch[1]) : new Date();
        const shopName = shopMatch ? shopMatch[1].trim() : 'Unknown';
        const items = itemsMatch ? itemsMatch[1].trim() : 'N/A';
        const tag = tagMatch ? tagMatch[1].trim().toUpperCase() : 'OTHER';

        const publicUrl = cloudinaryUrl || `http://upload.eaqdragon.com:82/images/${name}/${fileName}`;
        await new Bill({ 
            _id: billId, botName: name, imagePath: localPath, fileName, 
            totalPrice: price, timestamp: date, confirmed: true, imageUrl: publicUrl, 
            imageHash, shopName, items, tag, ocrText: ocrResult
        }).save();

        return { price };
    }

    bot.on('photo', async (ctx) => {
        const chatId = ctx.chat.id;
        const mediaGroupId = ctx.message.media_group_id;

        if (mediaGroupId) {
            if (!mediaGroups.has(mediaGroupId)) {
                mediaGroups.set(mediaGroupId, { 
                    photos: [], 
                    timer: setTimeout(async () => {
                        const group = mediaGroups.get(mediaGroupId);
                        mediaGroups.delete(mediaGroupId);
                        await ctx.reply(`📦 กำลังบันทึกกลุ่มรูปภาพ (${group.photos.length} ใบ)...`);
                        let saved = 0, total = 0;
                        for (const p of group.photos) {
                            const res = await processAndSaveQuietly(ctx, p);
                            if (res) { saved++; total += res.price; }
                        }
                        ctx.reply(`✅ บันทึกสำเร็จ: ${saved} ใบ\n💰 ยอดรวม: ${total.toLocaleString()} บาท`, mainMenu);
                    }, 4000) 
                });
            }
            mediaGroups.get(mediaGroupId).photos.push(ctx.message.photo[ctx.message.photo.length - 1]);
            return;
        }

        // Single Photo Logic
        try {
            const photo = ctx.message.photo[ctx.message.photo.length - 1];
            const fileId = photo.file_id;
            const fileLink = await ctx.telegram.getFileLink(fileId);
            const response = await axios.get(fileLink.href, { responseType: 'arraybuffer' });
            const buffer = Buffer.from(response.data);
            
            const imageHash = crypto.createHash('md5').update(buffer).digest('hex');
            const existing = await Bill.findOne({ imageHash });
            if (existing) return ctx.reply(`⚠️ บิลนี้เคยบันทึกแล้ว (${existing.totalPrice} บาท)`);

            const billId = new mongoose.Types.ObjectId();
            const fileName = `${billId}.jpg`;
            await storage.saveLocally(buffer, name, fileName);
            
            let cloudinaryUrl = null;
            try {
                const res = await storage.uploadToCloudinary(buffer, name, billId.toString());
                cloudinaryUrl = res ? res.secure_url : null;
            } catch (e) {}

            await ctx.reply('🔍 ตรวจสอบบิล...');
            const ocrResult = await ocr.extractBillInfo(buffer);
            const priceMatch = ocrResult.match(/Total Price:\s*([\d,.]+)/i);
            const dateMatch = ocrResult.match(/Date:\s*([\d/:-]+\s*[\d:]*)/i);
            const shopMatch = ocrResult.match(/Shop:\s*(.*)/i);
            const itemsMatch = ocrResult.match(/Items:\s*(.*)/i);
            const tagMatch = ocrResult.match(/Tag:\s*(.*)/i);

            const price = priceMatch ? parseFloat(priceMatch[1].replace(/,/g, '')) : null;
            const date = dateMatch ? parseCustomDate(dateMatch[1]) : null;
            const shopName = shopMatch ? shopMatch[1].trim() : 'Unknown';
            const items = itemsMatch ? itemsMatch[1].trim() : 'N/A';
            const tag = tagMatch ? tagMatch[1].trim().toUpperCase() : 'OTHER';

            userStates[chatId] = { 
                _id: billId, botName: name, fileName, price, date, 
                shopName, items, tag, ocrText: ocrResult,
                cloudinaryUrl, stage: 'confirm_price', imageHash 
            };

            if (price) {
                const tagDisplay = tag !== 'OTHER' ? `🏷️ ประเภท: ${tag}\n` : '';
                await ctx.reply(`${tagDisplay}🏢 ร้าน: ${shopName}\n🛒 รายการ: ${items}\n💰 ยอดเงิน: ${price.toLocaleString()} บาท\nถูกต้องหรือไม่?`, 
                    Markup.keyboard([['✅ ใช่', '❌ ไม่ใช่'], ['🗑️ ยกเลิก']]).oneTime().resize());
            } else {
                await ctx.reply('💰 ไม่พบยอดเงิน กรุณากรอกยอดเงิน:', Markup.keyboard([['🗑️ ยกเลิก']]).resize());
            }
        } catch (error) {
            ctx.reply('❌ เกิดข้อผิดพลาด');
        }
    });

    bot.on('text', async (ctx) => {
        const chatId = ctx.chat.id;
        const text = ctx.message.text;
        const state = userStates[chatId];

        if (text === '📊 ดูตามวันที่ในใบเสร็จ') return ctx.reply('📂 เลือกช่วงเวลา:', billMenu);
        if (text === '📝 ดูตามวันที่บันทึก') return ctx.reply('📂 เลือกช่วงเวลา:', recordMenu);
        if (text === '🔙 กลับเมนูหลัก') return ctx.reply('🏠 เมนูหลัก:', mainMenu);

        const isReport = text.includes('สรุปยอด') || text.includes('บันทึก');
        if (isReport) {
            const filterType = text.includes('บันทึก') ? 'createdAt' : 'timestamp';
            const period = text.includes('เดือนนี้') ? 'month' : (text.includes('รายปี') ? 'year' : 'today');
            const report = await getReport(name, period, null, null, filterType);
            
            const exportBtn = Markup.inlineKeyboard([[Markup.button.callback('📥 โหลด Excel ชุดนี้', `export:${period}:${filterType}`)]]);
            await ctx.reply(`📊 รายงาน (${text}):\n💰 รวม: ${report.total.toLocaleString()} บาท (${report.count} รายการ)`, exportBtn);

            const dateField = filterType === 'createdAt' ? 'createdAt' : 'timestamp';
            const bills = await Bill.find({ botName: name, confirmed: true, [dateField]: { $gte: report.startDate, $lte: report.endDate } }).sort({ [dateField]: -1 }).limit(50);
            await sendBillProofs(ctx.telegram, chatId, bills);
            return;
        }

        if (text === '📥 ดาวน์โหลด Excel ทั้งหมด') {
            const bills = await Bill.find({ botName: name, confirmed: true }).sort({ timestamp: -1 });
            await sendExcel(ctx, bills, `all_bills_${name}`);
            return;
        }

        if (state) {
            if (text === '🗑️ ยกเลิก') { delete userStates[chatId]; return ctx.reply('ยกเลิกแล้ว', mainMenu); }
            if (state.stage === 'confirm_price') {
                if (text === '✅ ใช่') await askDate(ctx, state);
                else {
                    const p = parseFloat(text.replace(/,/g, ''));
                    if (isNaN(p)) return ctx.reply('กรุณากรอกตัวเลข');
                    state.price = p; await askDate(ctx, state);
                }
            } else if (state.stage === 'confirm_date') {
                if (text === '✅ ใช่') { await finalizeBill(ctx, state); }
                else {
                    const d = parseCustomDate(text);
                    if (!d) return ctx.reply('รูปแบบผิด (08/05/2026 14:30)');
                    state.date = d; await finalizeBill(ctx, state);
                }
            }
            return;
        }

        const aiIntent = await parseUserIntent(text);
        if (aiIntent && aiIntent.intent !== 'unknown') {
            const filterType = aiIntent.filter_type || 'timestamp';
            const report = await getReport(name, aiIntent.intent.replace('report_', ''), aiIntent.date, aiIntent.hours, filterType);
            await ctx.reply(`🤖 AI: ${aiIntent.summary}\n💰 รวม: ${report.total.toLocaleString()} บาท`);
            const dateField = filterType === 'createdAt' ? 'createdAt' : 'timestamp';
            const bills = await Bill.find({ botName: name, confirmed: true, [dateField]: { $gte: report.startDate, $lte: report.endDate } }).sort({ [dateField]: -1 }).limit(50);
            await sendBillProofs(ctx.telegram, chatId, bills);
        }
    });

    async function askDate(ctx, state) {
        state.stage = 'confirm_date';
        if (state.date) {
            await ctx.reply(`📅 วันที่: ${state.date.toLocaleString('th-TH')}\nถูกต้องไหม?`, 
                Markup.keyboard([['✅ ใช่', '❌ ไม่ใช่'], ['🗑️ ยกเลิก']]).oneTime().resize());
        } else {
            await ctx.reply(`📅 กรอกวันที่ (08/05/2026 14:30):`, Markup.keyboard([['🗑️ ยกเลิก']]).resize());
        }
    }

    async function finalizeBill(ctx, state) {
        const url = state.cloudinaryUrl || `http://upload.eaqdragon.com:82/images/${name}/${state.fileName}`;
        await new Bill({ ...state, totalPrice: state.price, timestamp: state.date || new Date(), confirmed: true, imageUrl: url }).save();
        delete userStates[ctx.chat.id];
        await ctx.reply(`✅ บันทึกแล้ว! ยอด ${state.price.toLocaleString()} บาท`, mainMenu);
    }

    async function sendExcel(ctx, bills, fileName) {
        if (bills.length === 0) return ctx.reply('ไม่มีข้อมูล');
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

    bot.on('callback_query', async (ctx) => {
        if (ctx.callbackQuery.data.startsWith('export:')) {
            const [_, period, filterType] = ctx.callbackQuery.data.split(':');
            const report = await getReport(name, period, null, null, filterType);
            const dateField = filterType === 'createdAt' ? 'createdAt' : 'timestamp';
            const bills = await Bill.find({ botName: name, confirmed: true, [dateField]: { $gte: report.startDate, $lte: report.endDate } }).sort({ [dateField]: 1 });
            await sendExcel(ctx, bills, `bills_${period}`);
        }
    });

    return bot;
}

module.exports = { createBot };
