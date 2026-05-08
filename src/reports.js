const Bill = require('./models/Bill');
const fs = require('fs');

/**
 * Calculates a financial report for a specific period or date.
 * filterType: 'timestamp' (Bill Date) or 'createdAt' (Record Date)
 */
async function getReport(botName, period, specificDate = null, hours = null, filterType = 'timestamp') {
    const now = new Date();
    let startDate, endDate;

    const dateField = filterType === 'createdAt' ? 'createdAt' : 'timestamp';

    if (hours) {
        startDate = new Date(now.getTime() - (hours * 60 * 60 * 1000));
        endDate = now;
    } else if (specificDate) {
        const parts = specificDate.split(/[-/]/);
        startDate = parts[0].length === 4
            ? new Date(parts[0], parts[1] - 1, parts[2])
            : new Date(parts[2], parts[1] - 1, parts[0]);
        startDate.setHours(0, 0, 0, 0);
        endDate = new Date(startDate);
        endDate.setHours(23, 59, 59, 999);
    } else if (period === 'today') {
        startDate = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 0, 0, 0, 0);
        endDate   = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 23, 59, 59, 999);
    } else if (period === 'month') {
        startDate = new Date(now.getFullYear(), now.getMonth(), 1, 0, 0, 0, 0);
        endDate   = new Date(now.getFullYear(), now.getMonth() + 1, 0, 23, 59, 59, 999);
    } else if (period === 'year') {
        startDate = new Date(now.getFullYear(), 0, 1, 0, 0, 0, 0);
        endDate   = new Date(now.getFullYear(), 11, 31, 23, 59, 59, 999);
    } else {
        startDate = new Date(0);
        endDate   = now;
    }

    const results = await Bill.aggregate([
        { $match: { botName, confirmed: true, [dateField]: { $gte: startDate, $lte: endDate } } },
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
 * Sends a collection of bill photos to a Telegram chatId.
 */
async function sendBillProofs(telegram, chatId, bills) {
    if (!bills || bills.length === 0) return;
    
    // Use URL if available, otherwise fallback to local path (if it exists)
    const validBills = bills.filter(b => b.imageUrl || (b.imagePath && fs.existsSync(b.imagePath)));
    
    if (validBills.length === 0) {
        console.warn('[Reports] No valid image sources found for bills.');
        return;
    }

    // Telegram limit: 10 per MediaGroup
    const chunks = [];
    for (let i = 0; i < validBills.length; i += 10) {
        chunks.push(validBills.slice(i, i + 10));
    }

    for (const chunk of chunks) {
        const media = chunk.map(b => ({
            type: 'photo',
            media: b.imageUrl || { source: b.imagePath },
            caption: `💰 ${b.totalPrice.toLocaleString()} บาท | 📅 ${b.timestamp.toLocaleString('th-TH')}`
        }));
        
        try {
            await telegram.sendMediaGroup(chatId, media);
        } catch (err) {
            console.error(`[Reports] MediaGroup failed, falling back to individual: ${err.message}`);
            // Fallback: Send one by one if group fails
            for (const b of chunk) {
                try {
                    await telegram.sendPhoto(chatId, b.imageUrl || { source: b.imagePath }, {
                        caption: `💰 ${b.totalPrice.toLocaleString()} บาท | 📅 ${b.timestamp.toLocaleString('th-TH')}`
                    });
                } catch (pErr) {
                    console.error(`[Reports] Individual send failed: ${pErr.message}`);
                }
            }
        }
    }
}

module.exports = { getReport, sendBillProofs };
