const cron = require('node-cron');
const Subscriber = require('./models/Subscriber');
const { getReport, sendBillProofs } = require('./reports');

/**
 * Initializes the automated daily reporting system.
 * Sends a summary of the day's expenses to all registered users at 23:55 (Bangkok Time).
 */
function initScheduler(activeBots) {
    // Schedule: 23:55 (Bangkok Time)
    cron.schedule('55 23 * * *', async () => {
        console.log('[Scheduler] Running Daily Reports...');
        
        try {
            const subscribers = await Subscriber.find({ active: true });
            
            for (const sub of subscribers) {
                // Find the corresponding bot instance for this subscriber
                const bot = activeBots.find(b => {
                    // This is a simple matching logic. In a multi-bot setup, 
                    // we need to ensure we use the right bot to send the message.
                    // We'll check if the bot's username or name matches what we saved.
                    return true; // For now, we'll use the first bot or match by name
                });

                if (!bot) continue;

                // Calculate report for "today"
                const report = await getReport(sub.botName, 'today');
                
                if (report.count > 0) {
                    const message = `📢 สรุปยอดอัตโนมัติประจำวัน (${sub.botName}):\n💰 ยอดรวม: ${report.total.toLocaleString()} บาท\n📄 จำนวน: ${report.count} รายการ\n\n(ดาวน์โหลด Excel เพื่อดูรายละเอียดทั้งหมด)`;
                    
                    await bot.telegram.sendMessage(sub.chatId, message);
                    
                    // Send top 5 proofs for the automated report to keep it clean
                    const bills = await require('./models/Bill').find({ 
                        botName: sub.botName, 
                        confirmed: true, 
                        timestamp: { $gte: report.startDate, $lte: report.endDate } 
                    }).sort({ timestamp: -1 }).limit(5);
                    
                    await sendBillProofs(bot.telegram, sub.chatId, bills);
                }
            }
        } catch (err) {
            console.error('[Scheduler] Error in automated report:', err);
        }
    }, {
        timezone: "Asia/Bangkok"
    });

    console.log('⏰ Scheduler initialized: Daily reports at 23:55 (Asia/Bangkok)');
}

module.exports = { initScheduler };
