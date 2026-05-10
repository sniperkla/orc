const cron = require('node-cron');
const Subscriber = require('./models/Subscriber');
const Bill = require('./models/Bill');
const { getReport, getCategoryBreakdown, sendBillProofs } = require('./reports');
const { generateSpendChartUrl } = require('./utils/visuals');
const logger = require('./logger');

/**
 * Initializes the automated daily reporting system.
 */
function initScheduler(activeBots) {
    // Schedule: 23:55 (Bangkok Time)
    cron.schedule('55 23 * * *', async () => {
        logger.info('[Scheduler] Starting Daily Reporting Cycle...');
        
        try {
            const subscribers = await Subscriber.find({ active: true });
            logger.info(`[Scheduler] Found ${subscribers.length} active subscribers.`);
            
            for (const sub of subscribers) {
                try {
                    // Find the exact bot instance this user belongs to
                    const bot = activeBots.find(b => b.botName === sub.botName);

                    if (!bot) {
                        logger.warn(`[Scheduler] No bot found for subscriber ${sub.chatId} (Target: ${sub.botName})`);
                        continue;
                    }

                    // Calculate report for "today" using createdAt (records SAVED today)
                    const report = await getReport(sub.botName, 'today', null, null, 'createdAt');
                    
                    if (report.count > 0) {
                        const breakdown = await getCategoryBreakdown(sub.botName, report.startDate, report.endDate, 'createdAt');
                        const bills = await Bill.find({ 
                            botName: sub.botName, 
                            confirmed: true, 
                            createdAt: { $gte: report.startDate, $lte: report.endDate } 
                        }).sort({ createdAt: -1 });

                        const { generateFinancialInsights } = require('./ai');
                        const aiMessage = await generateFinancialInsights(`สรุปยอดที่ถูกบันทึกในวันนี้ของบอท ${sub.botName}`, bills, breakdown, report.count, report.total);

                        const message = `<b>📢 สรุปยอดบิลที่บันทึกวันนี้ (${sub.botName})</b>\n` +
                                      `<code>————————————————————————</code>\n` +
                                      `💰 <b>รวมวันนี้:</b> <code>${report.total.toLocaleString()}</code> บาท\n` +
                                      `📄 <b>จำนวน:</b> <code>${report.count}</code> รายการ\n` +
                                      `<code>————————————————————————</code>\n\n` +
                                      `🤖 <b>AI สรุปให้:</b>\n${aiMessage || 'ไม่สามารถสร้างบทสรุป AI ได้ในขณะนี้'}`;
                        
                        await bot.telegram.sendMessage(sub.chatId, message, { parse_mode: 'HTML' });
                        
                        // Send Visual Chart
                        const chartUrl = generateSpendChartUrl(breakdown, `Today's Saved Bills (${sub.botName})`);
                        if (chartUrl) await bot.telegram.sendPhoto(sub.chatId, chartUrl);

                        // Send small sample of proofs (limit to 3 for automated reports to avoid spamming)
                        await sendBillProofs(bot.telegram, sub.chatId, bills.slice(0, 3));
                        logger.info(`[Scheduler] Daily report sent to ${sub.chatId} for ${sub.botName}`);
                    }
                } catch (subErr) {
                    logger.error(`[Scheduler] Failed to process subscriber ${sub.chatId}: %s`, subErr.message);
                }
            }
        } catch (err) {
            logger.error('[Scheduler] Critical failure in cycle: %s', err.message);
        }
    }, {
        timezone: "Asia/Bangkok"
    });

    logger.info('⏰ Scheduler initialized: Daily reports at 23:55 (Asia/Bangkok)');
}

module.exports = { initScheduler };
