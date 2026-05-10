const mongoose = require('mongoose');

/**
 * Stores user corrections to OCR results per shop.
 * When AI reads wrong tag for a known shop → user fixes it → system remembers it.
 */
const correctionSchema = new mongoose.Schema({
    botName:        { type: String, required: true },
    shopKey:        { type: String, required: true }, // normalized shop name for matching
    field:          { type: String, required: true, enum: ['tag'] },
    correctedValue: { type: String, required: true },
    originalValue:  { type: String, default: '' },
    applyCount:     { type: Number, default: 0 },     // how many times this was auto-applied
    updatedAt:      { type: Date, default: Date.now }
});

// One correction record per (botName + shopKey + field)
correctionSchema.index({ botName: 1, shopKey: 1, field: 1 }, { unique: true });

module.exports = mongoose.model('Correction', correctionSchema);
