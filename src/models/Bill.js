const mongoose = require('mongoose');

const BillSchema = new mongoose.Schema({
    botName:    { type: String, required: true },
    imagePath:  { type: String },                 // Local path on server
    imageHash:  { type: String },                 
    cloudflareId: { type: String },               
    cloudinaryUrl: { type: String },              
    imageUrl:   { type: String },                 
    shopName:   { type: String },                 
    items:      { type: String },                 
    tag:        { type: String },                 // Bank or App tag (e.g., SCB, K-Bank)
    ocrText:    { type: String, maxlength: 2000 },
    totalPrice: { type: Number, required: true },
    confirmed:  { type: Boolean, default: false },
    timestamp:  { type: Date,   default: Date.now },
    createdAt:  { type: Date,   default: Date.now }
});

// Indexes for fast queries by botName+timestamp (used in all report aggregations)
BillSchema.index({ botName: 1, timestamp: -1 });
BillSchema.index({ confirmed: 1, timestamp: -1 });
// Duplicate image detection
BillSchema.index({ imageHash: 1 }, { sparse: true });

module.exports = mongoose.model('Bill', BillSchema);
