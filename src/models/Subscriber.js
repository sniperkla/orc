const mongoose = require('mongoose');

const SubscriberSchema = new mongoose.Schema({
    chatId: { type: Number, required: true, unique: true },
    botName: { type: String, required: true },
    active: { type: Boolean, default: true }
});

module.exports = mongoose.model('Subscriber', SubscriberSchema);
