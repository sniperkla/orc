const mongoose = require('mongoose');
const logger = require('./src/logger');
const config = require('./src/config');
const { createBot } = require('./src/bot');
const { initScheduler } = require('./src/scheduler');

// Fix for Node 18 global crypto
if (!global.crypto) { global.crypto = require('crypto'); }

const activeBots = [];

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

    try {
        await mongoose.connect(config.mongoUri);
        logger.info('✅ Connected to MongoDB');
    } catch (err) {
        logger.error('❌ MongoDB connection error: %s', err.message);
    }

    let launched = 0;

    // Use standardized bot names or tokens
    config.botTokens.forEach((token, index) => {
        const botName = `Bot-${index + 1}`;
        const bot = createBot({ token, name: botName });
        
        if (!bot) return;

        bot.launch()
            .then(() => logger.info(`✅ Bot "${botName}" is running.`))
            .catch((err) => {
                if (err.message.includes('409')) {
                    logger.warn(`⚠️ Bot "${botName}" skipped: Conflict (already running).`);
                } else {
                    logger.error(`❌ Bot "${botName}" failed: %s`, err.message);
                }
            });

        activeBots.push(bot);
        launched++;
        logger.info(`🤖 Bot "${botName}" initializing...`);
    });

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
