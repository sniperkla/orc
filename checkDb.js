const mongoose = require('mongoose');
const config = require('./src/config');
const Bill = require('./src/models/Bill');
mongoose.connect(config.mongoUri)
    .then(async () => {
        try {
            // Get total count of all bills and list the 3 most recent
            const count = await Bill.countDocuments();
            const bills = await Bill.find().sort({ _id: -1 }).limit(3).lean();
            console.log('Total bills in DB:', count);
            bills.forEach(b => {
                console.log(`- ${b._id} | ${b.botName} | ${b.shopName || '?'} | ${b.totalPrice} | ${b.timestamp} | imageUrls: ${(b.imageUrls || []).length}`);
            });
        } catch(e) {
            console.log('Error:', e.message);
        }
        process.exit(0);
    });
