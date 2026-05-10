const mongoose = require('mongoose');

const SubscriberSchema = new mongoose.Schema({
    chatId: { type: Number, required: true },
    botName: { type: String, required: true },
    active: { type: Boolean, default: true }
});

SubscriberSchema.index({ chatId: 1, botName: 1 }, { unique: true });

module.exports = mongoose.model('Subscriber', SubscriberSchema);
