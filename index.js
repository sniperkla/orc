const mongoose = require('mongoose');
// Fix for Node 18 global crypto
if (!global.crypto) { global.crypto = require('crypto'); }

const config = require('./src/config');
const { createBot } = require('./src/bot');
const { initScheduler } = require('./src/scheduler');

const activeBots = [];

async function start() {
    try {
        await mongoose.connect(config.mongoUri);
        console.log('✅ Connected to MongoDB');
    } catch (err) {
        console.error('❌ MongoDB connection error:', err.message);
        // Don't exit - retry is handled by mongoose internally
    }

    console.log('Initializing bots...');
    let launched = 0;

    for (const botConfig of config.bots) {
        const bot = createBot(botConfig);
        if (!bot) continue;

        // Do NOT await bot.launch() — it's a long-polling loop that never resolves
        bot.launch()
            .then(() => {
                console.log(`✅ Bot "${botConfig.name}" is running.`);
            })
            .catch((err) => {
                if (err.message.includes('409')) {
                    console.error(`⚠️  Bot "${botConfig.name}" skipped: another instance already running (409).`);
                } else if (err.message.includes('404')) {
                    console.error(`⚠️  Bot "${botConfig.name}" skipped: invalid token (404).`);
                } else {
                    console.error(`❌ Bot "${botConfig.name}" failed:`, err.message);
                }
            });

        activeBots.push(bot);
        launched++;
        console.log(`🤖 Bot "${botConfig.name}" starting...`);
    }

    if (launched === 0) {
        console.error('❌ No bots launched. Check your BOT_TOKEN values and ensure no duplicate instances are running.');
        // Still don't exit - let the process stay alive so Docker doesn't restart-loop
    } else {
        console.log(`🚀 ${launched} bot(s) running.`);
        initScheduler(activeBots);
    }
}

// Graceful shutdown
const stopBots = (signal) => {
    console.log(`\nReceived ${signal}. Stopping bots...`);
    activeBots.forEach(bot => bot.stop(signal));
    mongoose.disconnect();
    process.exit(0);
};

process.once('SIGINT', () => stopBots('SIGINT'));
process.once('SIGTERM', () => stopBots('SIGTERM'));

start();
