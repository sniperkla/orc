const cloudinary = require('cloudinary').v2;
const fs = require('fs-extra');
const path = require('path');
const config = require('./config');
const logger = require('./logger');

// Configure Cloudinary
if (config.cloudinary.apiKey) {
    cloudinary.config({
        cloud_name: config.cloudinary.cloudName,
        api_key: config.cloudinary.apiKey,
        api_secret: config.cloudinary.apiSecret
    });
    logger.info(`[Storage] Initializing Cloudinary for cloud: ${config.cloudinary.cloudName}`);
}

async function saveLocally(buffer, botName, fileName) {
    const fullPath = path.join(process.cwd(), 'data/images', botName, fileName);
    await fs.ensureDir(path.dirname(fullPath));
    await fs.writeFile(fullPath, buffer);
    return fullPath;
}

async function saveSample(buffer, tagName) {
    const timestamp = Math.floor(Date.now() / 1000);
    // Use uppercase only for ASCII tags; Thai names saved as-is
    const safeTagName = String(tagName || '').trim();
    const fileName = `${safeTagName}_${timestamp}.jpg`;
    const fullPath = path.join(process.cwd(), 'samplebills', fileName);
    await fs.ensureDir(path.dirname(fullPath));
    await fs.writeFile(fullPath, buffer);
    return fullPath;
}

async function uploadToCloudinary(buffer, groupName, fileName) {
    if (!config.cloudinary.apiKey) return null;
    return new Promise((resolve, reject) => {
        cloudinary.uploader.upload_stream(
            { 
                folder: `billbot/${groupName}`,
                public_id: path.parse(fileName).name,
                resource_type: 'image'
            },
            (error, result) => {
                if (error) reject(error);
                else resolve(result);
            }
        ).end(buffer);
    });
}

async function deleteLocalFile(filePath) {
    if (!filePath) return false;
    try {
        const exists = await fs.pathExists(filePath);
        if (!exists) return false;
        await fs.remove(filePath);
        return true;
    } catch (error) {
        logger.warn('[Storage] Failed to delete local file %s: %s', filePath, error.message);
        return false;
    }
}

async function deleteFromCloudinary(groupName, fileName) {
    if (!config.cloudinary.apiKey || !groupName || !fileName) return false;

    const publicId = `billbot/${groupName}/${path.parse(fileName).name}`;
    try {
        const result = await cloudinary.uploader.destroy(publicId, { resource_type: 'image' });
        return result?.result === 'ok' || result?.result === 'not found';
    } catch (error) {
        logger.warn('[Storage] Failed to delete Cloudinary asset %s: %s', publicId, error.message);
        return false;
    }
}

async function deleteBillAssets(bill) {
    if (!bill) return { localDeleted: false, cloudDeleted: false };

    const localDeleted = await deleteLocalFile(bill.imagePath);
    const cloudDeleted = await deleteFromCloudinary(bill.botName, bill.fileName);

    return { localDeleted, cloudDeleted };
}

module.exports = { 
    saveLocally, 
    saveSample, 
    uploadToCloudinary,
    deleteBillAssets
};
