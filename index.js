const mongoose = require('mongoose');
const logger = require('./src/logger');
const config = require('./src/config');
const { createBot } = require('./src/bot');
const { initScheduler } = require('./src/scheduler');
const Subscriber = require('./src/models/Subscriber');

// Fix for Node 18 global crypto
if (!global.crypto) { global.crypto = require('crypto'); }

const activeBots = [];

async function ensureSubscriberIndexes() {
    const collection = mongoose.connection.collection('subscribers');

    try {
        const indexes = await collection.indexes();
        const legacyChatIndex = indexes.find((index) => (
            index.name === 'chatId_1'
            || (index.key && index.key.chatId === 1 && !Object.prototype.hasOwnProperty.call(index.key, 'botName'))
        ));

        if (legacyChatIndex) {
            await collection.dropIndex(legacyChatIndex.name);
            logger.warn(`⚠️ Dropped legacy subscriber index "${legacyChatIndex.name}" so one chat can subscribe to multiple bots.`);
        }
    } catch (error) {
        if (!/ns does not exist|namespace does not exist/i.test(error.message)) {
            logger.warn('⚠️ Could not inspect subscriber indexes: %s', error.message);
        }
    }

    try {
        await Subscriber.syncIndexes();
        logger.info('✅ Subscriber indexes verified.');
    } catch (error) {
        logger.warn('⚠️ Could not sync subscriber indexes: %s', error.message);
    }
}

// Global Error Handlers
process.on('unhandledRejection', (reason, promise) => {
    logger.error('Unhandled Rejection at:', promise, 'reason:', reason);
});

process.on('uncaughtException', (error) => {
    logger.error('Uncaught Exception:', error);
    // Give logs time to flush before exiting
    setTimeout(() => process.exit(1), 1000);
});

async function start() {
    logger.info('🚀 Starting production bill management system...');

    if (config.ignoredBotTokenKeys?.length) {
        logger.warn(`⚠️ Ignoring placeholder/empty bot tokens from: ${config.ignoredBotTokenKeys.join(', ')}`);
    }

    if (config.duplicateBotTokenKeys?.length) {
        logger.warn(`⚠️ Ignoring duplicate bot tokens from: ${config.duplicateBotTokenKeys.join(', ')}`);
    }

    try {
        await mongoose.connect(config.mongoUri);
        logger.info('✅ Connected to MongoDB');
        await ensureSubscriberIndexes();
    } catch (err) {
        logger.error('❌ MongoDB connection error: %s', err.message);
    }

    let launched = 0;

    // Clear all webhooks first (in parallel), then launch bots
    const botEntries = config.botTokens.map((token, index) => {
        const botName = `Bot-${index + 1}`;
        const bot = createBot({ token, name: botName });
        return { bot, botName };
    }).filter(e => e.bot);

    // Step 1: delete webhooks for all bots in parallel
    await Promise.all(botEntries.map(async ({ bot, botName }) => {
        try {
            await bot.telegram.deleteWebhook({ drop_pending_updates: false });
            logger.info(`🔗 Webhook cleared for "${botName}".`);
        } catch (err) {
            logger.warn(`⚠️ Could not clear webhook for "${botName}": %s`, err.message);
        }
    }));

    // Step 2: validate and launch all bots without blocking on long-polling
    for (const { bot, botName } of botEntries) {
        logger.info(`🤖 Bot "${botName}" initializing...`);

        try {
            await bot.telegram.getMe();
            activeBots.push(bot);
            launched++;
            bot.launch()
                .then(() => logger.info(`✅ Bot "${botName}" is running.`))
                .catch((err) => {
                    if (err.message.includes('409')) {
                        logger.error(`❌ Bot "${botName}" 409 Conflict — another process is already polling with this token. Stop the other app/container, then restart this service.`);
                    } else {
                        logger.error(`❌ Bot "${botName}" failed after launch: %s`, err.message);
                    }
                });

            logger.info(`✅ Bot "${botName}" launch started.`);
        } catch (err) {
            if (err.message.includes('409')) {
                logger.error(`❌ Bot "${botName}" 409 Conflict — another process is already polling with this token. Stop the other app/container, then restart this service.`);
            } else {
                logger.error(`❌ Bot "${botName}" failed before launch: %s`, err.message);
            }
        }
    }

    if (launched === 0) {
        logger.error('❌ No bots launched. Check BOT_TOKENS.');
    } else {
        initScheduler(activeBots);
        logger.info('⏰ Scheduler initialized.');
    }

    // Lightweight Health Check Server
    const http = require('http');
    http.createServer((req, res) => {
        if (req.url === '/health') {
            const dbState = mongoose.connection.readyState;
            if (dbState === 1) { // Connected
                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ status: 'healthy', bots: activeBots.length }));
            } else {
                res.writeHead(503, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ status: 'unhealthy', db: dbState }));
            }
        } else {
            res.writeHead(404);
            res.end();
        }
    }).listen(config.port || 3000, () => {
        logger.info(`🏥 Health check server running on port ${config.port || 3000}`);
    });
}

start();

const tracker = require('./src/utils/tracker');

// Graceful Shutdown
async function gracefulShutdown(signal) {
    logger.info(`Received ${signal}. Shutting down gracefully...`);
    
    // 1. Stop accepting new requests
    for (const bot of activeBots) {
        bot.stop(signal);
    }
    
    // 2. Wait for active OCR/AI tasks to finish
    await tracker.waitForTasks(15000); // 15s timeout
    
    // 3. Close DB
    await mongoose.connection.close();
    
    logger.info('👋 Shutdown complete.');
    process.exit(0);
}

process.on('SIGTERM', () => gracefulShutdown('SIGTERM'));
process.on('SIGINT', () => gracefulShutdown('SIGINT'));
