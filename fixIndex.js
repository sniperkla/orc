const mongoose = require('mongoose');
const config = require('./src/config');
mongoose.connect(config.mongoUri)
    .then(async () => {
        try {
            await mongoose.connection.collection('subscribers').dropIndex('chatId_1');
            console.log('Index dropped');
        } catch(e) {
            console.log('Error dropping index:', e.message);
        }
        process.exit(0);
    });
