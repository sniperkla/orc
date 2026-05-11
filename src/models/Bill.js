const mongoose = require('mongoose');

const BillSchema = new mongoose.Schema({
    botName:    { type: String, required: true },
    imagePath:  { type: String },                 // Local backup path
    imageHash:  { type: String },                 // Primary page hash (for single-image bills)
    imageHashes: [{ type: String }],              // All page hashes (for multi-page duplicate detection)
    imageUrl:   { type: String },                 // Canonical public image location (Cloudinary or Fallback)
    imageUrls:  [{ type: String }],               // Array of URLs for multi-page bills
    shopName:   { type: String },                 
    items:      { type: String },                 
    tag:        { type: String, uppercase: true }, // Normalized to uppercase
    ocrText:    { type: String, maxlength: 5000 },
    totalPrice: { type: Number, required: true, default: 0 },
    confirmed:  { type: Boolean, default: false },
    timestamp:  { type: Date,   default: Date.now }, // Bill Date
    createdAt:  { type: Date,   default: Date.now }  // Record Date
});

// Production Indexes
BillSchema.index({ botName: 1, confirmed: 1, timestamp: -1 });
BillSchema.index({ botName: 1, confirmed: 1, createdAt: -1 });
BillSchema.index({ botName: 1, tag: 1, timestamp: -1 });
BillSchema.index({ imageHash: 1, botName: 1 }, { unique: true, sparse: true });

module.exports = mongoose.model('Bill', BillSchema);
