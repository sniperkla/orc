const fs = require('fs-extra');
const path = require('path');
const cloudinary = require('cloudinary').v2;
const config = require('./config');

// Initialize Cloudinary
if (config.cloudinary.cloudName) {
    console.log(`[Storage] Initializing Cloudinary for cloud: ${config.cloudinary.cloudName}`);
    cloudinary.config({
        cloud_name: config.cloudinary.cloudName,
        api_key: config.cloudinary.apiKey,
        api_secret: config.cloudinary.apiSecret,
    });
} else {
    console.warn('[Storage] Cloudinary config missing! Uploads will be skipped.');
}

/**
 * Saves a buffer to a local folder based on group name.
 */
async function saveLocally(buffer, groupName, fileName) {
    const dir = path.join(config.localStoragePath, groupName);
    await fs.ensureDir(dir);
    const filePath = path.join(dir, fileName);
    await fs.writeFile(filePath, buffer);
    return filePath;
}

/**
 * Uploads a buffer to Cloudinary.
 */
async function uploadToCloudinary(buffer, groupName, fileName) {
    if (!config.cloudinary.cloudName) {
        console.error('[Storage] Cannot upload: Cloudinary cloudName is missing.');
        return null;
    }

    console.log(`[Storage] Uploading ${fileName} to Cloudinary folder: bills/${groupName}...`);
    return new Promise((resolve, reject) => {
        const uploadStream = cloudinary.uploader.upload_stream(
            {
                folder: `bills/${groupName}`,
                public_id: fileName.split('.')[0],
                resource_type: 'image'
            },
            (error, result) => {
                if (error) {
                    console.error('[Storage] Cloudinary Upload Error:', error.message);
                    return reject(error);
                }
                console.log('✅ [Storage] Cloudinary Upload Success:', result.secure_url);
                resolve(result);
            }
        );
        uploadStream.end(buffer);
    });
}

module.exports = {
    saveLocally,
    uploadToCloudinary
};
