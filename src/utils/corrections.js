const Correction = require('../models/Correction');
const logger = require('../logger');

/**
 * Normalize a shop name into a stable lookup key.
 * Keeps Thai chars + alphanumeric, strips everything else.
 */
function normalizeShopKey(shopName) {
    return String(shopName || '')
        .toLowerCase()
        .replace(/[^\u0E00-\u0E7Fa-z0-9]/g, '')
        .trim();
}

/**
 * Save (or update) a correction when the user manually fixes an OCR field.
 * Upserts so repeated fixes just refresh the stored value.
 */
async function saveCorrection({ botName, shopName, field, correctedValue, originalValue = '' }) {
    const shopKey = normalizeShopKey(shopName);
    if (!shopKey || !correctedValue || !field) return;

    try {
        await Correction.findOneAndUpdate(
            { botName, shopKey, field },
            { correctedValue, originalValue, updatedAt: new Date() },
            { upsert: true }
        );
        logger.info('[Correction] Saved: shop=%s field=%s → %s', shopKey, field, correctedValue);
    } catch (err) {
        logger.warn('[Correction] Failed to save: %s', err.message);
    }
}

/**
 * Look up corrections for a given shop and patch the OCR data object.
 * Returns the (possibly patched) data and a flag indicating if anything changed.
 */
async function applyCorrections(botName, data) {
    const shopKey = normalizeShopKey(data?.shop);
    if (!shopKey) return { data, correctionApplied: false };

    try {
        const corrections = await Correction.find({ botName, shopKey });
        if (corrections.length === 0) return { data, correctionApplied: false };

        const patched = { ...data };
        let correctionApplied = false;

        for (const c of corrections) {
            if (c.field === 'tag' && patched.tag !== c.correctedValue) {
                logger.info('[Correction] Applied: shop=%s tag %s → %s', shopKey, patched.tag, c.correctedValue);
                patched.tag = c.correctedValue;
                correctionApplied = true;
                // Increment usage counter in background
                Correction.updateOne({ _id: c._id }, { $inc: { applyCount: 1 } }).catch(() => {});
            }
        }

        return { data: patched, correctionApplied };
    } catch (err) {
        logger.warn('[Correction] Apply failed: %s', err.message);
        return { data, correctionApplied: false };
    }
}

module.exports = { saveCorrection, applyCorrections, normalizeShopKey };
